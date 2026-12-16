// The generate_sales_report Workflow (step 13), against your step-20-dev branch.
// Each test records a report, as start_sales_report will, then runs the real
// Workflow on it.
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { forTenant } from "../src/db";
import { salesSummary } from "../src/questions";
import { computeTotals, CONFIRMATION_EVENT, PAGE_SIZE, REPORT_REASONS, type ReportContent } from "../src/report-workflow";
import { reportPeriod } from "../src/reports";
import { callMethod, callTool, TASKS_CLIENT, TASKS_FORM_CLIENT } from "./mcp";
import { type Connection, connectNewUser, givePlan, removeMember, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";

const START = "2025-12-01";
const END = "2026-11-30";

type Modify = Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0];

describe("computeTotals", () => {
  it("adds pages together, and ranks by revenue", () => {
    const page = (cents: number) => ({
      months: [{ month: "2026-01", orders: 2, cents }],
      products: [{ id: 1, units: 3, cents: 10 }, { id: 2, units: 1, cents: 90 }],
      customers: [{ id: 7, orders: 2, cents }],
    });
    const pages = [page(100), page(50)];
    const before = structuredClone(pages);
    const totals = computeTotals(pages);
    expect(totals).toEqual({
      orders: 4,
      cents: 150,
      months: [{ month: "2026-01", orders: 4, cents: 150 }],
      productCount: 2,
      products: [{ id: 2, units: 2, cents: 180 }, { id: 1, units: 6, cents: 20 }],
      customerCount: 1,
      customers: [{ id: 7, orders: 4, cents: 150 }],
    });
    // The saved pages are left alone, so a repeat gives the same answer.
    expect(pages).toEqual(before);
    expect(computeTotals(pages)).toEqual(totals);
  });
});

describe.skipIf(!env.DATABASE_URL)("the sales report Workflow", () => {
  const orgs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const table of ["reports", "orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  async function newCompany(name: string, demoData = true): Promise<Connection> {
    const user = await connectNewUser(name);
    orgs.push(user.orgId);
    if (demoData) {
      await withOwnerDb(async (db) => {
        await db.query("BEGIN");
        await copyDemoData(db, user.orgId);
        await db.query("COMMIT");
      });
    }
    return user;
  }
  // More orders than the demo has, each one line at 1.10.
  const addOrders = (c: Connection, count: number) =>
    withOwnerDb((db) =>
      db.query(
        `WITH o AS (
           INSERT INTO orders (org_id, order_no, customer_id, order_date)
           SELECT $1, 'X-' || n, (SELECT min(customer_id) FROM customers WHERE org_id = $1), DATE '2026-05-01'
           FROM generate_series(1, $2::int) n RETURNING order_id)
         INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         SELECT $1, order_id, 1, (SELECT min(product_id) FROM products WHERE org_id = $1), 1, 1.10 FROM o`,
        [c.orgId, count],
      ),
    );
  const reportOf = async (id: string) =>
    (
      await withOwnerDb((db) =>
        db.query<{
          status: string;
          reason: string | null;
          total_pages: number | null;
          pages_read: number;
          orders_found: number | null;
          content: ReportContent | null;
          approved_by: string | null;
        }>(
          "SELECT status, reason, total_pages, pages_read, orders_found, content, approved_by FROM reports WHERE report_id = $1",
          [id],
        ),
      )
    ).rows[0]!;

  // Records a report, runs the Workflow on it until it is saved (or ends), and
  // returns the row. `then` runs while the Workflow waits for approval.
  interface RunOptions {
    until?: "saved" | "complete" | "errored";
    modify?: Modify;
    as?: Connection;
    then?: (reportId: string) => Promise<void>;
    // Step 14: a report of another length, ending with the same month as END.
    months?: number;
  }
  async function run(c: Connection, options: RunOptions = {}) {
    const reportId = crypto.randomUUID();
    const period = reportPeriod(END.slice(0, 7), new Date("2026-12-09T00:00:00Z"), options.months ?? 12)!;
    await withOwnerDb((db) =>
      db.query("INSERT INTO reports (org_id, report_id, started_by, period_start, period_end, months) VALUES ($1, $2, $3, $4, $5, $6)", [
        c.orgId, reportId, c.userId, period.start, period.end, period.months,
      ]),
    );
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await options.modify?.(m);
    });
    const as = options.as ?? c;
    await env.SALES_REPORTS.create({
      id: reportId,
      params: { tenant: { orgId: as.orgId, userId: as.userId, requestId: "test" }, reportId },
    });
    const until = options.until ?? "saved";
    if (options.then) {
      await instance.waitForStepResult({ name: "save report" });
      await options.then(reportId);
    }
    if (until === "saved") await instance.waitForStepResult({ name: "save report" });
    else await instance.waitForStatus(until);
    return reportOf(reportId);
  }

  it("builds a report whose numbers match the sales tools', over several pages", async () => {
    const user = await newCompany("Rita Report");
    await addOrders(user, PAGE_SIZE);
    const report = await run(user);
    expect(report).toMatchObject({ status: "awaiting_approval", reason: null, total_pages: 2, pages_read: 2 });

    const input = { orgId: user.orgId, from: START, to: END, limit: 20 };
    const ctx = { orgId: user.orgId, dbBinding: "HYPERDRIVE" };
    const [months, products, customers] = await forTenant(ctx, async (db) => [
      await salesSummary(db, "month", input),
      await salesSummary(db, "product", input),
      await salesSummary(db, "customer", input),
    ] as const);
    const content = report.content!;
    expect(content.orders).toBe(167 + PAGE_SIZE);
    expect(content.months).toHaveLength(12);
    expect(content.months).toEqual(months.groups);
    expect(content.products).toEqual(products.groups.map((g) => ({ product: g.product, units_sold: g.units_sold, revenue: g.revenue })));
    expect(content.customers).toEqual(customers.groups.map((g) => ({ customer: g.customer, orders: g.orders, revenue: g.revenue })));
    expect(content.revenue).toBeCloseTo(months.groups.reduce((sum, g) => sum + Number(g.revenue), 0), 2);
  }, 120_000);

  it("retries a failed step, and counts nothing twice", async () => {
    const user = await newCompany("Rey Retry");
    const clean = await run(user);
    await withOwnerDb((db) => db.query("DELETE FROM reports WHERE org_id = $1", [user.orgId]));
    const retried = await run(user, {
      modify: async (m) => {
        for (const name of ["prepare", "read orders page 1", "compute totals", "save report"]) {
          await m.mockStepError({ name }, new Error("Neon is asleep"), 1);
        }
      },
    });
    expect(retried).toEqual(clean);
    expect(retried.content!.orders).toBe(167);
  }, 120_000);

  it("reports zeros for a company with no orders", async () => {
    const report = await run(await newCompany("Nora None", false));
    expect(report).toMatchObject({ status: "awaiting_approval", total_pages: 0 });
    expect(report.content).toMatchObject({ orders: 0, revenue: 0, products: [], customers: [] });
    expect(report.content!.months.map((m) => m.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
  }, 60_000);

  it("marks the report failed when a step runs out of tries", async () => {
    const report = await run(await newCompany("Finn Fail", false), {
      until: "errored",
      modify: (m) => m.mockStepError({ name: "compute totals" }, new Error("still broken")),
    });
    expect(report).toMatchObject({ status: "failed", reason: REPORT_REASONS.broke, content: null });
  }, 60_000);

  it("refuses more orders than it can read, without retrying", async () => {
    const user = await newCompany("Manny Many");
    await addOrders(user, PAGE_SIZE * 20);
    expect(await run(user, { until: "errored" })).toMatchObject({ status: "failed", reason: REPORT_REASONS.tooManyOrders });
  }, 120_000);

  // Step 20, prompt 5: the company cancels while its report is queued. The
  // Workflow checks the plan right before saving, so nothing is saved.
  it("saves nothing if the company's plan was cancelled while the report was queued", async () => {
    const user = await newCompany("Cass Cancelled");
    await givePlan(user.orgId, "enterprise", "canceled");
    expect(await run(user)).toMatchObject({ status: "refused", reason: REPORT_REASONS.planLapsed, content: null });
  }, 60_000);

  it("saves nothing if the person who started it has been removed", async () => {
    const admin = await newCompany("Ada Admin", false);
    const left = await connectNewUser("Lee Left");
    orgs.push(left.orgId);
    // Lee starts a report in Lee's own company, then loses that membership.
    await removeMember(left);
    expect(await run(left)).toMatchObject({ status: "refused", reason: REPORT_REASONS.starterLeft, content: null });
    // Nobody else's company is affected.
    expect(await run(admin)).toMatchObject({ status: "awaiting_approval" });
  }, 60_000);

  // --- Approval -------------------------------------------------------------------

  // Calls approve_report, but holds its event back, so a test can change
  // something between the approval and the publishing. Returns what delivers it.
  async function approveButHold(admin: Connection, reportId: string): Promise<() => Promise<void>> {
    let held: { type: string; payload: unknown } | undefined;
    const get = vi.spyOn(env.SALES_REPORTS, "get").mockImplementation(
      async () => ({ sendEvent: async (e: typeof held) => void (held = e) }) as never,
    );
    const reply = await callTool(admin.token, "approve_report", { run_id: reportId });
    get.mockRestore();
    expect(reply.result?.structuredContent?.outcome).toBe("approval_sent");
    return async () => (await env.SALES_REPORTS.get(reportId)).sendEvent(held!);
  }
  // Adds someone to another user's company, as a member.
  const join = (who: Connection, company: Connection) =>
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), company.orgId, who.userId, new Date().toISOString())
      .run();

  it("publishes once an admin approves, and not before", async () => {
    const admin = await newCompany("Abe Approves", false);
    const report = await run(admin, {
      until: "complete",
      then: async (id) => {
        expect((await reportOf(id)).status).toBe("awaiting_approval");
        const reply = await callTool(admin.token, "approve_report", { run_id: id });
        expect(reply.result?.structuredContent?.outcome).toBe("approval_sent");
        // A second click changes nothing.
        await callTool(admin.token, "approve_report", { run_id: id });
      },
    });
    expect(report).toMatchObject({ status: "published", approved_by: admin.userId, reason: null });
  }, 60_000);

  it("doesn't publish if the approver is demoted between approving and publishing", async () => {
    const admin = await newCompany("Dot Demoted", false);
    const report = await run(admin, {
      until: "complete",
      then: async (id) => {
        const deliver = await approveButHold(admin, id);
        await setRole(admin, "member");
        await deliver();
      },
    });
    expect(report).toMatchObject({ status: "refused", reason: REPORT_REASONS.approverLostRole, approved_by: null });
  }, 60_000);

  it("doesn't publish if the approver, or the starter, is removed after the approval", async () => {
    for (const leaver of ["approver", "starter"] as const) {
      const admin = await newCompany(`Ada ${leaver}`, false);
      const starter = await connectNewUser(`Stu ${leaver}`);
      await join(starter, admin);
      // Stu started a report in Ada's company.
      const stu: Connection = { ...starter, orgId: admin.orgId };
      const report = await run(stu, {
        until: "complete",
        then: async (id) => {
          const deliver = await approveButHold(admin, id);
          await removeMember(leaver === "approver" ? admin : stu);
          await deliver();
        },
      });
      expect(report, leaver).toMatchObject({
        status: "refused",
        reason: leaver === "approver" ? REPORT_REASONS.approverLostRole : REPORT_REASONS.starterLeft,
        approved_by: null,
      });
    }
  }, 90_000);

  it("publishes a member's report when an admin approves it", async () => {
    const admin = await newCompany("Ava Admin", false);
    const starter = await connectNewUser("Moe Member");
    await join(starter, admin);
    const report = await run({ ...starter, orgId: admin.orgId }, {
      until: "complete",
      then: async (id) => void (await callTool(admin.token, "approve_report", { run_id: id })),
    });
    expect(report).toMatchObject({ status: "published", approved_by: admin.userId });
  }, 60_000);

  it("expires if nobody approves in time", async () => {
    const report = await run(await newCompany("Tim Timeout", false), {
      until: "complete",
      modify: (m) => m.forceEventTimeout({ name: "wait for approval" }),
    });
    expect(report).toMatchObject({ status: "expired", reason: REPORT_REASONS.notApproved, approved_by: null });
  }, 60_000);

  it("retries a publish that fails, and marks the report failed if it never works", async () => {
    const admin = await newCompany("Pat Publish", false);
    const approve = async (id: string) => void (await callTool(admin.token, "approve_report", { run_id: id }));
    const broken = new Error("Neon is asleep");
    expect(
      await run(admin, { until: "complete", then: approve, modify: (m) => m.mockStepError({ name: "publish report" }, broken, 1) }),
    ).toMatchObject({ status: "published" });
    expect(
      await run(admin, { until: "errored", then: approve, modify: (m) => m.mockStepError({ name: "publish report" }, broken) }),
    ).toMatchObject({ status: "failed", reason: REPORT_REASONS.broke, approved_by: null });
  }, 90_000);

  it("won't touch a report that belongs to another company", async () => {
    const owner = await newCompany("Olive Owner");
    const other = await newCompany("Oscar Other", false);
    // A run carrying Oscar's company, aimed at Olive's report.
    expect(await run(owner, { as: other, until: "errored" })).toMatchObject({ status: "queued", content: null, reason: null });
  }, 60_000);

  // --- Step 14: reports over 12 months wait for their size to be confirmed ------

  // The answer tasks/update would send for this user.
  const answer = (c: Connection, confirmed: boolean, as: Partial<{ orgId: string; userId: string }> = {}) => ({
    type: CONFIRMATION_EVENT,
    payload: { orgId: as.orgId ?? c.orgId, userId: as.userId ?? c.userId, requestId: "test", confirmed },
  });

  it("builds an 18-month report once its size is confirmed, after counting its orders", async () => {
    const user = await newCompany("Cora Confirm");
    const report = await run(user, { months: 18, modify: (m) => m.mockEvent(answer(user, true)) });
    expect(report).toMatchObject({ status: "awaiting_approval", reason: null });
    expect(report.content!.months).toHaveLength(18);
    expect(report.content!.months[0]!.month).toBe("2025-06");
    expect(report.orders_found).toBe(report.content!.orders);
  }, 120_000);

  it("doesn't ask about a report of 12 months or fewer", async () => {
    const report = await run(await newCompany("Sam Six"), { months: 6 });
    expect(report).toMatchObject({ status: "awaiting_approval" });
    expect(report.content!.months).toHaveLength(6);
  }, 120_000);

  it("waits for the answer, saying how many orders the report holds", async () => {
    const user = await newCompany("Wes Waits");
    const reportId = crypto.randomUUID();
    const period = reportPeriod(END.slice(0, 7), new Date("2026-12-09T00:00:00Z"), 18)!;
    await withOwnerDb((db) =>
      db.query("INSERT INTO reports (org_id, report_id, started_by, period_start, period_end, months) VALUES ($1, $2, $3, $4, $5, $6)", [
        user.orgId, reportId, user.userId, period.start, period.end, 18,
      ]),
    );
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await env.SALES_REPORTS.create({ id: reportId, params: { tenant: { orgId: user.orgId, userId: user.userId, requestId: "test" }, reportId } });
    await instance.waitForStepResult({ name: "prepare" });
    const waiting = await reportOf(reportId);
    expect(waiting).toMatchObject({ status: "awaiting_confirmation", pages_read: 0, content: null });
    expect(waiting.orders_found).toBeGreaterThan(0);
    // Answered for real now, as tasks/update would.
    await (await env.SALES_REPORTS.get(reportId)).sendEvent(answer(user, false));
    await instance.waitForStatus("complete");
    expect(await reportOf(reportId)).toMatchObject({ status: "cancelled", reason: REPORT_REASONS.declined, content: null });
  }, 120_000);

  it("cancels, saying why, when the user declines, nobody answers, or the answer isn't the starter's", async () => {
    const user = await newCompany("Dot Declines", false);
    const other = await newCompany("Otto Other", false);
    const cases: [RunOptions["modify"], string][] = [
      [(m) => m.mockEvent(answer(user, false)), REPORT_REASONS.declined],
      [(m) => m.forceEventTimeout({ name: "wait for size confirmation" }), REPORT_REASONS.notConfirmed],
      // Another company's user, and another user in this company.
      [(m) => m.mockEvent(answer(user, true, { orgId: other.orgId, userId: other.userId })), REPORT_REASONS.wrongAnswerer],
      [(m) => m.mockEvent(answer(user, true, { userId: other.userId })), REPORT_REASONS.wrongAnswerer],
    ];
    for (const [modify, reason] of cases) {
      expect(await run(user, { months: 18, until: "complete", modify }), reason).toMatchObject({ status: "cancelled", reason, content: null, pages_read: 0 });
    }
  }, 180_000);

  it("cancels the report of a user removed while it waited, whether a yes arrives or nothing does", async () => {
    // A yes in the right shape, from the right person; then no answer at all.
    const cases: ((c: Connection) => Modify)[] = [
      (c) => (m) => m.mockEvent(answer(c, true)),
      () => (m) => m.forceEventTimeout({ name: "wait for size confirmation" }),
    ];
    for (const modify of cases) {
      const left = await connectNewUser("Lou Left");
      orgs.push(left.orgId);
      await removeMember(left);
      expect(await run(left, { months: 18, until: "complete", modify: modify(left) })).toMatchObject({
        status: "cancelled",
        reason: REPORT_REASONS.starterLeft,
        content: null,
      });
    }
  }, 120_000);

  // Step 14: the whole task lifecycle on a real run. generate_sales_report
  // returns a task at once; tasks/get follows the Workflow until the report is
  // built, and the task's result is the saved report.
  it("finishes a task when its Workflow has built the report", async () => {
    const user = await newCompany("Theo Task");
    const reply = await callTool(user.token, "generate_sales_report", { last_month: END.slice(0, 7) }, TASKS_CLIENT);
    expect(reply.result).toMatchObject({ resultType: "task", status: "working" });
    const taskId = reply.result!.taskId as string;
    let task: Record<string, unknown> | undefined;
    await vi.waitFor(
      async () => {
        task = (await callMethod(user.token, "tasks/get", { taskId }, taskId, TASKS_CLIENT)).result;
        expect(task?.status).toBe("completed");
      },
      { timeout: 60_000, interval: 1_000 },
    );
    const saved = await reportOf(taskId);
    expect(saved.status).toBe("awaiting_approval");
    expect(task?.result).toMatchObject({ structuredContent: { run_id: taskId, summary: { orders: saved.content!.orders, revenue: saved.content!.revenue } } });
  }, 90_000);

  // Polls tasks/get, as a host does, until the task reaches `status`.
  async function taskReaches(c: Connection, taskId: string, status: string) {
    let task: Record<string, unknown> | undefined;
    await vi.waitFor(
      async () => {
        task = (await callMethod(c.token, "tasks/get", { taskId }, taskId, TASKS_FORM_CLIENT)).result;
        expect(task?.status).toBe(status);
      },
      { timeout: 60_000, interval: 1_000 },
    );
    return task!;
  }

  it("asks to confirm an 18-month report, then builds it when the answer comes with tasks/update", async () => {
    const user = await newCompany("Ida Input");
    const reply = await callTool(user.token, "generate_sales_report", { last_month: END.slice(0, 7), months: 18 }, TASKS_FORM_CLIENT);
    const taskId = reply.result!.taskId as string;
    const asking = await taskReaches(user, taskId, "input_required");
    const question = (asking.inputRequests as Record<string, { params: { message: string } }>).confirm_report_size!;
    expect(question.params.message).toContain("18 months");
    const update = await callMethod(
      user.token,
      "tasks/update",
      { taskId, inputResponses: { confirm_report_size: { action: "accept", content: { confirm: true } } } },
      taskId,
      TASKS_FORM_CLIENT,
    );
    expect(update.error).toBeUndefined();
    const done = await taskReaches(user, taskId, "completed");
    // The task's result is the whole saved report.
    expect((done.result as { structuredContent: { report: ReportContent } }).structuredContent.report).toEqual((await reportOf(taskId)).content);
    expect((await reportOf(taskId)).content!.months).toHaveLength(18);
  }, 120_000);

  it("cancelling a task terminates its Workflow run", async () => {
    const user = await newCompany("Cy Cancel", false);
    const reply = await callTool(user.token, "generate_sales_report", { last_month: END.slice(0, 7), months: 18 }, TASKS_FORM_CLIENT);
    const taskId = reply.result!.taskId as string;
    // Waiting for its size to be confirmed: a run that would otherwise sleep for a day.
    await taskReaches(user, taskId, "input_required");
    const cancel = await callMethod(user.token, "tasks/cancel", { taskId }, taskId, TASKS_FORM_CLIENT);
    expect(cancel.error).toBeUndefined();
    const cancelled = await taskReaches(user, taskId, "cancelled");
    expect(cancelled.statusMessage).toContain(REPORT_REASONS.cancelledByStarter);
    await vi.waitFor(async () => expect((await (await env.SALES_REPORTS.get(taskId)).status()).status).toBe("terminated"), {
      timeout: 30_000,
      interval: 1_000,
    });
    expect(await reportOf(taskId)).toMatchObject({ status: "cancelled", reason: REPORT_REASONS.cancelledByStarter, content: null });

    // Cancelled is final: a late "yes" and a second cancel change nothing,
    // and no report is ever saved.
    const late = await callMethod(
      user.token,
      "tasks/update",
      { taskId, inputResponses: { confirm_report_size: { action: "accept", content: { confirm: true } } } },
      taskId,
      TASKS_FORM_CLIENT,
    );
    expect(late.error).toBeUndefined();
    expect((await callMethod(user.token, "tasks/cancel", { taskId }, taskId, TASKS_FORM_CLIENT)).error).toBeUndefined();
    expect((await callMethod(user.token, "tasks/get", { taskId }, taskId, TASKS_FORM_CLIENT)).result).toMatchObject({ status: "cancelled" });
    expect((await (await env.SALES_REPORTS.get(taskId)).status()).status).toBe("terminated");
    expect(await reportOf(taskId)).toMatchObject({ status: "cancelled", content: null });
  }, 120_000);

  it("cancelling a task while it reads orders stops the run before it saves a report", async () => {
    const user = await newCompany("Mo Midway");
    // Hold the run on its first page: that read fails once, and the run then
    // waits 10 seconds before retrying. The cancel lands in that wait, while
    // the task is working, so this never races a run that finishes first.
    const create = env.SALES_REPORTS.create.bind(env.SALES_REPORTS);
    let held: Awaited<ReturnType<typeof introspectWorkflowInstance>> | undefined;
    vi.spyOn(env.SALES_REPORTS, "create").mockImplementation(async (options) => {
      held = await introspectWorkflowInstance(env.SALES_REPORTS, options!.id!);
      await held.modify(async (m) => m.mockStepError({ name: "read orders page 1" }, new Error("held for the test"), 1));
      return create(options);
    });
    try {
      const reply = await callTool(user.token, "generate_sales_report", { last_month: END.slice(0, 7) }, TASKS_CLIENT);
      const taskId = reply.result!.taskId as string;
      await vi.waitFor(async () => expect((await reportOf(taskId)).status).toBe("running"), { timeout: 30_000, interval: 200 });
      const working = (await callMethod(user.token, "tasks/get", { taskId }, taskId, TASKS_CLIENT)).result!;
      expect(working).toMatchObject({ status: "working", statusMessage: expect.stringMatching(/reading orders, page 1 of/) });

      expect((await callMethod(user.token, "tasks/cancel", { taskId }, taskId, TASKS_CLIENT)).error).toBeUndefined();
      expect((await callMethod(user.token, "tasks/get", { taskId }, taskId, TASKS_CLIENT)).result).toMatchObject({
        status: "cancelled",
        statusMessage: expect.stringContaining(REPORT_REASONS.cancelledByStarter),
      });
      await vi.waitFor(async () => expect((await (await env.SALES_REPORTS.get(taskId)).status()).status).toBe("terminated"), {
        timeout: 30_000,
        interval: 1_000,
      });
      // Past the moment the retry would have run: still no report saved.
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      expect(await reportOf(taskId)).toMatchObject({ status: "cancelled", content: null, pages_read: 0 });
    } finally {
      await held?.dispose();
    }
  }, 120_000);
});
