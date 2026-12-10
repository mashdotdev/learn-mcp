// Sales reports as MCP tasks (step 14), through /mcp, against your
// step-16-dev branch. Like test/reports.test.ts, these tests keep the Workflow
// from starting and set the report's row by hand, to hold a task at one moment.
// Every task reply is checked against the Tasks extension's own published
// schemas (@modelcontextprotocol/ext-tasks), not only against ours.
// test/report-workflow.test.ts runs a real Workflow to a finished task.
import { env } from "cloudflare:workers";
import { isCreateTaskResultV2, isDetailedTaskV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIRM_SIZE_KEY, INPUT_POLL_INTERVAL_MS, POLL_INTERVAL_MS, TASK_TTL_MS, TASKS_EXTENSION } from "../src/report-tasks";
import { CONFIRMATION_EVENT, REPORT_REASONS, type ReportContent } from "../src/report-workflow";
import { callMethod, callTool, PLAIN_CLIENT, TASKS_CLIENT, TASKS_FORM_CLIENT } from "./mcp";
import { type Connection, connectNewUser } from "./oauth";
import { withOwnerDb } from "./owner-db";

const CONTENT: ReportContent = {
  orders: 3,
  revenue: 60.5,
  months: [
    { month: "2025-12", orders: 1, revenue: 10 },
    { month: "2026-01", orders: 2, revenue: 50.5 },
  ],
  products: [{ product: "Oat Milk", units_sold: 4, revenue: 60.5 }],
  product_count: 1,
  customers: [{ customer: "Cafe", orders: 3, revenue: 60.5 }],
  customer_count: 1,
};

type Task = Record<string, unknown> & { status?: string; taskId?: string; result?: Record<string, unknown> };

describe.skipIf(!env.DATABASE_URL)("sales reports as MCP tasks", () => {
  const orgs: string[] = [];
  let create: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    create = vi.spyOn(env.SALES_REPORTS, "create").mockImplementation(async () => undefined as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await withOwnerDb((db) => db.query("DELETE FROM reports WHERE org_id = ANY($1::text[])", [orgs]));
  });

  async function newUser(name: string): Promise<Connection> {
    const user = await connectNewUser(name);
    orgs.push(user.orgId);
    return user;
  }
  const generate = (c: Connection, caps: Record<string, unknown> = TASKS_CLIENT, args = {}) => callTool(c.token, "generate_sales_report", args, caps);
  const getTask = (c: Connection, taskId: string, caps: Record<string, unknown> = TASKS_CLIENT) => callMethod<Task>(c.token, "tasks/get", { taskId }, taskId, caps);
  const sql = (text: string, params: unknown[]) => withOwnerDb(async (db) => (await db.query(text, params)).rows);
  const cloudflareSays = (state: string) =>
    vi
      .spyOn(env.SALES_REPORTS, "get")
      .mockImplementation(async () => ({ status: async () => ({ status: state, error: { name: "E", message: "internal detail" } }) }) as never);
  // Starts a task and returns its ID, checking the reply against the spec.
  async function startTask(c: Connection): Promise<string> {
    const reply = await generate(c);
    expect(reply.error).toBeUndefined();
    expect(isCreateTaskResultV2(reply.result), JSON.stringify(reply.result)).toBe(true);
    return reply.result!.taskId as string;
  }
  // tasks/get, checked against the spec; returns the task.
  async function task(c: Connection, id: string): Promise<Task> {
    const reply = await getTask(c, id);
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    expect(isDetailedTaskV2(reply.result), JSON.stringify(reply.result)).toBe(true);
    return reply.result!;
  }

  it("advertises the Tasks extension in server/discover", async () => {
    const user = await newUser("Dee Discover");
    const reply = await callMethod<{ capabilities: { extensions?: Record<string, unknown> } }>(user.token, "server/discover");
    expect(reply.result?.capabilities.extensions?.[TASKS_EXTENSION]).toEqual({});
  });

  it("returns a task handle at once to a client with Tasks: the report's ID, which is the Workflow run's", async () => {
    const user = await newUser("Tia Task");
    const reply = await generate(user, TASKS_CLIENT, { last_month: "2026-06" });
    const result = reply.result!;
    expect(isCreateTaskResultV2(result)).toBe(true);
    expect(result).toMatchObject({ resultType: "task", status: "working", ttlMs: TASK_TTL_MS, pollIntervalMs: POLL_INTERVAL_MS });
    expect(result.statusMessage).toContain("2025-07-01 to 2026-06-30");
    // The task is durable before the reply: the row is there, the run started.
    const id = result.taskId as string;
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ id, params: { reportId: id, tenant: { orgId: user.orgId, userId: user.userId } } });
    expect(await sql("SELECT status FROM reports WHERE report_id = $1", [id])).toEqual([{ status: "queued" }]);
    expect((await task(user, id)).status).toBe("working");
    // The step 13 fallback tool knows the same ID.
    const status = await callTool(user.token, "get_report_status", { run_id: id });
    expect(status.result?.structuredContent?.run_id).toBe(id);
  });

  it("answers a client without Tasks exactly like start_sales_report", async () => {
    const user = await newUser("Pat Plain");
    const reply = await generate(user, PLAIN_CLIENT, { last_month: "2026-05" });
    expect(reply.result?.resultType).not.toBe("task");
    expect(reply.result?.taskId).toBeUndefined();
    const id = reply.result!.structuredContent!.run_id as string;
    expect(reply.result!.structuredContent).toEqual({ run_id: id, outcome: "started", period: { from: "2025-06-01", to: "2026-05-31" } });
    expect(reply.result!.content[0]!.text).toContain("Check it with get_report_status");
    // A second call for the same period finds the same report, as in step 13.
    // (Its run is held back here, so step 13 starts that same run again.)
    const again = await callTool(user.token, "start_sales_report", { last_month: "2026-05" });
    expect(again.result?.structuredContent?.run_id).toBe(id);
  });

  it("shows progress in the status message while the report is built", async () => {
    const user = await newUser("Pia Progress");
    const id = await startTask(user);
    cloudflareSays("running");
    await sql("UPDATE reports SET status = 'running', total_pages = 4, pages_read = 1 WHERE report_id = $1", [id]);
    const t = await task(user, id);
    expect(t).toMatchObject({ status: "working", pollIntervalMs: POLL_INTERVAL_MS });
    expect(t.statusMessage).toContain("reading orders, page 2 of 4");
  });

  it("completes with the report once it is built, and never changes after that", async () => {
    const user = await newUser("Cal Complete");
    const id = await startTask(user);
    await sql("UPDATE reports SET status = 'awaiting_approval', content = $2, saved_at = now() WHERE report_id = $1", [id, CONTENT]);
    const done = await task(user, id);
    expect(done.status).toBe("completed");
    expect(done.result).toMatchObject({
      structuredContent: { run_id: id, summary: { orders: 3, revenue: 60.5, best_month: { month: "2026-01", revenue: 50.5 } } },
    });
    // The result is the whole saved report, not only its summary.
    expect((done.result?.structuredContent as { report: unknown }).report).toEqual(CONTENT);
    expect(done.result?.isError).toBeFalsy();
    const text = (done.result?.content as { text: string }[])[0]!.text;
    expect(text).toContain("is built");
    expect(text).toContain("approve_report");
    // Published later: the finished task reads exactly the same.
    await sql("UPDATE reports SET status = 'published', approved_by = 'someone', published_at = now() WHERE report_id = $1", [id]);
    const after = await task(user, id);
    const { _meta: _a, ...doneBody } = done;
    const { _meta: _b, ...afterBody } = after;
    expect(afterBody).toEqual(doneBody);
  });

  it("completes with an error result for a reason the user can act on", async () => {
    for (const [status, reason] of [
      ["failed", REPORT_REASONS.tooManyOrders],
      ["refused", REPORT_REASONS.starterLeft],
    ] as const) {
      const user = await newUser(`Ed ${status}`);
      const id = await startTask(user);
      await sql("UPDATE reports SET status = $2, reason = $3 WHERE report_id = $1", [id, status, reason]);
      const t = await task(user, id);
      expect(t.status, status).toBe("completed");
      expect(t.result?.isError, status).toBe(true);
      expect((t.result?.content as { text: string }[])[0]!.text).toContain(reason);
    }
  });

  it("fails on a server problem, or a dead run, without Cloudflare's own words", async () => {
    const broke = await newUser("Bo Broke");
    const id = await startTask(broke);
    await sql("UPDATE reports SET status = 'failed', reason = $2 WHERE report_id = $1", [id, REPORT_REASONS.broke]);
    expect(await task(broke, id)).toMatchObject({ status: "failed", error: { code: -32603, message: REPORT_REASONS.broke } });

    const dead = await newUser("Di Dead");
    const deadId = await startTask(dead);
    await sql("UPDATE reports SET status = 'running' WHERE report_id = $1", [deadId]);
    cloudflareSays("errored");
    const t = await task(dead, deadId);
    expect(t).toMatchObject({ status: "failed", error: { code: -32603, message: REPORT_REASONS.broke } });
    expect(JSON.stringify(t)).not.toContain("internal detail");
  });

  it("refuses tasks/get from a client that didn't declare Tasks", async () => {
    const user = await newUser("Ned NoTasks");
    const id = await startTask(user);
    const reply = await getTask(user, id, PLAIN_CLIENT);
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32021);
  });

  it("says 'not found' for a colleague's task, a made-up ID and a malformed one alike", async () => {
    const user = await newUser("Uma Owner");
    const id = await startTask(user);
    // As if a colleague in the same company had started it.
    await sql("UPDATE reports SET started_by = 'a-colleague' WHERE report_id = $1", [id]);
    const answers = await Promise.all([getTask(user, id), getTask(user, crypto.randomUUID()), getTask(user, "not-a-task")]);
    for (const reply of answers) {
      expect(reply.result).toBeUndefined();
      expect(reply.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
    }
  });

  it("expires a task after its time to live, while get_report_status still shows the report", async () => {
    const user = await newUser("Eve Expired");
    const id = await startTask(user);
    await sql("UPDATE reports SET created_at = now() - interval '8 days' WHERE report_id = $1", [id]);
    const reply = await getTask(user, id);
    expect(reply.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task has expired" });
    const status = await callTool(user.token, "get_report_status", { run_id: id });
    expect(status.result?.structuredContent?.run_id).toBe(id);
  });

  // --- Step 14, prompt 4: the size question, the answer, and cancelling --------

  // A run that records what it is asked to do.
  const fakeRun = () => {
    const run = { status: vi.fn(async () => ({ status: "waiting" })), sendEvent: vi.fn(async () => {}), terminate: vi.fn(async () => {}) };
    vi.spyOn(env.SALES_REPORTS, "get").mockImplementation(async () => run as never);
    return run;
  };
  const update = (c: Connection, taskId: string, response: unknown, caps: Record<string, unknown> = TASKS_FORM_CLIENT) =>
    callMethod(c.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_SIZE_KEY]: response } }, taskId, caps);
  const cancel = (c: Connection, taskId: string, caps: Record<string, unknown> = TASKS_FORM_CLIENT) =>
    callMethod(c.token, "tasks/cancel", { taskId }, taskId, caps);
  // An 18-month task, counted and waiting for its size to be confirmed.
  async function waitingTask(c: Connection): Promise<string> {
    const reply = await generate(c, TASKS_FORM_CLIENT, { months: 18, last_month: "2026-11" });
    expect(isCreateTaskResultV2(reply.result), JSON.stringify(reply)).toBe(true);
    const id = reply.result!.taskId as string;
    await sql("UPDATE reports SET status = 'awaiting_confirmation', orders_found = 4210, total_pages = 9 WHERE report_id = $1", [id]);
    return id;
  }

  it("refuses a report over 12 months from a client that can't ask the user, and starts nothing", async () => {
    const user = await newUser("Ray Refused");
    for (const caps of [PLAIN_CLIENT, TASKS_CLIENT, { ...TASKS_CLIENT, elicitation: { url: {} } }]) {
      const reply = await generate(user, caps, { months: 18 });
      expect(reply.result?.isError, JSON.stringify(caps)).toBe(true);
      expect(reply.result?.content[0]!.text).toContain("Nothing was started");
    }
    expect(create).not.toHaveBeenCalled();
    expect(await sql("SELECT 1 FROM reports WHERE org_id = $1", [user.orgId])).toEqual([]);
    // 12 months or fewer needs no question, so any client may.
    expect((await generate(user, PLAIN_CLIENT, { months: 6, last_month: "2026-04" })).result?.structuredContent?.period).toEqual({
      from: "2025-11-01",
      to: "2026-04-30",
    });
  });

  it("records the report's length, and asks with a form that states its size", async () => {
    const user = await newUser("Ina Input");
    const id = await waitingTask(user);
    expect(await sql("SELECT months, period_start::text AS start FROM reports WHERE report_id = $1", [id])).toEqual([{ months: 18, start: "2025-06-01" }]);
    fakeRun();
    const t = await task(user, id);
    expect(t).toMatchObject({ status: "input_required", pollIntervalMs: INPUT_POLL_INTERVAL_MS });
    const question = (t.inputRequests as Record<string, { method: string; params: { mode: string; message: string; requestedSchema: unknown } }>)[CONFIRM_SIZE_KEY]!;
    expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { type: "object", required: ["confirm"] } } });
    expect(question.params.message).toContain("18 months (2025-06-01 to 2026-11-30) and 4,210 orders");
  });

  it("sends a yes, a no, or a dismissed form to the run as the starter's answer", async () => {
    const user = await newUser("Al Answers");
    const id = await waitingTask(user);
    for (const [response, confirmed] of [
      [{ action: "accept", content: { confirm: true } }, true],
      [{ action: "accept", content: { confirm: false } }, false],
      [{ action: "decline" }, false],
      [{ action: "cancel" }, false],
    ] as const) {
      const run = fakeRun();
      const reply = await update(user, id, response);
      expect(reply.error, JSON.stringify(response)).toBeUndefined();
      // The answerer comes from the verified token, never from the request.
      expect(run.sendEvent).toHaveBeenCalledWith({
        type: CONFIRMATION_EVENT,
        payload: { orgId: user.orgId, userId: user.userId, requestId: expect.any(String), confirmed },
      });
      vi.restoreAllMocks();
    }
  });

  it("ignores an answer when nothing is asked, or to a question it didn't ask", async () => {
    const user = await newUser("Ivy Ignored");
    const working = await startTask(user);
    const run = fakeRun();
    expect((await update(user, working, { action: "accept", content: { confirm: true } })).error).toBeUndefined();
    const waiting = await waitingTask(user);
    expect(
      (await callMethod(user.token, "tasks/update", { taskId: waiting, inputResponses: { another_question: { action: "accept" } } }, waiting, TASKS_FORM_CLIENT)).error,
    ).toBeUndefined();
    expect(run.sendEvent).not.toHaveBeenCalled();
  });

  it("refuses tasks/update and tasks/cancel without Tasks, and for a colleague's or a made-up task", async () => {
    const user = await newUser("Ken Keeper");
    const id = await waitingTask(user);
    const run = fakeRun();
    expect((await update(user, id, { action: "accept", content: { confirm: true } }, PLAIN_CLIENT)).error?.code).toBe(-32021);
    expect((await cancel(user, id, PLAIN_CLIENT)).error?.code).toBe(-32021);
    await sql("UPDATE reports SET started_by = 'a-colleague' WHERE report_id = $1", [id]);
    for (const taskId of [id, crypto.randomUUID(), "not-a-task"]) {
      for (const reply of [await update(user, taskId, { action: "accept", content: { confirm: true } }), await cancel(user, taskId)]) {
        expect(reply.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
      }
    }
    expect(run.sendEvent).not.toHaveBeenCalled();
    expect(run.terminate).not.toHaveBeenCalled();
    expect(await sql("SELECT status FROM reports WHERE report_id = $1", [id])).toEqual([{ status: "awaiting_confirmation" }]);
  });

  it("cancels a task that isn't built yet: the report says why, and its run is terminated", async () => {
    const user = await newUser("Cass Cancel");
    for (const setup of ["queued", "running", "awaiting_confirmation"]) {
      const id = setup === "awaiting_confirmation" ? await waitingTask(user) : await startTask(user);
      if (setup === "running") await sql("UPDATE reports SET status = 'running' WHERE report_id = $1", [id]);
      const run = fakeRun();
      expect((await cancel(user, id)).error, setup).toBeUndefined();
      expect(run.terminate, setup).toHaveBeenCalledTimes(1);
      expect(await task(user, id)).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining(REPORT_REASONS.cancelledByStarter) });
      expect(await sql("SELECT status, reason FROM reports WHERE report_id = $1", [id])).toEqual([{ status: "cancelled", reason: REPORT_REASONS.cancelledByStarter }]);
      vi.restoreAllMocks();
      create = vi.spyOn(env.SALES_REPORTS, "create").mockImplementation(async () => undefined as never);
    }
  }, 90_000); // three tasks, each several round trips to Neon

  it("leaves a finished task as it is when asked to cancel it", async () => {
    const user = await newUser("Fin Finished");
    const id = await startTask(user);
    await sql("UPDATE reports SET status = 'awaiting_approval', content = $2, saved_at = now() WHERE report_id = $1", [id, CONTENT]);
    const run = fakeRun();
    expect((await cancel(user, id)).error).toBeUndefined();
    expect(run.terminate).not.toHaveBeenCalled();
    expect((await task(user, id)).status).toBe("completed");
  });
});
