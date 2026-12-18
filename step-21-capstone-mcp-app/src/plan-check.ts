// THE PLAN CHECK (step 20, book lessons 17.9 and 20.15).
//
// The server checks who has paid on every tool call, after the token check
// and before the tool runs: never in a skill, a tool description or a widget.
// safely() in src/index.ts calls usePlan() for every tool except the few that
// must work whatever the plan (PLAN_EXEMPT_TOOLS), and the report and import
// tools call it again for what they use beyond one call.
//
// A refusal is a recoverable tool error, not an HTTP 403: the model can read
// it, tell the user what happened and when it resets, and point them at the
// plans page, which opens in their browser, outside the chat. Payment never
// happens in the chat: upgrade_plan hands over a Stripe link, and the plan
// changes only when Stripe's webhook says so (src/billing.ts).
import { env } from "cloudflare:workers";
import { MANAGER } from "./auth";
import { getCompanyPlan } from "./billing";
import { type Amounts, companyUsage, type Meter, resetsOn, type TakeResult } from "./company-usage";
import { LARGE_SHARE, METER_LABELS, PLAN_USABLE_STATUSES, PLANS, type PlanId } from "./plans";
import type { TenantContext } from "./tenant";

// Tools that always work, even with no plan or a limit reached, so a company
// can always see where it stands, pay, and switch to another company.
export const PLAN_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan", "list_my_companies"]);

export const plansPageUrl = () => `${env.BETTER_AUTH_URL}/plans`;

export type PlanUse =
  | { ok: true; month: string; planId: PlanId; used: Record<Meter, number> }
  | { ok: false; refusal: Extract<TakeResult, { kind: "no_plan" } | { kind: "limit" }> };

// Checks the plan and counts `amounts` in the company's CompanyUsage object.
// When the object's copy of the plan is missing or old, reads the plan from
// Neon, hands it over and asks again. With dryRun, counts nothing.
export async function usePlan(ctx: Pick<TenantContext, "orgId">, amounts: Amounts, options: { dryRun?: boolean } = {}): Promise<PlanUse> {
  const usage = companyUsage(ctx);
  let result = await usage.take(amounts, options);
  if (result.kind === "need_plan") {
    await refreshPlan(ctx);
    result = await usage.take(amounts, options);
  }
  if (result.kind === "ok") return { ok: true, month: result.month, planId: result.planId, used: result.used };
  // Still "need_plan" only if the clock moved past the copy's lifetime in
  // between, which can't happen in practice; refuse rather than run uncounted.
  if (result.kind === "need_plan") throw new Error("The plan couldn't be checked.");
  return { ok: false, refusal: result };
}

// Reads the plan from Neon (the source of truth) and gives the object a copy.
export async function refreshPlan(ctx: Pick<TenantContext, "orgId">) {
  const plan = await getCompanyPlan(ctx);
  await companyUsage(ctx).setPlan(plan?.planId ?? null, plan?.status ?? null);
  return plan;
}

// Gives back what usePlan counted, after a server fault.
export async function giveBack(ctx: Pick<TenantContext, "orgId">, amounts: Amounts, month: string): Promise<void> {
  await companyUsage(ctx).giveBack(amounts, month);
}

// True if `amount` is more than LARGE_SHARE of the plan's monthly limit.
export function isLargeShare(planId: PlanId, meter: Meter, amount: number): boolean {
  return amount > PLANS[planId].limits[meter] * LARGE_SHARE;
}

// "12 of the 30 report-months left this month (33% of the Team plan's 36)".
export function shareText(planId: PlanId, meter: Meter, amount: number, used: number): string {
  const limit = PLANS[planId].limits[meter];
  const left = Math.max(0, limit - used);
  return `${amount.toLocaleString("en-US")} of the ${left.toLocaleString("en-US")} ${METER_LABELS[meter]} left this month (${Math.round((amount / limit) * 100)}% of the ${PLANS[planId].name} plan's monthly ${limit.toLocaleString("en-US")})`;
}

// The refusal, as a tool result. Managers are told they can upgrade from the
// chat (upgrade_plan) or the plans page; staff to ask a manager.
export function planRefusal(ctx: Pick<TenantContext, "role">, tool: string, refusal: Extract<TakeResult, { kind: "no_plan" } | { kind: "limit" }>) {
  const url = plansPageUrl();
  const upgrade =
    ctx.role === MANAGER
      ? `You're a company manager: upgrade_plan starts the payment on Stripe's page (outside the chat), or the user can open ${url} in their browser to compare plans.`
      : `Only a company manager can change the plan: ask one to upgrade. The plans are at ${url}.`;
  if (refusal.kind === "no_plan") {
    const why = refusal.status ? `its subscription is ${refusal.status.replace("_", " ")}` : "it hasn't chosen a plan yet";
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: `This company has no active Stockroom Inventory plan: ${why}. ${tool} did nothing. ${upgrade} get_my_plan, upgrade_plan and list_my_companies still work. Don't retry until the plan is active.`,
        },
      ],
      structuredContent: { plan_required: true, status: refusal.status, plans_url: url },
    };
  }
  const plan = PLANS[refusal.planId];
  const label = METER_LABELS[refusal.meter];
  const left = Math.max(0, refusal.limit - refusal.used);
  const resets = resetsOn(refusal.month);
  const what =
    refusal.amount === 1
      ? `has used all ${refusal.limit.toLocaleString("en-US")} of its ${label} for ${refusal.month}`
      : `has ${left.toLocaleString("en-US")} of its ${refusal.limit.toLocaleString("en-US")} ${label} left for ${refusal.month}, and this needs ${refusal.amount.toLocaleString("en-US")}`;
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Monthly limit reached: the company's ${plan.name} plan ${what}. ${tool} did nothing. The limit resets on ${resets}. ${upgrade} get_my_plan shows all of this month's usage. Don't retry before the reset or an upgrade.`,
      },
    ],
    structuredContent: { limit_reached: refusal.meter, plan: plan.id, used: refusal.used, limit: refusal.limit, needed: refusal.amount, resets_on: resets, plans_url: url },
  };
}

// --- Background work (imports, purchase orders) ------------------------------
//
// A queued import or a purchase order Workflow can run long after the call that started it,
// and the company may have cancelled meanwhile. So, like the membership
// check, the job asks again right before each consequential write, and stops
// if the plan no longer lets the company work. It reads Neon, the source of
// truth, not the usage object's copy, and refreshes that copy on the way.

// A fixed sentence: it reaches the model through the import's or purchase order's status.
export const PLAN_LAPSED_REASON = "The company's Stockroom Inventory plan is no longer active, so the work was stopped.";

export async function planStillActive(ctx: Pick<TenantContext, "orgId">): Promise<boolean> {
  const plan = await refreshPlan(ctx);
  return plan !== null && (PLAN_USABLE_STATUSES as readonly string[]).includes(plan.status);
}
