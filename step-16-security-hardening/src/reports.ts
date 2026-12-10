// Sales reports (step 13): starting one, checking on it and approving it. The
// Workflow (src/report-workflow.ts) builds it in the background.
//
// A run ID comes from the user, so it proves nothing. Every function finds the
// run in the caller's own company's reports table first, and only then asks the
// Workflow about it. Another company's run looks like one that doesn't exist.
import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { APPROVAL_EVENT, CONFIRMATION_EVENT, REPORT_REASONS, type ReportApproval, type ReportConfirmation, type ReportContent } from "./report-workflow";
import { type TenantContext, tenantEnvelope } from "./tenant";
import { q } from "./untrusted";

const TOP_SHOWN = 5;

// awaiting_confirmation and cancelled are step 14's (migration 0015). The list
// lives in src/tool-shapes.ts, which the TaskStatus widget reads too.
import { REPORT_STATUSES, type ReportDetailsOutput } from "./tool-shapes";
export { REPORT_STATUSES };
// The ones that are still to be built, or built and waiting for an admin.
const UNFINISHED = "('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')";
type Status = (typeof REPORT_STATUSES)[number];

export interface Period {
  start: string;
  end: string;
  // How many whole months, 1 to 24 (step 14; always 12 before).
  months: number;
}

export type StartReportResult =
  | { ok: true; runId: string; outcome: "started" | "already_running" | "awaiting_approval" }
  | { ok: false };

export interface ReportStatus {
  run_id: string;
  period: { from: string; to: string };
  status: Status;
  started_by_you: boolean;
  // What the Workflow is doing now. Null once nothing more will happen.
  current_step: string | null;
  // Why it was refused, expired or failed.
  error: string | null;
  // Once the report has been saved.
  summary: {
    orders: number;
    revenue: number;
    best_month: { month: string; revenue: number } | null;
    top_products: { product: string; revenue: number }[];
    top_customers: { customer: string; revenue: number }[];
  } | null;
}

// The `months` full months (12 unless chosen) up to `lastMonth` ("2026-11"),
// or up to the latest month that is over. Null if lastMonth isn't over yet.
export function reportPeriod(lastMonth?: string, now = new Date(), months = 12): Period | null {
  const latest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const last = lastMonth ?? latest;
  if (last > latest) return null;
  const [year, month] = last.split("-").map(Number) as [number, number];
  const day = (d: Date) => d.toISOString().slice(0, 10);
  // Month numbers count from 0 here, and day 0 is the last day of the month before.
  return { start: day(new Date(Date.UTC(year, month - months, 1))), end: day(new Date(Date.UTC(year, month, 0))), months };
}

// What Cloudflare says about a run. "unknown" covers Cloudflare not answering:
// never a reason to call a run dead. Exported for the task view (step 14).
export async function runState(runId: string): Promise<"alive" | "dead" | "missing" | "unknown"> {
  try {
    const { status } = await (await env.SALES_REPORTS.get(runId)).status();
    if (status === "unknown") return "unknown";
    return status === "errored" || status === "terminated" ? "dead" : "alive";
  } catch (err) {
    return /not[_ ]found/i.test((err as Error).message) ? "missing" : "unknown";
  }
}

// Records the report, or finds this user's unfinished one for the same period.
async function recordReport(ctx: TenantContext, period: Period): Promise<{ runId: string; status: Status; added: boolean }> {
  return forTenant(ctx, async (db) => {
    const added = await db.query<{ report_id: string }>(
      `INSERT INTO reports (org_id, report_id, started_by, period_start, period_end, months)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, started_by, period_start) WHERE status IN ${UNFINISHED} DO NOTHING
       RETURNING report_id`,
      [ctx.orgId, crypto.randomUUID(), ctx.userId, period.start, period.end, period.months],
    );
    if (added.rows[0]) return { runId: added.rows[0].report_id, status: "queued", added: true };
    const found = await db.query<{ report_id: string; status: Status }>(
      `SELECT report_id, status FROM reports
       WHERE org_id = $1 AND started_by = $2 AND period_start = $3 AND status IN ${UNFINISHED}`,
      [ctx.orgId, ctx.userId, period.start],
    );
    // Only if it finished this instant. The user is told to try again.
    if (!found.rows[0]) throw new Error("The unfinished report has just finished.");
    return { runId: found.rows[0].report_id, status: found.rows[0].status, added: false };
  });
}

const markFailed = (ctx: TenantContext, runId: string) =>
  forTenant(ctx, (db) =>
    db.query(
      `UPDATE reports SET status = 'failed', reason = $4
       WHERE org_id = $1 AND report_id = $2 AND started_by = $3 AND status IN ${UNFINISHED}`,
      [ctx.orgId, runId, ctx.userId, REPORT_REASONS.broke],
    ),
  );

// Starts the Workflow on a recorded report. False if it couldn't be started.
async function launch(ctx: TenantContext, runId: string): Promise<boolean> {
  try {
    // The report's ID is the run's ID, so Cloudflare refuses to start it twice.
    await env.SALES_REPORTS.create({ id: runId, params: { tenant: tenantEnvelope(ctx), reportId: runId } });
    return true;
  } catch (err) {
    // Already started, perhaps by a call at the same moment: that's fine.
    const state = await runState(runId);
    if (state === "alive") return true;
    console.error(JSON.stringify({ event: "report_not_started", ...tenantEnvelope(ctx), runId, state, error: (err as Error).name }));
    return false;
  }
}

export async function startReport(ctx: TenantContext, period: Period): Promise<StartReportResult> {
  // Committed before the Workflow starts, so it always finds its report.
  let report = await recordReport(ctx, period);
  if (!report.added) {
    const state = await runState(report.runId);
    if (state === "alive" || state === "unknown") {
      return { ok: true, runId: report.runId, outcome: report.status === "awaiting_approval" ? "awaiting_approval" : "already_running" };
    }
    // Its run died before it could say so, and would block this period for good.
    // (A queued one with no run never began: it is started below.)
    if (state === "dead" || report.status !== "queued") {
      await markFailed(ctx, report.runId);
      report = await recordReport(ctx, period);
    }
  }
  if (await launch(ctx, report.runId)) return { ok: true, runId: report.runId, outcome: "started" };
  await markFailed(ctx, report.runId);
  return { ok: false };
}

// What start_sales_report says, and what generate_sales_report says to a client
// without the Tasks extension (step 14): the run ID, and the tool to check it.
export function startReportReply(started: Extract<StartReportResult, { ok: true }>, period: Period) {
  const said = {
    started: "Report started. It is being built in the background and isn't ready yet.",
    already_running: "The user's report for this period is already being built, so nothing new was started.",
    awaiting_approval: "The user's report for this period is already built and waiting for a company admin's approval, so nothing new was started.",
  }[started.outcome];
  return {
    content: [{ type: "text" as const, text: `${said} Period: ${period.start} to ${period.end}. Run ID: ${started.runId}. Check it with get_report_status.` }],
    structuredContent: { run_id: started.runId, outcome: started.outcome, period: { from: period.start, to: period.end } },
  };
}

// The run asked for, or this user's latest, with its status checked against
// Cloudflare. Null if there is none this user may see: their own, any if they
// are an admin, and published ones.
async function findReport(ctx: TenantContext, runId?: string) {
  const { rows } = await forTenant(
    ctx,
    (db) =>
      db.query<{
        report_id: string;
        mine: boolean;
        start: string;
        end: string;
        months: number;
        status: Status;
        reason: string | null;
        total_pages: number | null;
        pages_read: number;
        orders_found: number | null;
        content: ReportContent | null;
      }>(
        `SELECT report_id, started_by = $2 AS mine, period_start::text AS start, period_end::text AS "end", months,
                status, reason, total_pages, pages_read, orders_found, content
         FROM reports
         WHERE org_id = $1
           AND CASE WHEN $3::uuid IS NULL THEN started_by = $2
                    ELSE report_id = $3::uuid AND (started_by = $2 OR $4::boolean OR status = 'published') END
         ORDER BY created_at DESC LIMIT 1`,
        [ctx.orgId, ctx.userId, runId ?? null, ctx.role === "admin"],
      ),
    { readOnly: true },
  );
  const r = rows[0];
  if (!r) return null;

  let { status, reason } = r;
  if (status === "queued" || status === "running" || status === "awaiting_confirmation" || status === "awaiting_approval") {
    // Did the run die before it could record why? Cloudflare's own error text
    // is never shown: it is for developers.
    const state = await runState(r.report_id);
    if (state === "dead" || (state === "missing" && status !== "queued")) {
      status = "failed";
      reason = REPORT_REASONS.broke;
    }
  }
  return { ...r, status, reason };
}

export async function getReportStatus(ctx: TenantContext, runId?: string): Promise<ReportStatus | null> {
  const r = await findReport(ctx, runId);
  if (!r) return null;
  return {
    run_id: r.report_id,
    period: { from: r.start, to: r.end },
    status: r.status,
    started_by_you: r.mine,
    current_step: currentStep(r.status, r.total_pages, r.pages_read),
    error: r.reason,
    summary: r.content && summarize(r.content),
  };
}

// The same report for the TaskStatus widget (step 14): progress in numbers,
// and the whole saved report rather than its summary. The same rules on who
// may see it.
export async function getReportDetails(ctx: TenantContext, runId: string): Promise<ReportDetailsOutput | null> {
  const r = await findReport(ctx, runId);
  if (!r) return null;
  return {
    run_id: r.report_id,
    period: { from: r.start, to: r.end, months: r.months },
    status: r.status,
    started_by_you: r.mine,
    current_step: currentStep(r.status, r.total_pages, r.pages_read),
    progress: r.total_pages === null ? null : { pages_read: r.pages_read, total_pages: r.total_pages },
    orders_found: r.orders_found,
    error: r.reason,
    report: r.content,
  };
}

export type ApproveResult =
  | { ok: true; outcome: "approval_sent" | "already_published" }
  // A status: the report isn't waiting for approval. "not_found": no such report
  // in this company. "not_sent": its run couldn't be reached.
  | { ok: false; reason: Status | "not_found" | "not_sent" };

// Sends the approval the run is waiting for. The caller has checked that the
// user is an admin; the run checks again before it publishes.
export async function approveReport(ctx: TenantContext, runId: string): Promise<ApproveResult> {
  // Found under row-level security, so it can only be this company's.
  const { rows } = await forTenant(
    ctx,
    (db) => db.query<{ status: Status }>("SELECT status FROM reports WHERE org_id = $1 AND report_id = $2", [ctx.orgId, runId]),
    { readOnly: true },
  );
  const status = rows[0]?.status;
  if (!status) return { ok: false, reason: "not_found" };
  if (status === "published") return { ok: true, outcome: "already_published" };
  if (status !== "awaiting_approval") return { ok: false, reason: status };
  // The approver comes from the verified context, never from input.
  const payload: ReportApproval = { approverId: ctx.userId, requestId: ctx.requestId };
  try {
    const run = await env.SALES_REPORTS.get(runId);
    // Sent twice, the run uses the first and ignores the second.
    await run.sendEvent({ type: APPROVAL_EVENT, payload });
    return { ok: true, outcome: "approval_sent" };
  } catch (err) {
    console.error(JSON.stringify({ event: "approval_not_sent", ...tenantEnvelope(ctx), runId, error: (err as Error).name }));
    return { ok: false, reason: "not_sent" };
  }
}

// --- Step 14: cancelling, and answering the size question ---------------------
// Both act only on the caller's OWN report (started_by), because a task belongs
// to the person who started it. src/report-tasks.ts calls them.

// Cancels a report that isn't built yet, then stops its Workflow run. The row
// is changed first, under its lock: a step still running finds the report
// cancelled and changes nothing, so a run that can't be stopped this instant
// still can't save it. "not_found": not this user's. "finished": built or
// stopped already, so nothing to cancel.
export async function cancelReport(ctx: TenantContext, runId: string): Promise<"cancelled" | "finished" | "not_found"> {
  const { rows } = await forTenant(ctx, (db) =>
    db.query<{ cancelled: boolean }>(
      `WITH target AS (
         SELECT report_id, status FROM reports WHERE org_id = $1 AND report_id = $2 AND started_by = $3 FOR UPDATE
       ), changed AS (
         UPDATE reports r SET status = 'cancelled', reason = $4
         FROM target t WHERE r.org_id = $1 AND r.report_id = t.report_id AND t.status IN ('queued', 'running', 'awaiting_confirmation')
         RETURNING r.report_id
       )
       SELECT EXISTS (SELECT 1 FROM changed) AS cancelled FROM target`,
      [ctx.orgId, runId, ctx.userId, REPORT_REASONS.cancelledByStarter],
    ),
  );
  if (!rows[0]) return "not_found";
  if (!rows[0].cancelled) return "finished";
  try {
    await (await env.SALES_REPORTS.get(runId)).terminate();
  } catch (err) {
    // Never begun, or already ended. The report is cancelled either way.
    console.log(JSON.stringify({ event: "report_run_not_terminated", ...tenantEnvelope(ctx), runId, error: (err as Error).name }));
  }
  console.log(JSON.stringify({ event: "report_cancelled", ...tenantEnvelope(ctx), runId }));
  return "cancelled";
}

// Sends the starter's answer to the run waiting for it. The answerer comes
// from the verified context, never from input; the run checks it again, and
// checks they are still in the company, before it goes on.
export async function confirmReportSize(ctx: TenantContext, runId: string, confirmed: boolean): Promise<"sent" | "not_waiting" | "not_sent"> {
  const { rows } = await forTenant(
    ctx,
    (db) =>
      db.query<{ status: string }>("SELECT status FROM reports WHERE org_id = $1 AND report_id = $2 AND started_by = $3", [ctx.orgId, runId, ctx.userId]),
    { readOnly: true },
  );
  if (rows[0]?.status !== "awaiting_confirmation") return "not_waiting";
  const payload: ReportConfirmation = { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, confirmed };
  try {
    // Sent twice, the run uses the first and ignores the second.
    await (await env.SALES_REPORTS.get(runId)).sendEvent({ type: CONFIRMATION_EVENT, payload });
    return "sent";
  } catch (err) {
    console.error(JSON.stringify({ event: "confirmation_not_sent", ...tenantEnvelope(ctx), runId, error: (err as Error).name }));
    return "not_sent";
  }
}

export function currentStep(status: Status, totalPages: number | null, pagesRead: number): string | null {
  if (status === "queued") return "waiting to start";
  if (status === "awaiting_confirmation") return "waiting for the person who started it to confirm its size";
  if (status === "awaiting_approval") return "waiting for approval";
  if (status !== "running") return null;
  if (totalPages === null) return "preparing";
  if (pagesRead < totalPages) return `reading orders, page ${pagesRead + 1} of ${totalPages}`;
  return "computing totals and saving the report";
}

export function summarize(content: ReportContent): NonNullable<ReportStatus["summary"]> {
  // The earlier month wins a tie.
  const best = content.months.reduce((a, b) => (b.revenue > a.revenue ? b : a));
  return {
    orders: content.orders,
    revenue: content.revenue,
    best_month: best.revenue > 0 ? { month: best.month, revenue: best.revenue } : null,
    top_products: content.products.slice(0, TOP_SHOWN).map(({ product, revenue }) => ({ product, revenue })),
    top_customers: content.customers.slice(0, TOP_SHOWN).map(({ customer, revenue }) => ({ customer, revenue })),
  };
}

// A report's status in words, with what to do next.
export function reportText(s: ReportStatus): string {
  const state = {
    queued:
      "hasn't begun yet. Wait a few seconds before checking again. If it still hasn't begun after a minute, start_sales_report for the same period starts it properly, not twice",
    running: `is being built (${s.current_step}). Wait a few seconds before checking again`,
    awaiting_confirmation:
      "covers more than 12 months, so it waits for the person who started it to confirm its size. Their client asks them (an MCP task); it is cancelled if nobody confirms within 24 hours",
    awaiting_approval: "is ready, but not published: it is waiting for a company admin to approve it with approve_report",
    published: "is published, so everyone in the company may see it",
    refused: "was stopped and not published",
    expired: "wasn't approved in time, so it was not published",
    failed: "couldn't be finished. start_sales_report can try again",
    cancelled: "was cancelled before it was built",
  }[s.status];
  const lines = [`Sales report ${s.run_id} (${s.period.from} to ${s.period.to}) ${state}.${s.error ? ` Reason: ${s.error}` : ""}`];
  if (s.summary) {
    const { orders, revenue, best_month, top_products, top_customers } = s.summary;
    lines.push(`${orders} order(s), revenue ${revenue.toFixed(2)}.`);
    if (best_month) lines.push(`Best month: ${best_month.month} (${best_month.revenue.toFixed(2)}).`);
    if (top_products.length > 0) lines.push(`Top products: ${top_products.map((p) => `${q(p.product)} (${p.revenue.toFixed(2)})`).join("; ")}.`);
    if (top_customers.length > 0) lines.push(`Top customers: ${top_customers.map((c) => `${q(c.customer)} (${c.revenue.toFixed(2)})`).join("; ")}.`);
  }
  return lines.join("\n");
}
