// CompanyUsage: one Durable Object per company, named org:<orgId> (step 20).
//
// It counts what the company used this calendar month (UTC), one counter per
// thing that costs money (src/plans.ts): tool calls, searches by meaning,
// report-months and import rows. It also keeps a copy of the company's plan,
// so the check on every tool call doesn't read Neon every time.
//
// Neon stays the source of truth for the plan (company_plans, written only by
// the Stripe webhook). The copy here is thrown away when the webhook changes
// the plan (forgetPlan), and is re-read after PLAN_TTL_MS anyway, so a lost
// message heals itself.
//
// Same two rules as UserState (src/user-state.ts):
// - Everything that matters goes in ctx.storage, never a class field.
// - It never calls Neon or any other service, so a check and its count happen
//   with no await between them: of 10 calls racing for the last 3 units,
//   exactly 3 pass. The Worker reads the plan from Neon and hands it in.
import { DurableObject, env } from "cloudflare:workers";
import { PLAN_USABLE_STATUSES, PLANS, type PlanId, type PlanLimits } from "./plans";
import { type TenantContext, tenantObjectName } from "./tenant";

export type Meter = keyof PlanLimits;
export const METERS: readonly Meter[] = ["toolCalls", "aiSearches", "reportMonths", "importRows"];
export type Amounts = Partial<Record<Meter, number>>;

// The copy of the company's plan. planId null: no plan record in Neon.
export interface PlanSnapshot {
  planId: PlanId | null;
  status: string | null;
  checkedAt: number;
}

// How long a copy is trusted. A company with no plan is checked again sooner,
// so one that has just paid isn't kept waiting if the webhook's message to
// this object was lost.
export const PLAN_TTL_MS = 10 * 60_000;
export const NO_PLAN_TTL_MS = 60_000;

export type TakeResult =
  // Counted. `month` says which month, so a give-back finds the same counter.
  | { kind: "ok"; month: string; planId: PlanId; used: Record<Meter, number> }
  // The copy of the plan is missing or old: read it from Neon, setPlan, retry.
  | { kind: "need_plan" }
  // No plan, or one whose status doesn't allow use (canceled, unpaid ...).
  | { kind: "no_plan"; status: string | null }
  // This much would go over the month's limit. Nothing was counted.
  | { kind: "limit"; meter: Meter; used: number; limit: number; amount: number; planId: PlanId; month: string };

export interface Usage {
  month: string;
  resetsOn: string;
  used: Record<Meter, number>;
}

const PLAN_KEY = "plan";
const USAGE_KEY = "usage";

const zero = (): Record<Meter, number> => ({ toolCalls: 0, aiSearches: 0, reportMonths: 0, importRows: 0 });

// "2026-12", in UTC: every company's month starts at the same moment.
export function monthOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

// The first day of the next month, "2027-01-01": when the counters reset.
export function resetsOn(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

// The rule, kept apart from storage so tests can pick the numbers. All the
// amounts fit, or none is counted.
export function checkAmounts(
  used: Record<Meter, number>,
  limits: PlanLimits,
  amounts: Amounts,
): { ok: true; used: Record<Meter, number> } | { ok: false; meter: Meter; used: number; limit: number; amount: number } {
  const next = { ...used };
  for (const meter of METERS) {
    const amount = amounts[meter] ?? 0;
    if (amount <= 0) continue;
    if (used[meter] + amount > limits[meter]) return { ok: false, meter, used: used[meter], limit: limits[meter], amount };
    next[meter] = used[meter] + amount;
  }
  return { ok: true, used: next };
}

export class CompanyUsage extends DurableObject<Env> {
  // Checks the plan and counts `amounts` against this month's limits, in one
  // step. With dryRun, only says whether they would fit.
  async take(amounts: Amounts, options: { dryRun?: boolean; now?: number } = {}): Promise<TakeResult> {
    const now = options.now ?? Date.now();
    const plan = this.ctx.storage.kv.get<PlanSnapshot>(PLAN_KEY);
    const ttl = plan?.planId ? PLAN_TTL_MS : NO_PLAN_TTL_MS;
    if (!plan || now - plan.checkedAt > ttl) return { kind: "need_plan" };
    if (!plan.planId || !PLAN_USABLE_STATUSES.includes(plan.status as never)) return { kind: "no_plan", status: plan.status };

    const usage = this.current(now);
    const checked = checkAmounts(usage.used, PLANS[plan.planId].limits, amounts);
    if (!checked.ok) return { kind: "limit", ...checked, planId: plan.planId, month: usage.month };
    if (!options.dryRun) this.ctx.storage.kv.put(USAGE_KEY, { month: usage.month, used: checked.used });
    return { kind: "ok", month: usage.month, planId: plan.planId, used: options.dryRun ? usage.used : checked.used };
  }

  // Gives back what a call took when it failed because of a server fault, so
  // the company doesn't pay for our outage. Only within the same month.
  async giveBack(amounts: Amounts, month: string): Promise<void> {
    const usage = this.ctx.storage.kv.get<{ month: string; used: Record<Meter, number> }>(USAGE_KEY);
    if (!usage || usage.month !== month) return;
    const used = { ...usage.used };
    for (const meter of METERS) used[meter] = Math.max(0, used[meter] - (amounts[meter] ?? 0));
    this.ctx.storage.kv.put(USAGE_KEY, { month, used });
  }

  async setPlan(planId: PlanId | null, status: string | null, now = Date.now()): Promise<void> {
    this.ctx.storage.kv.put(PLAN_KEY, { planId, status, checkedAt: now } satisfies PlanSnapshot);
  }

  // The Stripe webhook changed the plan: the next call reads it from Neon.
  async forgetPlan(): Promise<void> {
    this.ctx.storage.kv.delete(PLAN_KEY);
  }

  async usage(now = Date.now()): Promise<Usage> {
    const { month, used } = this.current(now);
    return { month, resetsOn: resetsOn(month), used };
  }

  // This month's counters. A new month starts from zero; last month's are
  // simply overwritten on the next count, so storage never grows.
  private current(now: number): { month: string; used: Record<Meter, number> } {
    const month = monthOf(now);
    const stored = this.ctx.storage.kv.get<{ month: string; used: Record<Meter, number> }>(USAGE_KEY);
    return stored?.month === month ? { month, used: { ...zero(), ...stored.used } } : { month, used: zero() };
  }
}

// The company's own object. Named from the verified company only, never from
// tool input: a company ID the model could choose would spend another
// company's allowance, or read its usage.
export function companyUsage(ctx: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyUsage> {
  return env.COMPANY_USAGE.getByName(tenantObjectName({ orgId: ctx.orgId, userId: "-" }, "company"));
}
