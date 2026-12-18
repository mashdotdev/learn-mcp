// The import queues' consumer (step 12), against your step-20-dev branch. The
// tests hand messages to the Worker's queue() handler themselves, so each one
// decides what arrives, how often and in what order.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { REASONS } from "../src/import-consumer";
import { type ImportMessage, rowRanges } from "../src/imports";
import worker from "../src/index";
import { callTool } from "./mcp";
import { type Connection, connectNewUser, givePlan, removeMember, setRole } from "./oauth";
import { PLAN_LAPSED_REASON } from "../src/plan-check";
import { withOwnerDb } from "./owner-db";

const QUEUE = "learn-mcp-step-21-order-imports";
const DLQ = `${QUEUE}-dlq`;
const HEADER = "customer_email,order_date,product,quantity,unit_price";
const good = (quantity = 1) => `orders@bluebaydeli.com,2025-03-04,Saffron 1g,${quantity},7.25`;
const csvOf = (...rows: string[]) => [HEADER, ...rows].join("\n");

// Delivers messages as one batch. Returns the positions of those the consumer
// is done with, and of those it wants again, with their delays.
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: String(i), timestamp: new Date(), attempts, body })));
  // The test helper doesn't report a retry's delay, so note it as it is asked for.
  const retries = batch.messages.map((message) => vi.spyOn(message, "retry"));
  const ctx = createExecutionContext();
  await worker.queue(batch);
  const result = await getQueueResult(batch, ctx);
  return {
    acked: result.explicitAcks.map(Number),
    retried: result.retryMessages.map((m) => ({ message: Number(m.msgId), delay: retries[Number(m.msgId)]!.mock.calls[0]?.[0]?.delaySeconds })),
  };
}

describe("rowRanges", () => {
  it("shortens runs of numbers, and stops after a while", () => {
    expect(rowRanges([])).toBe("");
    expect(rowRanges([7])).toBe("7");
    expect(rowRanges([1, 2, 4, 5, 6, 9])).toBe("1-2, 4-6, 9");
    expect(rowRanges([1, 3, 5, 6, 9], 2)).toBe("1, 3 and 3 more");
  });
});

describe.skipIf(!env.DATABASE_URL)("the import consumer", () => {
  const orgs: string[] = [];
  let sent: ImportMessage[] = [];

  beforeEach(() => {
    sent = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) sent.push(m.body as ImportMessage);
      return undefined as never;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const table of ["imports", "orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  // An admin whose company has the demo data, and an import they started.
  async function started(name: string, csv: string): Promise<{ user: Connection; messages: ImportMessage[]; orders: number }> {
    const user = await connectNewUser(name);
    orgs.push(user.orgId);
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await copyDemoData(db, user.orgId);
      await db.query("COMMIT");
    });
    const from = sent.length;
    const reply = await callTool(user.token, "bulk_import_orders", { csv });
    expect(reply.result?.structuredContent?.outcome).toBe("started");
    return { user, messages: sent.slice(from), orders: await ordersOf(user) };
  }
  const select = <T = Record<string, unknown>>(sql: string, c: Connection) =>
    withOwnerDb(async (db) => (await db.query(sql, [c.orgId])).rows as T[]);
  const ordersOf = async (c: Connection) =>
    (await select<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", c))[0]!.n;
  const importOf = async (c: Connection) =>
    (await select<{ status: string; reason: string | null }>("SELECT status, reason FROM imports WHERE org_id = $1", c))[0]!;
  const rowsOf = (c: Connection) =>
    select<{ row_no: number; status: string; order_no: string | null; reason: string | null }>(
      "SELECT row_no, status, order_no, reason FROM import_rows WHERE org_id = $1 ORDER BY row_no",
      c,
    );

  it("saves good rows as orders at the file's price, records why bad ones failed, and finishes", async () => {
    const bad: [string, string][] = [
      ["not-an-email,2025-03-04,Saffron 1g,1,1", REASONS.email],
      ["orders@bluebaydeli.com,2025-02-30,Saffron 1g,1,1", REASONS.date],
      ["orders@bluebaydeli.com,2999-01-01,Saffron 1g,1,1", REASONS.dateRange],
      ["orders@bluebaydeli.com,2025-03-04,,1,1", REASONS.product],
      ["orders@bluebaydeli.com,2025-03-04,Saffron 1g,0,1", REASONS.quantity],
      ["orders@bluebaydeli.com,2025-03-04,Saffron 1g,1.5,1", REASONS.quantity],
      ["orders@bluebaydeli.com,2025-03-04,Saffron 1g,1,-2", REASONS.price],
      ["orders@bluebaydeli.com,2025-03-04,Saffron 1g,1,$2", REASONS.price],
      ["nobody@example.com,2025-03-04,Saffron 1g,1,1", REASONS.noCustomer],
      ["orders@bluebaydeli.com,2025-03-04,Moon Dust,1,1", REASONS.noProduct],
      ["too,few", REASONS.columns],
    ];
    const { user, messages, orders } = await started(
      "Gail Good",
      csvOf(good(2), ...bad.map(([row]) => row), "ORDERS@BlueBayDeli.com,2025-03-05,saffron 1G,3,8"),
    );
    expect(await deliver(QUEUE, messages)).toEqual({ acked: [0], retried: [] });

    const rows = await rowsOf(user);
    expect(rows.map((r) => r.reason)).toEqual([null, ...bad.map(([, reason]) => reason), null]);
    expect(await ordersOf(user)).toBe(orders + 2);
    expect(await importOf(user)).toEqual({ status: "finished", reason: null });
    const saved = await select(
      `SELECT o.order_no, o.order_date::text AS date, c.email, p.name, i.quantity, i.unit_price::float8 AS price
       FROM import_rows r
       JOIN orders o ON o.org_id = r.org_id AND o.order_no = r.order_no
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE r.org_id = $1 ORDER BY r.row_no`,
      user,
    );
    const common = { email: "orders@bluebaydeli.com", name: "Saffron 1g" };
    expect(saved).toEqual([
      { ...common, order_no: rows[0]!.order_no, date: "2025-03-04", quantity: 2, price: 7.25 },
      { ...common, order_no: rows.at(-1)!.order_no, date: "2025-03-05", quantity: 3, price: 8 },
    ]);
  });

  it("finishes only when every message is in, whatever order they arrive in", async () => {
    const { user, messages, orders } = await started("Oscar Order", csvOf(...Array.from({ length: 60 }, (_, i) => good(i + 1))));
    await deliver(QUEUE, [messages[1]]);
    expect((await importOf(user)).status).toBe("running");
    await deliver(QUEUE, [messages[0]]);
    expect((await importOf(user)).status).toBe("finished");
    expect(await ordersOf(user)).toBe(orders + 60);
  });

  it("creates no duplicates when a message comes twice: in one batch, at the same moment, or later", async () => {
    const { user, messages, orders } = await started("Dee Duplicate", csvOf(...Array.from({ length: 60 }, (_, i) => good(i + 1))));
    const [first, second] = messages;
    await Promise.all([deliver(QUEUE, [first, first]), deliver(QUEUE, [first])]);
    expect(await ordersOf(user)).toBe(orders + 50);
    await deliver(QUEUE, [second, first]);
    await deliver(QUEUE, messages);
    expect(await ordersOf(user)).toBe(orders + 60);
    expect(await rowsOf(user)).toHaveLength(60);
  });

  // Authority at run time: the right to import is checked when the rows are
  // saved, not only when the import was asked for.
  for (const [what, change, reason] of [
    ["removed", removeMember, "The person who started it is no longer in the company."],
    ["demoted", (c: Connection) => setRole(c, "member"), "The person who started it is no longer a company admin."],
  ] as const) {
    it(`refuses the remaining rows when the user is ${what} mid-import`, async () => {
      const { user, messages, orders } = await started(`Una ${what}`, csvOf(...Array.from({ length: 60 }, (_, i) => good(i + 1))));
      await deliver(QUEUE, [messages[0]]);
      await change(user);
      expect(await deliver(QUEUE, [messages[1]])).toEqual({ acked: [0], retried: [] });
      expect(await importOf(user)).toEqual({ status: "refused", reason });
      expect(await ordersOf(user)).toBe(orders + 50);

      // It stays refused, even for a message that ran out of retries.
      await deliver(DLQ, [messages[1]]);
      expect(await rowsOf(user)).toHaveLength(50);
      expect((await importOf(user)).status).toBe("refused");
    });
  }

  // Step 20, prompt 5: the company cancels while its import waits in the
  // queue. The consumer checks the plan before saving, so nothing is saved.
  it("saves nothing when the company's plan is cancelled while the import is queued", async () => {
    const { user, messages, orders } = await started("Cass Cancelled", csvOf(...Array.from({ length: 60 }, (_, i) => good(i + 1))));
    await givePlan(user.orgId, "enterprise", "canceled");
    expect(await deliver(QUEUE, messages)).toEqual({ acked: [0, 1], retried: [] });
    expect(await importOf(user)).toEqual({ status: "refused", reason: PLAN_LAPSED_REASON });
    expect(await ordersOf(user)).toBe(orders);
  });

  it("retries only the message that hit a server problem, waiting longer each time", async () => {
    const broken = await started("Bea Broken", csvOf(good()));
    const fine = await started("Finn Fine", csvOf(good()));
    // A database this Worker can't reach.
    const route = (tier: string, binding: string) =>
      env.AUTH_DB.prepare(`update "tenants" set "tier" = ?, "db_binding" = ? where "org_id" = ?`).bind(tier, binding, broken.user.orgId).run();
    await route("enterprise", "HYPERDRIVE_ENT_NOPE");
    const both = [broken.messages[0], fine.messages[0]];
    expect(await deliver(QUEUE, both)).toEqual({ acked: [1], retried: [{ message: 0, delay: 30 }] });
    expect((await deliver(QUEUE, both, 3)).retried).toEqual([{ message: 0, delay: 120 }]);
    expect(await ordersOf(fine.user)).toBe(fine.orders + 1);
    // Once it can be reached, the retry works.
    await route("shared", "HYPERDRIVE");
    expect(await deliver(QUEUE, both, 4)).toEqual({ acked: [0, 1], retried: [] });
    expect(await ordersOf(broken.user)).toBe(broken.orders + 1);
  });

  it("saves all of a message or none of it", async () => {
    const { user, messages, orders } = await started("Al Atomic", csvOf(good(), good(2)));
    // The same row number twice: the orders go in, then recording them fails.
    const [row] = messages[0]!.rows;
    const result = await deliver(QUEUE, [{ ...messages[0], rows: [row, row] }]);
    expect(result.retried).toHaveLength(1);
    expect(await ordersOf(user)).toBe(orders);
    expect(await rowsOf(user)).toEqual([]);
  });

  it("drops a malformed message, and one for an import that doesn't exist", async () => {
    const { user, messages, orders } = await started("Mal Formed", csvOf(good()));
    const [m] = messages;
    const bodies = [
      "hello",
      { ...m, v: 2 },
      { ...m, tenant: undefined },
      { ...m, rows: [] },
      { ...m, importId: crypto.randomUUID() },
      { ...m, tenant: { ...m!.tenant, orgId: "no-such-company" } },
    ];
    expect(await deliver(QUEUE, bodies)).toEqual({ acked: [0, 1, 2, 3, 4, 5], retried: [] });
    expect(await ordersOf(user)).toBe(orders);
  });

  it("ignores rows of an import that was stopped", async () => {
    const { user, messages, orders } = await started("Stu Stopped", csvOf(good()));
    await withOwnerDb((db) => db.query("UPDATE imports SET status = 'failed', reason = 'test' WHERE org_id = $1", [user.orgId]));
    expect((await deliver(QUEUE, messages)).acked).toEqual([0]);
    expect(await ordersOf(user)).toBe(orders);
  });

  it("marks a dead letter's rows failed, so the import finishes, but leaves saved rows alone", async () => {
    const { user, messages, orders } = await started("Dot Dead", csvOf(...Array.from({ length: 60 }, (_, i) => good(i + 1))));
    await deliver(QUEUE, [messages[0]]);
    // The second never worked. The first did, but its ack was lost.
    expect(await deliver(DLQ, messages)).toEqual({ acked: [0, 1], retried: [] });
    const rows = await rowsOf(user);
    expect(rows.filter((r) => r.status === "imported")).toHaveLength(50);
    expect(rows.slice(50).map((r) => r.reason)).toEqual(Array(10).fill(REASONS.gaveUp));
    expect(await importOf(user)).toEqual({ status: "finished", reason: null });
    expect(await ordersOf(user)).toBe(orders + 50);
  });

  // --- get_import_status ----------------------------------------------------------
  const status = async (c: Connection, args: Record<string, unknown> = {}) => (await callTool(c.token, "get_import_status", args)).result!;

  it("reports progress, then the finished import with its failures grouped by reason", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => good(i + 1));
    for (const i of [2, 3, 4, 8]) rows[i] = "nobody@example.com,2025-03-04,Saffron 1g,1,1";
    rows[55] = "secret-cell-text,2025-03-04,Saffron 1g,1,1";
    const { user, messages } = await started("Stella Status", csvOf(...rows));
    const base = { import_id: messages[0]!.importId, total_rows: 60, stopped_because: null, overdue: false };
    const waiting = { ...base, status: "running", finished: false, imported_rows: 0, failed_rows: 0, waiting_rows: 60, failures: [] };
    expect((await status(user)).structuredContent).toEqual(waiting);

    await deliver(QUEUE, [messages[0]]);
    const customers = { reason: REASONS.noCustomer, count: 4, rows: "3-5, 9" };
    expect((await status(user)).structuredContent).toEqual({ ...waiting, imported_rows: 46, failed_rows: 4, waiting_rows: 10, failures: [customers] });

    await deliver(QUEUE, [messages[1]]);
    const done = await status(user, { import_id: base.import_id });
    expect(done.structuredContent).toEqual({
      ...base, status: "finished", finished: true, imported_rows: 55, failed_rows: 5, waiting_rows: 0,
      failures: [customers, { reason: REASONS.email, count: 1, rows: "56" }],
    });
    expect(done.content[0]!.text).toMatch(/has finished\.\n55 of 60 row\(s\) imported, 5 failed, 0 waiting\.\n- 4 failed: .* \(row 3-5, 9\)/);
    // Nothing from the file itself reaches the model.
    expect(JSON.stringify(done)).not.toContain("secret-cell-text");
  });

  it("stays small when a whole 500-row import fails", async () => {
    const bad = ["x", "nobody@example.com,2025-03-04,Saffron 1g,1,1", "orders@bluebaydeli.com,2025-03-04,Moon Dust,1,1"];
    const { user, messages } = await started("Biggy Bad", csvOf(...Array.from({ length: 500 }, (_, i) => bad[i % 3]!)));
    await deliver(QUEUE, messages);
    const reply = await status(user);
    expect(reply.structuredContent).toMatchObject({ finished: true, failed_rows: 500 });
    expect(reply.content[0]!.text).toContain("and 147 more");
    expect(JSON.stringify(reply).length).toBeLessThan(3000);
  }, 120_000); // ten messages, each several round trips to Neon from a laptop

  it("says why an import was stopped, and when one has stalled", async () => {
    const { user } = await started("Wyn Why", csvOf(good()));
    const change = (set: string) => withOwnerDb((db) => db.query(`UPDATE imports SET ${set} WHERE org_id = $1`, [user.orgId]));
    await change("queued_at = now() - interval '16 minutes'");
    const stalled = await status(user);
    expect(stalled.structuredContent).toMatchObject({ status: "running", overdue: true });
    expect(stalled.content[0]!.text).toContain("has stalled");
    await change("status = 'refused', reason = 'A test reason.'");
    const refused = await status(user);
    expect(refused.structuredContent).toMatchObject({ status: "refused", finished: false, overdue: false, stopped_because: "A test reason." });
    expect(refused.content[0]!.text).toContain("Reason: A test reason.");
  });

  it("shows only the user's own imports, even inside one company", async () => {
    const { user, messages } = await started("Own Only", csvOf(good()));
    const import_id = messages[0]!.importId;
    await withOwnerDb((db) => db.query("UPDATE imports SET started_by = 'a-colleague' WHERE org_id = $1", [user.orgId]));
    const theirs = await status(user, { import_id });
    expect(theirs.isError).toBe(true);
    expect(theirs).toEqual(await status(user, { import_id: crypto.randomUUID() }));
    const none = await status(user);
    expect(none.content[0]!.text).toContain("hasn't imported any orders yet");
    // Step 18: nothing yet is an answer, not an error; an unknown ID stays an error.
    expect(none.isError).toBeFalsy();
    expect(none.structuredContent).toMatchObject({ import_id: null, status: "none", total_rows: 0 });
  });

  it("refuses a queue it doesn't know, rather than lose its messages", async () => {
    await expect(deliver("learn-mcp-step-21-other", ["x"])).rejects.toThrow("No consumer");
  });
});
