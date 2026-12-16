// The generate_sales_report Workflow (step 13): builds a company's report on 1
// to 24 months of sales (step 14; 12 before), in saved steps, then waits for an
// admin to approve it. A report over 12 months is counted first and waits for
// the person who started it to confirm its size (step 14).
//
// HOW IT RESUMES. Cloudflare saves what each step.do returns. After a crash, a
// redeploy or a long wait it calls run() again from the top, and a finished step
// hands back its saved result instead of running. So:
//   - everything with an effect is inside a step, and
//   - run() itself only decides what comes next, from saved results.
//
// EVERY STEP MAY RUN TWICE. A step can finish its work and crash before its
// result is saved. Each step says below why a repeat does no harm.
//
// WHAT CLOUDFLARE KEEPS. Step results and errors stay in the run's history, in
// Cloudflare's dashboard. So steps return IDs and amounts, never customer names,
// and a database error, whose text can quote a row, is reduced to its code.
import { env, tracing, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { type Db, forTenant } from "./db";
import { getMembership } from "./members";
import { PLAN_LAPSED_REASON, planStillActive } from "./plan-check";
import { tenantForJob } from "./tenant";

// One page is one step. On the free plan a step gets 10 ms of CPU, so Postgres
// does the adding up, and a run gets 50 subrequests, which limits the pages.
export const PAGE_SIZE = 500;
const MAX_PAGES = 20;
const TOP = 20;

// Up to 5 more tries, after about 10, 20, 40, 80 and 160 seconds: time for a
// sleeping or overloaded Neon to recover.
const RETRY = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
} as const;

// What a run is started with. No role and no database: both are looked up when
// a step runs, because they may have changed by then.
const Params = z.object({
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  reportId: z.uuid(),
});
export type ReportParams = z.infer<typeof Params>;

// The event approve_report sends (src/reports.ts). It says who approved, not
// that they may: the publish step checks that itself.
export const APPROVAL_EVENT = "report-approval";
const Approval = z.object({ approverId: z.string().min(1), requestId: z.string() });
export type ReportApproval = z.infer<typeof Approval>;

// Long enough for a weekend. Cloudflare allows up to 365 days, but old figures
// shouldn't be published by a late click.
const APPROVAL_TIMEOUT = "3 days";

// Step 14: the answer to "build a report this size?", sent by tasks/update
// (src/reports.ts, confirmReportSize). Like the approval, it says who answered,
// not that they may: the step that applies it checks that itself.
export const CONFIRMATION_EVENT = "size-confirmation";
const Confirmation = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string(), confirmed: z.boolean() });
export type ReportConfirmation = z.infer<typeof Confirmation>;
// Reports longer than this ask first.
export const MONTHS_WITHOUT_CONFIRMATION = 12;
// Long enough to answer later the same day. A user removed from the company
// can't answer, so their report is cancelled, saying so, when this ends.
const CONFIRMATION_TIMEOUT = "24 hours";

// Fixed sentences: they reach the model through the report's status.
export const REPORT_REASONS = {
  tooManyOrders: `There are more than ${(PAGE_SIZE * MAX_PAGES).toLocaleString("en-US")} orders in this period, too many for one report.`,
  starterLeft: "The person who started it is no longer in the company.",
  // Step 20 (src/plan-check.ts): the company cancelled while it was built.
  planLapsed: PLAN_LAPSED_REASON,
  approverLostRole: "The person who approved it is no longer an admin of the company.",
  notApproved: `Nobody approved it within ${APPROVAL_TIMEOUT}.`,
  broke: "It couldn't be finished after several tries, because of a server problem.",
  // Step 14: ways a report ends as cancelled, before it is built.
  cancelledByStarter: "The person who started it cancelled it.",
  declined: "The person who started it chose not to build a report this size.",
  notConfirmed: `Nobody confirmed its size within ${CONFIRMATION_TIMEOUT}.`,
  wrongAnswerer: "The answer about its size didn't come from the person who started it, in their company, so it was stopped.",
} as const;

// Amounts are in cents, so adding them up is exact.
type MonthTotal = { month: string; orders: number; cents: number };
type ProductTotal = { id: number; units: number; cents: number };
type CustomerTotal = { id: number; orders: number; cents: number };
type Totals = { months: MonthTotal[]; products: ProductTotal[]; customers: CustomerTotal[] };
type Page = Totals & { lastId: number };
type Plan = { start: string; end: string; months: number; maxId: number; pages: number };
type Computed = Totals & { orders: number; cents: number; productCount: number; customerCount: number };

// The finished report, as saved in Neon.
export interface ReportContent {
  orders: number;
  revenue: number;
  // Every month of the period (12 unless chosen otherwise), oldest first,
  // including any with no sales.
  months: { month: string; orders: number; revenue: number }[];
  // The best 20 of each, highest revenue first, and how many there were in all.
  products: { product: string; units_sold: number; revenue: number }[];
  product_count: number;
  customers: { customer: string; orders: number; revenue: number }[];
  customer_count: number;
}

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<{ status: string }> {
    // Params are input like any other.
    const parsed = Params.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The run's parameters are malformed.");
    const params = parsed.data;

    try {
      // Only reads, apart from marking the report running. A repeat looks again,
      // and nothing has used the first answer yet.
      const plan = await step.do("prepare", RETRY, () => tracedStep("prepare", () => prepare(params)));

      // Step 14: over 12 months, "prepare" counted the orders and left the report
      // waiting for its size to be confirmed. Sleeps here, like the approval
      // below, until tasks/update sends the answer.
      if (plan.months > MONTHS_WITHOUT_CONFIRMATION) {
        let answer: unknown;
        try {
          answer = (await step.waitForEvent("wait for size confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT })).payload;
        } catch {
          // Time ran out. A repeat finds the report no longer waiting.
          return await step.do("cancel unconfirmed report", RETRY, () => tracedStep("cancel unconfirmed report", () => cancelUnconfirmed(params)));
        }
        // Checks who answered and that they are still in the company, then
        // continues or cancels. A repeat finds the report no longer waiting.
        const decided = await step.do("apply size confirmation", RETRY, () => tracedStep("apply size confirmation", () => applyConfirmation(params, answer)));
        if (decided.status !== "running") return decided;
      }

      // Each page is the orders after the last one's. maxId was fixed by
      // "prepare", so orders added meanwhile don't move the pages. A repeat reads
      // the same orders, and its result replaces the lost one: nothing is added
      // to a running total until every page is in.
      const pages: Page[] = [];
      for (let n = 1; n <= plan.pages; n++) {
        const afterId = pages.at(-1)?.lastId ?? 0;
        pages.push(await step.do(`read orders page ${n}`, RETRY, () => tracedStep(`read orders page ${n}`, () => readPage(params, plan, n, afterId))));
      }

      // Arithmetic on saved results, so a repeat gives the same answer.
      const totals = await step.do("compute totals", RETRY, async () => computeTotals(pages));

      // Only a running report is changed, in one transaction. A repeat finds it
      // already saved and leaves it alone.
      const saved = await step.do("save report", RETRY, () => tracedStep("save report", () => saveReport(params, plan, totals)));
      if (saved.status !== "awaiting_approval") return saved;

      // Sleeps here until approve_report sends the event. Waiting uses no CPU and
      // needs no Worker in memory: Cloudflare keeps the results above, and calls
      // run() again when the event comes. An event sent early is kept for us.
      let approval: unknown;
      try {
        approval = (await step.waitForEvent("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
      } catch {
        // Time ran out. A repeat finds the report already expired.
        return await step.do("expire report", RETRY, () => tracedStep("expire report", () => expireReport(params)));
      }

      // Only a report awaiting approval is changed, in one transaction. A repeat
      // finds it published or refused, and leaves it alone.
      return await step.do("publish report", RETRY, () => tracedStep("publish report", () => publishReport(params, approval)));
    } catch (err) {
      // A step ran out of tries. Say so in Neon, where the user looks, then let
      // the run end as errored. A repeat changes nothing: the report is no
      // longer unfinished.
      const reason = (err as Error).message?.includes(REPORT_REASONS.tooManyOrders) ? REPORT_REASONS.tooManyOrders : REPORT_REASONS.broke;
      await step.do("record failure", RETRY, () => tracedStep("record failure", () => recordFailure(params, reason)));
      throw err;
    }
  }
}

// --- Steps ------------------------------------------------------------------------

// Runs one step's work, and keeps the text of unexpected errors out of the
// run's history. Still an error, so the step is retried.
async function attempt<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof NonRetryableError) throw err;
    const e = err as { name?: string; code?: string };
    throw new Error(`Step failed: ${e.code ?? e.name ?? "Error"}`);
  }
}

// Step 18: one span per Workflow step, named the same as the step.do call it
// wraps, so a slow or failing step shows up in the Observability trace
// alongside the database span(s) its own work opens (src/db.ts). Each
// step.do call below passes its own "work" through this instead of attempt
// directly. A retried step gets a new span each try, same as step.do itself
// retries the whole callback.
function tracedStep<T>(name: string, work: () => Promise<T>): Promise<T> {
  return tracing.enterSpan(`workflow.${name}`, () => attempt(work));
}

// One transaction in the company's database, wherever that is now.
async function inCompany<T>({ tenant }: ReportParams, work: (db: Db) => Promise<T>): Promise<T> {
  const company = await tenantForJob(env.AUTH_DB, tenant.orgId);
  if (!company) throw new NonRetryableError("The company isn't set up.");
  return forTenant(company, work);
}

// The run's report, locked until the transaction ends. It must be this
// company's AND the one this user started.
async function lockReport(db: Db, { tenant, reportId }: ReportParams): Promise<{ status: string; start: string; end: string; months: number }> {
  const { rows } = await db.query<{ status: string; start: string; end: string; months: number }>(
    `SELECT status, period_start::text AS start, period_end::text AS "end", months
     FROM reports WHERE org_id = $1 AND report_id = $2 AND started_by = $3 FOR UPDATE`,
    [tenant.orgId, reportId, tenant.userId],
  );
  if (!rows[0]) throw new NonRetryableError("No such report.");
  return rows[0];
}

function prepare(params: ReportParams): Promise<Plan> {
  return inCompany(params, async (db) => {
    const { orgId } = params.tenant;
    const { status, start, end, months } = await lockReport(db, params);
    if (status !== "queued" && status !== "running" && status !== "awaiting_confirmation") {
      throw new NonRetryableError("The report isn't waiting to be built.");
    }
    const { rows } = await db.query<{ orders: number; max_id: number }>(
      `SELECT count(*)::int AS orders, coalesce(max(order_id), 0) AS max_id
       FROM orders WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date`,
      [orgId, start, end],
    );
    const { orders, max_id: maxId } = rows[0]!;
    const pages = Math.ceil(orders / PAGE_SIZE);
    if (pages > MAX_PAGES) throw new NonRetryableError(REPORT_REASONS.tooManyOrders);
    // Over 12 months, it waits for its size to be confirmed before reading
    // anything more (step 14). orders_found is what the question states.
    const next = months > MONTHS_WITHOUT_CONFIRMATION ? "awaiting_confirmation" : "running";
    await db.query(
      "UPDATE reports SET status = $3, total_pages = $4, pages_read = 0, orders_found = $5 WHERE org_id = $1 AND report_id = $2",
      [orgId, params.reportId, next, pages, orders],
    );
    return { start, end, months, maxId, pages };
  });
}

function readPage(params: ReportParams, plan: Plan, n: number, afterId: number): Promise<Page> {
  return inCompany(params, async (db) => {
    const { orgId } = params.tenant;
    // A page is whole orders, so no order is counted in two of them.
    const { rows } = await db.query<Totals & { last_id: number | null }>(
      `WITH page AS (
         SELECT order_id, order_date, customer_id FROM orders
         WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date AND order_id > $4 AND order_id <= $5
         ORDER BY order_id LIMIT $6
       ), lines AS (
         SELECT p.order_id, p.order_date, p.customer_id, i.product_id, i.quantity,
                (i.quantity * i.unit_price * 100)::bigint AS cents
         FROM page p JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
       )
       SELECT (SELECT max(order_id) FROM page) AS last_id,
         (SELECT coalesce(json_agg(t), '[]') FROM (
            SELECT to_char(order_date, 'YYYY-MM') AS month, count(DISTINCT order_id)::int AS orders, sum(cents)::bigint AS cents
            FROM lines GROUP BY 1) t) AS months,
         (SELECT coalesce(json_agg(t), '[]') FROM (
            SELECT product_id AS id, sum(quantity)::int AS units, sum(cents)::bigint AS cents
            FROM lines GROUP BY 1) t) AS products,
         (SELECT coalesce(json_agg(t), '[]') FROM (
            SELECT customer_id AS id, count(DISTINCT order_id)::int AS orders, sum(cents)::bigint AS cents
            FROM lines GROUP BY 1) t) AS customers`,
      [orgId, plan.start, plan.end, afterId, plan.maxId, PAGE_SIZE],
    );
    const { last_id, months, products, customers } = rows[0]!;
    // Set to n, never added to, so a repeat doesn't count the page twice.
    await db.query("UPDATE reports SET pages_read = $3 WHERE org_id = $1 AND report_id = $2 AND status = 'running'", [
      orgId,
      params.reportId,
      n,
    ]);
    return { lastId: last_id ?? plan.maxId, months, products, customers };
  });
}

// Adds together the rows that have the same key.
function merge<T extends { cents: number }>(rows: T[], key: (row: T) => string | number, add: (into: T, row: T) => void): T[] {
  const byKey = new Map<string | number, T>();
  for (const row of rows) {
    const into = byKey.get(key(row));
    if (into) {
      into.cents += row.cents;
      add(into, row);
    } else {
      byKey.set(key(row), { ...row });
    }
  }
  return [...byKey.values()];
}

// Exported for its test.
export function computeTotals(pages: Totals[]): Computed {
  const months = merge(pages.flatMap((p) => p.months), (m) => m.month, (into, m) => (into.orders += m.orders));
  const products = merge(pages.flatMap((p) => p.products), (p) => p.id, (into, p) => (into.units += p.units));
  const customers = merge(pages.flatMap((p) => p.customers), (c) => c.id, (into, c) => (into.orders += c.orders));
  // Ties go to the lower ID, so the order is always the same.
  const best = <T extends { id: number; cents: number }>(rows: T[]) => rows.sort((a, b) => b.cents - a.cents || a.id - b.id).slice(0, TOP);
  return {
    orders: months.reduce((sum, m) => sum + m.orders, 0),
    cents: months.reduce((sum, m) => sum + m.cents, 0),
    months,
    productCount: products.length,
    products: best(products),
    customerCount: customers.length,
    customers: best(customers),
  };
}

// ("2025-12-01", 12) -> the 12 months from 2025-12 on.
function monthsFrom(start: string, count: number): string[] {
  const [year, month] = start.split("-").map(Number) as [number, number];
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(year, month - 1 + i, 1)).toISOString().slice(0, 7));
}

function saveReport(params: ReportParams, plan: Plan, totals: Computed): Promise<{ status: string }> {
  return inCompany(params, async (db) => {
    const { orgId, userId } = params.tenant;
    const { status } = await lockReport(db, params);
    if (status !== "running") return { status };

    // Time has passed since the user asked. Are they still in the company?
    // Read now, after any wait for the lock, right before writing.
    if (!(await getMembership(env.AUTH_DB, userId, orgId))) {
      await db.query("UPDATE reports SET status = 'refused', reason = $3 WHERE org_id = $1 AND report_id = $2", [
        orgId,
        params.reportId,
        REPORT_REASONS.starterLeft,
      ]);
      return { status: "refused" };
    }
    // Step 20: and does the company still have a plan that lets it work? A
    // cancellation while the report was being built stops it here, unsaved.
    if (!(await planStillActive(params.tenant))) {
      await db.query("UPDATE reports SET status = 'refused', reason = $3 WHERE org_id = $1 AND report_id = $2", [orgId, params.reportId, REPORT_REASONS.planLapsed]);
      return { status: "refused" };
    }

    const products = await db.query<{ id: number; name: string }>(
      "SELECT product_id AS id, name FROM products WHERE org_id = $1 AND product_id = ANY($2::int[])",
      [orgId, totals.products.map((p) => p.id)],
    );
    const customers = await db.query<{ id: number; name: string }>(
      "SELECT customer_id AS id, name FROM customers WHERE org_id = $1 AND customer_id = ANY($2::int[])",
      [orgId, totals.customers.map((c) => c.id)],
    );
    const productNames = new Map(products.rows.map((r) => [r.id, r.name]));
    const customerNames = new Map(customers.rows.map((r) => [r.id, r.name]));
    const byMonth = new Map(totals.months.map((m) => [m.month, m]));
    const content: ReportContent = {
      orders: totals.orders,
      revenue: totals.cents / 100,
      months: monthsFrom(plan.start, plan.months).map((month) => ({
        month,
        orders: byMonth.get(month)?.orders ?? 0,
        revenue: (byMonth.get(month)?.cents ?? 0) / 100,
      })),
      products: totals.products.map((p) => ({ product: productNames.get(p.id) ?? "(deleted)", units_sold: p.units, revenue: p.cents / 100 })),
      product_count: totals.productCount,
      customers: totals.customers.map((c) => ({ customer: customerNames.get(c.id) ?? "(deleted)", orders: c.orders, revenue: c.cents / 100 })),
      customer_count: totals.customerCount,
    };
    await db.query(
      `UPDATE reports SET status = 'awaiting_approval', content = $3::jsonb, saved_at = now()
       WHERE org_id = $1 AND report_id = $2`,
      [orgId, params.reportId, JSON.stringify(content)],
    );
    return { status: "awaiting_approval" };
  });
}

function expireReport(params: ReportParams): Promise<{ status: string }> {
  return inCompany(params, async (db) => {
    const { status } = await lockReport(db, params);
    if (status !== "awaiting_approval") return { status };
    await db.query("UPDATE reports SET status = 'expired', reason = $3 WHERE org_id = $1 AND report_id = $2", [
      params.tenant.orgId,
      params.reportId,
      REPORT_REASONS.notApproved,
    ]);
    return { status: "expired" };
  });
}

function publishReport(params: ReportParams, payload: unknown): Promise<{ status: string }> {
  const approval = Approval.safeParse(payload);
  if (!approval.success) throw new NonRetryableError("The approval is malformed.");
  const { approverId, requestId } = approval.data;
  return inCompany(params, async (db) => {
    const { orgId, userId } = params.tenant;
    const { status } = await lockReport(db, params);
    if (status !== "awaiting_approval") return { status };

    // Being an admin when they approved isn't enough: are they one NOW? And is
    // the person who started it still here? Read after any wait for the lock,
    // right before publishing.
    const approver = await getMembership(env.AUTH_DB, approverId, orgId);
    const starter = await getMembership(env.AUTH_DB, userId, orgId);
    const reason = approver?.role !== "admin" ? REPORT_REASONS.approverLostRole : !starter ? REPORT_REASONS.starterLeft : null;
    const outcome = reason ? "refused" : "published";
    if (reason) {
      await db.query("UPDATE reports SET status = 'refused', reason = $3 WHERE org_id = $1 AND report_id = $2", [orgId, params.reportId, reason]);
    } else {
      await db.query(
        "UPDATE reports SET status = 'published', approved_by = $3, published_at = now() WHERE org_id = $1 AND report_id = $2",
        [orgId, params.reportId, approverId],
      );
    }
    console.log(JSON.stringify({ event: "report_approval", orgId, userId: approverId, requestId, runId: params.reportId, outcome }));
    return { status: outcome };
  });
}

// --- Step 14: the size confirmation ------------------------------------------

// The answer arrived. Only a report still waiting is changed, in one
// transaction, so a repeat (or a report cancelled meanwhile) is left alone.
function applyConfirmation(params: ReportParams, payload: unknown): Promise<{ status: string }> {
  return inCompany(params, async (db) => {
    const { orgId, userId } = params.tenant;
    const { status } = await lockReport(db, params);
    if (status !== "awaiting_confirmation") return { status };
    const cancel = async (reason: string) => {
      await db.query("UPDATE reports SET status = 'cancelled', reason = $3 WHERE org_id = $1 AND report_id = $2", [orgId, params.reportId, reason]);
      console.log(JSON.stringify({ event: "report_size_confirmation", orgId, userId, runId: params.reportId, outcome: "cancelled", reason }));
      return { status: "cancelled" };
    };
    // The answer must come from the same company and the same person who
    // started it. tasks/update only sends it for them, but the run checks
    // anything that reaches it.
    const answer = Confirmation.safeParse(payload);
    if (!answer.success || answer.data.orgId !== orgId || answer.data.userId !== userId) return cancel(REPORT_REASONS.wrongAnswerer);
    // Being in the company when they answered isn't enough: are they NOW?
    // Read after any wait for the lock, right before going on.
    if (!(await getMembership(env.AUTH_DB, userId, orgId))) return cancel(REPORT_REASONS.starterLeft);
    if (!answer.data.confirmed) return cancel(REPORT_REASONS.declined);
    await db.query("UPDATE reports SET status = 'running' WHERE org_id = $1 AND report_id = $2", [orgId, params.reportId]);
    console.log(JSON.stringify({ event: "report_size_confirmation", orgId, userId, requestId: answer.data.requestId, runId: params.reportId, outcome: "confirmed" }));
    return { status: "running" };
  });
}

// Nobody answered in time. If the starter has left the company meanwhile, that
// is the reason given, because they could never have answered.
function cancelUnconfirmed(params: ReportParams): Promise<{ status: string }> {
  return inCompany(params, async (db) => {
    const { orgId, userId } = params.tenant;
    const { status } = await lockReport(db, params);
    if (status !== "awaiting_confirmation") return { status };
    const reason = (await getMembership(env.AUTH_DB, userId, orgId)) ? REPORT_REASONS.notConfirmed : REPORT_REASONS.starterLeft;
    await db.query("UPDATE reports SET status = 'cancelled', reason = $3 WHERE org_id = $1 AND report_id = $2", [orgId, params.reportId, reason]);
    return { status: "cancelled" };
  });
}

function recordFailure(params: ReportParams, reason: string): Promise<void> {
  return inCompany(params, async (db) => {
    await db.query(
      `UPDATE reports SET status = 'failed', reason = $4
       WHERE org_id = $1 AND report_id = $2 AND started_by = $3 AND status IN ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')`,
      [params.tenant.orgId, params.reportId, params.tenant.userId, reason],
    );
  });
}
