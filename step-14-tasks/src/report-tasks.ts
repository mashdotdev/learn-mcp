// Sales reports as MCP tasks (step 14): the Tasks extension's face on the step
// 13 Workflow (spec: https://modelcontextprotocol.io/extensions/tasks/overview).
//
// ONE ID FOR EVERYTHING. A task's ID is the report's ID, which is also the ID
// of the Workflow run that builds it (src/reports.ts). So nothing about a task
// is kept in this Worker: any copy of it answers tasks/get by reading the
// report's row in Neon and asking Cloudflare about the run.
//
// WHO MAY SEE A TASK. Only the person who started it, in the company they are
// signed in to. The ID comes from the client, so it proves nothing: another
// company's task, a colleague's task and a made-up ID all get the same "not
// found". (Admins see colleagues' reports with get_report_status.)
//
// WHEN A TASK IS DONE. Once the report is built. Approving and publishing it is
// a separate admin decision (approve_report), and a finished task never changes
// again, so its result says what was built, not whether it is published yet.
//
// The SDK (2.4) has no Tasks runtime, so this file speaks the wire format
// itself, the way the SDK's own Skills extension does: tasks/get registered
// with an explicit schema, and the extension advertised in the capabilities.
import {
  type McpServer,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import { REPORT_REASONS, type ReportContent } from "./report-workflow";
import { currentStep, REPORT_STATUSES, runState, summarize } from "./reports";
import type { TenantContext } from "./tenant";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

// How long a task can be read, from when it was started. Long enough for a
// client that was closed over a weekend; after that get_report_status still
// shows the report.
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A report takes seconds to a minute or two, so a few seconds between polls.
export const POLL_INTERVAL_MS = 3000;

// --- What we send (the extension's Task and CreateTaskResult) ----------------
const TaskBase = z.object({
  taskId: z.string(),
  statusMessage: z.string().optional(),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  ttlMs: z.int().nullable(),
  pollIntervalMs: z.int().optional(),
});
const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().optional(),
});
export const ReportTask = z.discriminatedUnion("status", [
  TaskBase.extend({ status: z.literal("working") }),
  TaskBase.extend({ status: z.literal("completed"), result: ToolResult }),
  TaskBase.extend({ status: z.literal("failed"), error: z.object({ code: z.int(), message: z.string() }) }),
]);
export type ReportTask = z.infer<typeof ReportTask>;

// What the finished task's result carries as structured content.
const BuiltReport = z.object({
  run_id: z.string(),
  period: z.object({ from: z.string(), to: z.string() }),
  summary: z.object({
    orders: z.number(),
    revenue: z.number(),
    best_month: z.object({ month: z.string(), revenue: z.number() }).nullable(),
    top_products: z.array(z.object({ product: z.string(), revenue: z.number() })),
    top_customers: z.array(z.object({ customer: z.string(), revenue: z.number() })),
  }),
});

// --- What the client sends ---------------------------------------------------
// The ID is checked for shape after parsing, so a malformed one gets the same
// "not found" as any other ID we don't know.
const TaskIdParams = z.object({ taskId: z.string().max(200) });
const isUuid = (id: string) => z.uuid().safeParse(id).success;

// The client's per-request declaration (_meta, protocol 2026-07-28). Loose:
// other capabilities may sit beside the extensions.
const ClientCapabilities = z.looseObject({ extensions: z.record(z.string(), z.unknown()).optional() });

// True if this request's client declared the Tasks extension. The spec forbids
// sending a task to any other client. The SDK moves the per-request envelope
// keys out of _meta into mcpReq.envelope, under the same names.
export function clientSupportsTasks(mcpReq: { envelope?: object }): boolean {
  const envelope: Record<string, unknown> = { ...mcpReq.envelope };
  const caps = ClientCapabilities.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY]);
  return caps.success && caps.data.extensions?.[TASKS_EXTENSION] !== undefined;
}

// --- The task view of a report ---------------------------------------------
type Lookup = { kind: "found"; task: ReportTask } | { kind: "not_found" } | { kind: "expired" };

// The caller's own report as a task. Read under row-level security, so it can
// only be this company's, and only if this user started it.
export async function getReportTask(ctx: TenantContext, taskId: string, now = Date.now()): Promise<Lookup> {
  if (!isUuid(taskId)) return { kind: "not_found" };
  const { rows } = await forTenant(
    ctx,
    (db) =>
      db.query<{
        start: string;
        end: string;
        status: (typeof REPORT_STATUSES)[number];
        reason: string | null;
        total_pages: number | null;
        pages_read: number;
        content: ReportContent | null;
        created_at: Date;
        updated_at: Date;
        saved_at: Date | null;
      }>(
        `SELECT period_start::text AS start, period_end::text AS "end", status, reason, total_pages, pages_read,
                content, created_at, updated_at, saved_at
         FROM reports WHERE org_id = $1 AND report_id = $2 AND started_by = $3`,
        [ctx.orgId, taskId, ctx.userId],
      ),
    { readOnly: true },
  );
  const r = rows[0];
  if (!r) return { kind: "not_found" };
  if (now - r.created_at.getTime() > TASK_TTL_MS) return { kind: "expired" };

  const base = { taskId, createdAt: r.created_at.toISOString(), ttlMs: TASK_TTL_MS };
  const period = `${r.start} to ${r.end}`;

  // Built: done, whatever has happened since (approved, refused, expired).
  // Its time is when it was built, so a finished task never changes.
  if (r.content && r.saved_at) {
    const built: z.infer<typeof BuiltReport> = {
      run_id: taskId,
      period: { from: r.start, to: r.end },
      summary: summarize(r.content),
    };
    return {
      kind: "found",
      task: {
        ...base,
        status: "completed",
        statusMessage: "The report is built.",
        lastUpdatedAt: r.saved_at.toISOString(),
        result: { content: [{ type: "text", text: builtText(built) }], structuredContent: { ...built } },
      },
    };
  }

  const lastUpdatedAt = r.updated_at.toISOString();
  if (r.status === "queued" || r.status === "running") {
    // Did its run die before it could record why? (A queued report with no run
    // yet is only about to begin.)
    const state = await runState(taskId);
    if (state === "dead" || (state === "missing" && r.status !== "queued")) {
      return { kind: "found", task: { ...base, lastUpdatedAt, status: "failed", statusMessage: REPORT_REASONS.broke, error: { code: -32603, message: REPORT_REASONS.broke } } };
    }
    return {
      kind: "found",
      task: {
        ...base,
        lastUpdatedAt,
        status: "working",
        statusMessage: `Building the sales report for ${period}: ${currentStep(r.status, r.total_pages, r.pages_read)}.`,
        pollIntervalMs: POLL_INTERVAL_MS,
      },
    };
  }

  // Stopped before it was built. A reason the user can act on (too many
  // orders, the starter left) is the tool's answer, so the task completed with
  // an error result. A server problem is the task failing.
  const reason = r.reason ?? REPORT_REASONS.broke;
  if (r.status === "failed" && reason === REPORT_REASONS.broke) {
    return { kind: "found", task: { ...base, lastUpdatedAt, status: "failed", statusMessage: reason, error: { code: -32603, message: reason } } };
  }
  return {
    kind: "found",
    task: {
      ...base,
      lastUpdatedAt,
      status: "completed",
      statusMessage: "The report couldn't be built.",
      result: { content: [{ type: "text", text: `The sales report for ${period} couldn't be built. Reason: ${reason}` }], isError: true },
    },
  };
}

function builtText(b: z.infer<typeof BuiltReport>): string {
  const { orders, revenue, best_month, top_products, top_customers } = b.summary;
  return [
    `Sales report ${b.run_id} (${b.period.from} to ${b.period.to}) is built.`,
    `${orders} order(s), revenue ${revenue.toFixed(2)}.`,
    ...(best_month ? [`Best month: ${best_month.month} (${best_month.revenue.toFixed(2)}).`] : []),
    ...(top_products.length > 0 ? [`Top products: ${top_products.map((p) => `${p.product} (${p.revenue.toFixed(2)})`).join("; ")}.`] : []),
    ...(top_customers.length > 0 ? [`Top customers: ${top_customers.map((c) => `${c.customer} (${c.revenue.toFixed(2)})`).join("; ")}.`] : []),
    "It isn't published yet: a company admin must approve it with approve_report before the rest of the company can see it. get_report_status shows whether it has been published.",
  ].join("\n");
}

// What tools/call returns when it starts a task: the task itself, without its
// result (the client fetches that with tasks/get). The content line is for any
// client that reads only content; the SDK would add an empty one anyway.
export function toCreateTaskResult(task: ReportTask) {
  const { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } = task;
  return {
    resultType: "task" as const,
    taskId,
    status,
    ...(statusMessage ? { statusMessage } : {}),
    createdAt,
    lastUpdatedAt,
    ttlMs,
    ...(pollIntervalMs ? { pollIntervalMs } : {}),
    content: [{ type: "text" as const, text: `The sales report is being built as task ${taskId}. ${statusMessage ?? ""}`.trim() }],
  };
}

// --- tasks/get ---------------------------------------------------------------
// Registered on each request's server (createServer), so it closes over that
// request's verified tenant context, like every tool.
export function registerReportTasks(server: McpServer, ctx: TenantContext): void {
  const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

  server.server.setRequestHandler("tasks/get", { params: TaskIdParams }, async ({ taskId }, req) => {
    const log = (outcome: string) =>
      console.log(JSON.stringify({ event: "task_call", method: "tasks/get", orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, outcome }));
    if (!clientSupportsTasks(req.mcpReq)) {
      log("refused");
      throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
    }
    let found: Lookup;
    try {
      found = await getReportTask(ctx, taskId);
    } catch (err) {
      // Like safely(): the error's name for the log, nothing internal for the client.
      console.error(JSON.stringify({ event: "task_call", method: "tasks/get", orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, outcome: "failed", error: (err as Error).name }));
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task couldn't be read because of a temporary server problem. Try again shortly.");
    }
    if (found.kind === "not_found") {
      log("not_found");
      throw notFound();
    }
    if (found.kind === "expired") {
      log("expired");
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task has expired");
    }
    log(found.task.status);
    return { resultType: "complete", ...found.task };
  });

  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
}
