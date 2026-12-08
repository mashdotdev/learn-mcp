// The generate_sales_report Workflow (step 13), against your step-13-dev branch.
// Each test records a report, as start_sales_report will, then runs the real
// Workflow on it.
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { forTenant } from "../src/db";
import { salesSummary } from "../src/questions";
import { computeTotals, PAGE_SIZE, REPORT_REASONS, type ReportContent } from "../src/report-workflow";
import { type Connection, connectNewUser, removeMember } from "./oauth";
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
        db.query<{ status: string; reason: string | null; total_pages: number | null; pages_read: number; content: ReportContent | null }>(
          "SELECT status, reason, total_pages, pages_read, content FROM reports WHERE report_id = $1",
          [id],
        ),
      )
    ).rows[0]!;

  // Records a report, runs the Workflow on it until it ends, and returns the row.
  async function run(c: Connection, options: { until?: "complete" | "errored"; modify?: Modify; as?: Connection } = {}) {
    const reportId = crypto.randomUUID();
    await withOwnerDb((db) =>
      db.query("INSERT INTO reports (org_id, report_id, started_by, period_start, period_end) VALUES ($1, $2, $3, $4, $5)", [
        c.orgId, reportId, c.userId, START, END,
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
    await instance.waitForStatus(options.until ?? "complete");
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

  it("won't touch a report that belongs to another company", async () => {
    const owner = await newCompany("Olive Owner");
    const other = await newCompany("Oscar Other", false);
    // A run carrying Oscar's company, aimed at Olive's report.
    expect(await run(owner, { as: other, until: "errored" })).toMatchObject({ status: "queued", content: null, reason: null });
  }, 60_000);
});
