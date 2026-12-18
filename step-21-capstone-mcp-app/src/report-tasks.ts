// Sales reports as MCP tasks (step 14): the Tasks extension's face on the step
// 13 Workflow (spec: https://modelcontextprotocol.io/extensions/tasks/overview).
//
// ONE ID FOR EVERYTHING. A task's ID is the report's ID, which is also the ID
// of the Workflow run that builds it (src/reports.ts). So nothing about a task
// is kept in this Worker: any copy of it answers tasks/get, tasks/update and
// tasks/cancel by reading the report's row in Neon and asking Cloudflare about
// the run.
//
// WHO MAY TOUCH A TASK. Only the person who started it, in the company they are
// signed in to (and still a member of: the tenant context re-checks that on
// every request). The ID comes from the client, so it proves nothing: another
// company's task, a colleague's task and a made-up ID all get the same "not
// found". (Admins see colleagues' reports with get_report_status.)
//
// THE LIFECYCLE, mapped from the report's row:
//   working         queued or running: statusMessage says which step it is on
//   input_required  over 12 months, counted, waiting for the starter to confirm
//                   its size: an elicitation form, answered with tasks/update
//   completed       built: the result is the saved report. Approving and
//                   publishing it is a separate admin decision (approve_report),
//                   and a finished task never changes again
//   cancelled       cancelled (tasks/cancel), declined, not confirmed in time,
//                   or the starter left the company while it waited
//   failed          a server problem, or its run died
//
// The SDK (2.4) has no Tasks runtime, so this file speaks the wire format
// itself, the way the SDK's own Skills extension does: tasks/* registered with
// explicit schemas, and the extension advertised in the capabilities.
import {
  type McpServer,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import { REPORT_REASONS, type ReportContent } from "./report-workflow";
import { cancelReport, confirmReportSize, currentStep, REPORT_STATUSES, runState, summarize } from "./reports";
import type { TenantContext } from "./tenant";
import { q, UNTRUSTED_NOTICE } from "./untrusted";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

// How long a task can be read, from when it was started. Long enough for a
// client that was closed over a weekend; after that get_report_status still
// shows the report.
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A report takes seconds to a minute or two, so a few seconds between polls.
export const POLL_INTERVAL_MS = 3000;
// While it waits for a person, no need to ask so often.
export const INPUT_POLL_INTERVAL_MS = 10_000;

// The one question a report can ask: the key of its input request, which the
// client's tasks/update answer must use.
export const CONFIRM_SIZE_KEY = "confirm_report_size";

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
// An elicitation request as it travels inside a task (no JSON-RPC envelope).
const FormElicitation = z.object({
  method: z.literal("elicitation/create"),
  params: z.object({
    mode: z.literal("form"),
    message: z.string(),
    requestedSchema: z.object({
      type: z.literal("object"),
      properties: z.record(z.string(), z.record(z.string(), z.unknown())),
      required: z.array(z.string()),
    }),
  }),
});
export const ReportTask = z.discriminatedUnion("status", [
  TaskBase.extend({ status: z.literal("working") }),
  TaskBase.extend({ status: z.literal("input_required"), inputRequests: z.record(z.string(), FormElicitation) }),
  TaskBase.extend({ status: z.literal("completed"), result: ToolResult }),
  TaskBase.extend({ status: z.literal("failed"), error: z.object({ code: z.int(), message: z.string() }) }),
  TaskBase.extend({ status: z.literal("cancelled") }),
]);
export type ReportTask = z.infer<typeof ReportTask>;

// What the finished task's result carries as structured content: the whole
// saved report (every month, the top 20 products and customers), and the
// short summary that get_report_status gives.
const BuiltReport = z.object({
  run_id: z.string(),
  period: z.object({ from: z.string(), to: z.string(), months: z.number() }),
  summary: z.object({
    orders: z.number(),
    revenue: z.number(),
    best_month: z.object({ month: z.string(), revenue: z.number() }).nullable(),
    top_products: z.array(z.object({ product: z.string(), revenue: z.number() })),
    top_customers: z.array(z.object({ customer: z.string(), revenue: z.number() })),
  }),
  report: z.custom<ReportContent>(),
});

// --- What the client sends ---------------------------------------------------
// The ID is checked for shape after parsing, so a malformed one gets the same
// "not found" as any other ID we don't know.
const TaskIdParams = z.object({ taskId: z.string().max(200) });
// tasks/update's answers travel in params.inputResponses, but the SDK lifts
// that key out of params (it shares the name with its own multi-round-trip
// requests) into mcpReq.inputResponses, where the handler reads them.
const UpdateParams = z.object({ taskId: z.string().max(200) });
const InputResponses = z.record(z.string(), z.unknown());
// An elicitation answer: accepted with the form's content, declined or dismissed.
const ElicitAnswer = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.looseObject({ confirm: z.boolean().optional() }).optional(),
});
const isUuid = (id: string) => z.uuid().safeParse(id).success;

// The client's per-request declaration (protocol 2026-07-28). Loose: other
// capabilities may sit beside these.
const ClientCapabilities = z.looseObject({
  extensions: z.record(z.string(), z.unknown()).optional(),
  elicitation: z.looseObject({ form: z.unknown().optional(), url: z.unknown().optional() }).optional(),
});
function clientCapabilities(mcpReq: { envelope?: object }) {
  // The SDK moves the per-request envelope keys out of _meta into
  // mcpReq.envelope, under the same names.
  const envelope: Record<string, unknown> = { ...mcpReq.envelope };
  const caps = ClientCapabilities.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY]);
  return caps.success ? caps.data : {};
}

// True if this request's client declared the Tasks extension. The spec forbids
// sending a task to any other client.
export function clientSupportsTasks(mcpReq: { envelope?: object }): boolean {
  return clientCapabilities(mcpReq).extensions?.[TASKS_EXTENSION] !== undefined;
}

// True if it can show a form: `elicitation: { form: {} }`, or a bare
// `elicitation: {}`, which the spec reads as form support. A client that
// declared only URL mode can't.
export function clientSupportsFormElicitation(mcpReq: { envelope?: object }): boolean {
  const e = clientCapabilities(mcpReq).elicitation;
  return e !== undefined && (e.form !== undefined || e.url === undefined);
}

// True if it can open a link for the user: `elicitation: { url: {} }` (step
// 20, the Stripe Checkout page). URL mode is for anything sensitive, such as
// a payment, which must never be asked for in a form.
export function clientSupportsUrlElicitation(mcpReq: { envelope?: object }): boolean {
  return clientCapabilities(mcpReq).elicitation?.url !== undefined;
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
        months: number;
        status: (typeof REPORT_STATUSES)[number];
        reason: string | null;
        total_pages: number | null;
        pages_read: number;
        orders_found: number | null;
        content: ReportContent | null;
        created_at: Date;
        updated_at: Date;
        saved_at: Date | null;
      }>(
        `SELECT period_start::text AS start, period_end::text AS "end", months, status, reason, total_pages, pages_read,
                orders_found, content, created_at, updated_at, saved_at
         FROM reports WHERE org_id = $1 AND report_id = $2 AND started_by = $3`,
        [ctx.orgId, taskId, ctx.userId],
      ),
    { readOnly: true },
  );
  const r = rows[0];
  if (!r) return { kind: "not_found" };
  if (now - r.created_at.getTime() > TASK_TTL_MS) return { kind: "expired" };

  const base = { taskId, createdAt: r.created_at.toISOString(), ttlMs: TASK_TTL_MS };
  const period = `${r.start} to ${r.end} (${r.months} month${r.months === 1 ? "" : "s"})`;
  const found = (task: ReportTask): Lookup => ({ kind: "found", task });

  // Built: done, whatever has happened since (approved, refused, expired).
  // Its time is when it was built, so a finished task never changes.
  if (r.content && r.saved_at) {
    const built: z.infer<typeof BuiltReport> = {
      run_id: taskId,
      period: { from: r.start, to: r.end, months: r.months },
      summary: summarize(r.content),
      report: r.content,
    };
    return found({
      ...base,
      status: "completed",
      statusMessage: "The report is built.",
      lastUpdatedAt: r.saved_at.toISOString(),
      result: { content: [{ type: "text", text: builtText(built) }], structuredContent: { ...built } },
    });
  }

  const lastUpdatedAt = r.updated_at.toISOString();
  const failed = (message: string): Lookup =>
    found({ ...base, lastUpdatedAt, status: "failed", statusMessage: message, error: { code: -32603, message } });

  // Still to be built, or waiting for its size to be confirmed.
  if (r.status === "queued" || r.status === "running" || r.status === "awaiting_confirmation") {
    // Did its run die before it could record why? (A queued report with no run
    // yet is only about to begin.)
    const state = await runState(taskId);
    if (state === "dead" || (state === "missing" && r.status !== "queued")) return failed(REPORT_REASONS.broke);

    if (r.status === "awaiting_confirmation") {
      const orders = (r.orders_found ?? 0).toLocaleString("en-US");
      return found({
        ...base,
        lastUpdatedAt,
        status: "input_required",
        statusMessage: `Waiting for you to confirm the size of the sales report for ${period}.`,
        pollIntervalMs: INPUT_POLL_INTERVAL_MS,
        inputRequests: {
          [CONFIRM_SIZE_KEY]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `This sales report covers ${r.months} months (${r.start} to ${r.end}) and ${orders} orders, more than the usual 12 months, so it takes longer to build. Build it? If you don't answer within 24 hours, it is cancelled.`,
              requestedSchema: {
                type: "object",
                properties: {
                  confirm: {
                    type: "boolean",
                    title: "Build this report",
                    description: `Yes to build the ${r.months}-month report, no to cancel it.`,
                    default: false,
                  },
                },
                required: ["confirm"],
              },
            },
          },
        },
      });
    }
    // Progress from the Workflow's steps, as it records them in the row.
    return found({
      ...base,
      lastUpdatedAt,
      status: "working",
      statusMessage: `Building the sales report for ${period}: ${currentStep(r.status, r.total_pages, r.pages_read)}.`,
      pollIntervalMs: POLL_INTERVAL_MS,
    });
  }

  const reason = r.reason ?? REPORT_REASONS.broke;
  if (r.status === "cancelled") {
    return found({ ...base, lastUpdatedAt, status: "cancelled", statusMessage: `The sales report for ${period} was cancelled. ${reason}` });
  }
  // Stopped before it was built. A reason the user can act on (too many
  // orders, the starter left) is the tool's answer, so the task completed with
  // an error result. A server problem is the task failing.
  if (r.status === "failed" && reason === REPORT_REASONS.broke) return failed(reason);
  return found({
    ...base,
    lastUpdatedAt,
    status: "completed",
    statusMessage: "The report couldn't be built.",
    result: { content: [{ type: "text", text: `The sales report for ${period} couldn't be built. Reason: ${reason}` }], isError: true },
  });
}

function builtText(b: z.infer<typeof BuiltReport>): string {
  const { orders, revenue, best_month, top_products, top_customers } = b.summary;
  return [
    `Sales report ${b.run_id} (${b.period.from} to ${b.period.to}, ${b.period.months} months) is built.`,
    `${orders} order(s), revenue ${revenue.toFixed(2)}.`,
    ...(best_month ? [`Best month: ${best_month.month} (${best_month.revenue.toFixed(2)}).`] : []),
    ...(top_products.length > 0 ? [`Top products: ${top_products.map((p) => `${q(p.product)} (${p.revenue.toFixed(2)})`).join("; ")}.`] : []),
    ...(top_customers.length > 0 ? [`Top customers: ${top_customers.map((c) => `${q(c.customer)} (${c.revenue.toFixed(2)})`).join("; ")}.`] : []),
    "The structured result holds the whole report: every month, and the top 20 products and customers.",
    "It isn't published yet: a company admin must approve it with approve_report before the rest of the company can see it. get_report_status shows whether it has been published.",
    // Step 18: product and customer names are stored data (src/untrusted.ts).
    UNTRUSTED_NOTICE,
  ].join("\n");
}

// What tools/call returns when it starts a task: the task itself, without its
// result or questions (the client fetches those with tasks/get). The content
// line is for any client that reads only content; the SDK would add an empty
// one anyway.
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

// --- tasks/get, tasks/update, tasks/cancel ------------------------------------
// Registered on each request's server (createServer), so they close over that
// request's verified tenant context, like every tool.
export function registerReportTasks(server: McpServer, ctx: TenantContext): void {
  const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
  const log = (method: string, outcome: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event: "task_call", method, orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, outcome, ...extra }));
  // The same guard for every method: the client must have declared Tasks, and
  // anything unexpected becomes a safe error, logged by name only (like safely()).
  type Req = { mcpReq: { envelope?: object; inputResponses?: unknown } };
  const handle = <P>(method: string, work: (params: P, req: Req) => Promise<Record<string, unknown>>) => async (params: P, req: Req) => {
    if (!clientSupportsTasks(req.mcpReq)) {
      log(method, "refused");
      throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
    }
    try {
      return { resultType: "complete", ...(await work(params, req)) };
    } catch (err) {
      if (err instanceof ProtocolError) throw err;
      log(method, "failed", { error: (err as Error).name });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task couldn't be reached because of a temporary server problem. Try again shortly.");
    }
  };

  server.server.setRequestHandler(
    "tasks/get",
    { params: TaskIdParams },
    handle("tasks/get", async ({ taskId }: z.infer<typeof TaskIdParams>) => {
      const found = await getReportTask(ctx, taskId);
      if (found.kind === "not_found") {
        log("tasks/get", "not_found");
        throw notFound();
      }
      if (found.kind === "expired") {
        log("tasks/get", "expired");
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task has expired");
      }
      log("tasks/get", found.task.status);
      return found.task;
    }),
  );

  // The answer to the size question. Only the person who started the task can
  // reach it here (the lookup is theirs only); the Workflow checks again who
  // answered, and that they are still in the company, before it goes on.
  server.server.setRequestHandler(
    "tasks/update",
    { params: UpdateParams },
    handle("tasks/update", async ({ taskId }: z.infer<typeof UpdateParams>, req) => {
      const found = await getReportTask(ctx, taskId);
      if (found.kind !== "found") {
        log("tasks/update", found.kind);
        throw notFound();
      }
      // The spec: responses to keys that aren't outstanding are ignored.
      const responses = InputResponses.safeParse(req.mcpReq.inputResponses);
      const answer = ElicitAnswer.safeParse(responses.success ? responses.data[CONFIRM_SIZE_KEY] : undefined);
      if (found.task.status !== "input_required" || !answer.success) {
        log("tasks/update", "ignored");
        return {};
      }
      // Anything but an explicit yes cancels: declining, dismissing the form,
      // or accepting it with "no".
      const confirmed = answer.data.action === "accept" && answer.data.content?.confirm === true;
      const sent = await confirmReportSize(ctx, taskId, confirmed);
      if (sent === "not_sent") throw new Error("The answer couldn't be sent to the run.");
      log("tasks/update", sent, { confirmed });
      return {};
    }),
  );

  // Cancels the task: marks the report cancelled, then terminates its run. A
  // task that is already finished is left as it is (the spec: cancelling is a
  // request, and a finished task never changes).
  server.server.setRequestHandler(
    "tasks/cancel",
    { params: TaskIdParams },
    handle("tasks/cancel", async ({ taskId }: z.infer<typeof TaskIdParams>) => {
      if (!isUuid(taskId)) throw notFound();
      const outcome = await cancelReport(ctx, taskId);
      log("tasks/cancel", outcome);
      if (outcome === "not_found") throw notFound();
      return {};
    }),
  );

  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
}
