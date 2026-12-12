// The sales report tools (step 13), through /mcp, against your
// step-17-dev branch. These tests keep the Workflow from starting, to hold a report
// at one moment. test/report-workflow.test.ts and the cross-tenant suite run it.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPORT_REASONS, type ReportContent } from "../src/report-workflow";
import { reportPeriod } from "../src/reports";
import { callTool } from "./mcp";
import { type Connection, connectNewUser, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";

describe("reportPeriod", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  it("is 12 full months, ending with the latest one that is over", () => {
    expect(reportPeriod(undefined, now)).toEqual({ start: "2025-12-01", end: "2026-11-30", months: 12 });
    expect(reportPeriod("2024-02", now)).toEqual({ start: "2023-03-01", end: "2024-02-29", months: 12 });
    expect(reportPeriod(undefined, new Date("2026-01-31T12:00:00Z"))).toEqual({ start: "2025-01-01", end: "2025-12-31", months: 12 });
  });
  it("covers another number of months when asked (step 14)", () => {
    expect(reportPeriod("2026-11", now, 18)).toEqual({ start: "2025-06-01", end: "2026-11-30", months: 18 });
    expect(reportPeriod("2026-11", now, 1)).toEqual({ start: "2026-11-01", end: "2026-11-30", months: 1 });
  });
  it("refuses a month that isn't over", () => {
    expect(reportPeriod("2026-12", now)).toBeNull();
    expect(reportPeriod("2027-01", now)).toBeNull();
  });
});

const CONTENT: ReportContent = {
  orders: 3,
  revenue: 60.5,
  months: [
    { month: "2025-12", orders: 1, revenue: 10 },
    { month: "2026-01", orders: 2, revenue: 50.5 },
  ],
  products: Array.from({ length: 7 }, (_, i) => ({ product: `P${i}`, units_sold: 1, revenue: 7 - i })),
  product_count: 7,
  customers: [{ customer: "Cafe", orders: 3, revenue: 60.5 }],
  customer_count: 1,
};

describe.skipIf(!env.DATABASE_URL)("the sales report tools", () => {
  const orgs: string[] = [];
  const stopWorkflow = () => vi.spyOn(env.SALES_REPORTS, "create").mockImplementation(async () => undefined as never);
  let create: ReturnType<typeof stopWorkflow>;

  beforeEach(() => {
    create = stopWorkflow();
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
  const start = async (c: Connection, args = {}) => (await callTool(c.token, "start_sales_report", args)).result!;
  const status = async (c: Connection, args = {}) => (await callTool(c.token, "get_report_status", args)).result!;
  const sql = (text: string, params: unknown[]) => withOwnerDb(async (db) => (await db.query(text, params)).rows);
  const saveContent = (id: unknown) =>
    sql("UPDATE reports SET status = 'awaiting_approval', content = $2, saved_at = now() WHERE report_id = $1", [id, CONTENT]);
  // What Cloudflare would say about a run.
  const cloudflareSays = (state: string) =>
    vi
      .spyOn(env.SALES_REPORTS, "get")
      .mockImplementation(async () => ({ status: async () => ({ status: state, error: { name: "E", message: "internal detail" } }) }) as never);

  it("records the report, starts the Workflow with the tenant envelope, and answers with the run ID", async () => {
    const user = await newUser("Sue Start");
    const reply = await start(user, { last_month: "2026-06" });
    const id = reply.structuredContent!.run_id as string;
    expect(reply.structuredContent).toEqual({ run_id: id, outcome: "started", period: { from: "2025-07-01", to: "2026-06-30" } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toEqual({
      id,
      params: { tenant: { orgId: user.orgId, userId: user.userId, requestId: expect.any(String) }, reportId: id },
    });
    expect(await sql("SELECT org_id, started_by, status FROM reports WHERE report_id = $1", [id])).toEqual([
      { org_id: user.orgId, started_by: user.userId, status: "queued" },
    ]);
  });

  it("answers 'no report yet' as a result, and an unknown run ID as an error", async () => {
    const user = await newUser("Nell None");
    const none = await status(user);
    expect(none.isError).toBeFalsy();
    expect(none.structuredContent).toMatchObject({ run_id: null, period: null, status: "none", summary: null });
    expect(none.content[0]).toMatchObject({ text: expect.stringContaining("hasn't started a sales report yet") });
    const unknown = await status(user, { run_id: crypto.randomUUID() });
    expect(unknown.isError).toBe(true);
  });

  it("refuses a month that isn't over, or isn't a month", async () => {
    const user = await newUser("Fay Future");
    for (const last_month of ["2099-01", "2026-13", "June"]) {
      const reply = await callTool(user.token, "start_sales_report", { last_month });
      expect(reply.error ?? reply.result?.isError, last_month).toBeTruthy();
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("doesn't start a second report for a period that has an unfinished one", async () => {
    const user = await newUser("Tia Twice");
    const id = (await start(user)).structuredContent!.run_id;
    cloudflareSays("running");
    expect((await start(user)).structuredContent).toMatchObject({ run_id: id, outcome: "already_running" });
    // Another period is another report.
    expect((await start(user, { last_month: "2025-01" })).structuredContent!.run_id).not.toBe(id);
    await saveContent(id);
    expect((await start(user)).structuredContent).toMatchObject({ run_id: id, outcome: "awaiting_approval" });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("starts a report that was recorded but never began", async () => {
    const user = await newUser("Nell Never");
    const id = (await start(user)).structuredContent!.run_id;
    // `create` did nothing, so Cloudflare has no such run.
    expect((await start(user)).structuredContent).toMatchObject({ run_id: id, outcome: "started" });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("reports a dead run as failed, without Cloudflare's own words, and lets the user start again", async () => {
    const user = await newUser("Dee Dead");
    const id = (await start(user)).structuredContent!.run_id;
    cloudflareSays("errored");
    const dead = await status(user);
    expect(dead.structuredContent).toMatchObject({ run_id: id, status: "failed", error: REPORT_REASONS.broke, current_step: null });
    expect(JSON.stringify(dead)).not.toContain("internal detail");
    const again = await start(user);
    expect(again.structuredContent!.outcome).toBe("started");
    expect(again.structuredContent!.run_id).not.toBe(id);
  });

  it("says so if the Workflow can't be started", async () => {
    const user = await newUser("Cal Cant");
    create.mockRejectedValueOnce(new Error("unavailable"));
    const reply = await start(user);
    expect(reply.isError).toBe(true);
    expect(await sql("SELECT status FROM reports WHERE org_id = $1", [user.orgId])).toEqual([{ status: "failed" }]);
  });

  it("shows the current step, then a short summary", async () => {
    const user = await newUser("Pia Progress");
    expect((await status(user)).structuredContent).toMatchObject({ status: "none" });
    const id = (await start(user)).structuredContent!.run_id;
    const now = async () => (await status(user)).structuredContent!;
    expect(await now()).toMatchObject({ run_id: id, status: "queued", current_step: "waiting to start", summary: null, started_by_you: true });
    cloudflareSays("running");
    await sql("UPDATE reports SET status = 'running', total_pages = 3, pages_read = 1 WHERE report_id = $1", [id]);
    expect(await now()).toMatchObject({ status: "running", current_step: "reading orders, page 2 of 3", error: null });
    await sql("UPDATE reports SET pages_read = 3 WHERE report_id = $1", [id]);
    expect(await now()).toMatchObject({ current_step: "computing totals and saving the report" });
    await saveContent(id);
    const ready = await now();
    expect(ready).toMatchObject({
      status: "awaiting_approval",
      current_step: "waiting for approval",
      summary: { orders: 3, revenue: 60.5, best_month: { month: "2026-01", revenue: 50.5 }, top_customers: [{ customer: "Cafe", revenue: 60.5 }] },
    });
    expect((ready.summary as { top_products: unknown[] }).top_products).toHaveLength(5);
  });

  it("lets only an admin approve, and only a report that is waiting for it", async () => {
    const user = await newUser("Ann Approve");
    const approve = async (run_id: unknown) => (await callTool(user.token, "approve_report", { run_id })).result!;
    const id = (await start(user)).structuredContent!.run_id;
    const sendEvent = vi.fn(async (_event: { type: string; payload?: unknown }) => undefined);
    vi.spyOn(env.SALES_REPORTS, "get").mockImplementation(async () => ({ status: async () => ({ status: "waiting" }), sendEvent }) as never);

    expect((await approve(id)).content[0]!.text).toContain("still being built");
    await saveContent(id);
    await setRole(user, "member");
    expect((await approve(id)).content[0]!.text).toContain("Forbidden (403)");
    await setRole(user, "admin");
    expect((await approve(crypto.randomUUID())).content[0]!.text).toContain("There is no report");
    expect(sendEvent).not.toHaveBeenCalled();

    expect((await approve(id)).structuredContent).toEqual({ run_id: id, outcome: "approval_sent" });
    expect(sendEvent.mock.calls).toEqual([[{ type: "report-approval", payload: { approverId: user.userId, requestId: expect.any(String) } }]]);
    sendEvent.mockRejectedValueOnce(new Error("gone"));
    expect((await approve(id)).content[0]!.text).toContain("couldn't be sent");

    await sql("UPDATE reports SET status = 'published', approved_by = 'x', published_at = now() WHERE report_id = $1", [id]);
    expect((await approve(id)).structuredContent).toEqual({ run_id: id, outcome: "already_published" });
    await sql("UPDATE reports SET status = 'expired', reason = 'x', published_at = NULL WHERE report_id = $1", [id]);
    expect((await approve(id)).content[0]!.text).toContain("'expired'");
    expect(sendEvent).toHaveBeenCalledTimes(2);
    // Step 17: an approval now asks the user to confirm first, so each one is
    // two calls and an extra report lookup on Neon.
  }, 90_000);

  it("shows a colleague's report to admins, and to members only once it is published", async () => {
    const user = await newUser("Cole League");
    const id = crypto.randomUUID();
    await sql(
      "INSERT INTO reports (org_id, report_id, started_by, period_start, period_end) VALUES ($1, $2, 'a-colleague', '2025-12-01', '2026-11-30')",
      [user.orgId, id],
    );
    await saveContent(id);
    cloudflareSays("waiting");
    expect((await status(user, { run_id: id })).structuredContent).toMatchObject({ run_id: id, started_by_you: false });
    // "My latest" is never a colleague's.
    expect((await status(user)).structuredContent).toMatchObject({ status: "none", run_id: null });
    await setRole(user, "member");
    const hidden = await status(user, { run_id: id });
    expect(hidden.isError).toBe(true);
    expect(hidden).toEqual(await status(user, { run_id: crypto.randomUUID() }));
    await sql("UPDATE reports SET status = 'published', approved_by = 'x', published_at = now() WHERE report_id = $1", [id]);
    expect((await status(user, { run_id: id })).structuredContent).toMatchObject({ status: "published" });
    // A member may start one of their own.
    expect((await start(user)).structuredContent!.outcome).toBe("started");
  });

  // Step 14: what the TaskStatus widget polls. Progress in numbers, then the
  // whole report, with get_report_status's rules on who may see it.
  it("gives the widget progress in pages, then the whole report", async () => {
    const user = await newUser("Wid Get");
    const details = async (run_id: unknown) => (await callTool(user.token, "get_report_details", { run_id })).result!;
    const id = (await start(user)).structuredContent!.run_id;
    expect((await details(id)).structuredContent).toEqual({
      run_id: id,
      period: { from: expect.any(String), to: expect.any(String), months: 12 },
      status: "queued",
      started_by_you: true,
      current_step: "waiting to start",
      progress: null,
      orders_found: null,
      error: null,
      report: null,
    });
    cloudflareSays("running");
    await sql("UPDATE reports SET status = 'running', total_pages = 4, pages_read = 1, orders_found = 1800 WHERE report_id = $1", [id]);
    expect((await details(id)).structuredContent).toMatchObject({
      status: "running",
      progress: { pages_read: 1, total_pages: 4 },
      orders_found: 1800,
      current_step: "reading orders, page 2 of 4",
    });
    await saveContent(id);
    // The whole report: all 7 products, where get_report_status gives 5.
    expect((await details(id)).structuredContent).toMatchObject({ status: "awaiting_approval", report: CONTENT });

    // A dead run is failed here too, without Cloudflare's own words.
    const other = (await start(user, { last_month: "2025-01" })).structuredContent!.run_id;
    cloudflareSays("errored");
    const dead = await details(other);
    expect(dead.structuredContent).toMatchObject({ status: "failed", error: REPORT_REASONS.broke, report: null });
    expect(JSON.stringify(dead)).not.toContain("internal detail");

    // Someone else's unpublished report, to a member, is the same as none.
    const theirs = crypto.randomUUID();
    await sql(
      "INSERT INTO reports (org_id, report_id, started_by, period_start, period_end) VALUES ($1, $2, 'a-colleague', '2025-12-01', '2026-11-30')",
      [user.orgId, theirs],
    );
    await setRole(user, "member");
    const hidden = await details(theirs);
    expect(hidden.isError).toBe(true);
    expect(hidden).toEqual(await details(crypto.randomUUID()));
    // It needs a run ID: it never guesses "my latest".
    expect((await callTool(user.token, "get_report_details", {})).result?.isError ?? true).toBe(true);
  });
});
