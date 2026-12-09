// THE DATA MATRIX (book lesson 19.12)
//
// Acts as one company (A) against every business table and every tool, and
// must find nothing of another company's (B). Both companies get the same
// demo data, so B also gets marker rows nobody else has: a customer, a
// product, a category and an order whose names appear nowhere else. If any
// marker shows up in A's results, or A's counts include B's rows, the matrix
// fails.
//
// Three layers:
//   1. the connector role, straight at each table, with RLS doing the work:
//      reads as A, as B, and with no company at all; writes against B's rows;
//      one pooled connection switching companies 50 times; concurrent calls.
//   2. every tool through /mcp, as A, with arguments that reach all its data.
//   3. "not found" replies that are identical for another company's row and
//      for no row at all.
// The owner (bypassing RLS) only sets up, counts the truth, and cleans up.
//
// Runs against your step-15-dev branch; skipped without a DATABASE_URL.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPARISONS } from "../src/compare";
import { forTenant } from "../src/db";
import { copyDemoData } from "../src/demo-data";
import { QUESTIONS, SUMMARY_GROUPS } from "../src/questions";
import { withConnectorNoTenant } from "./connector-db";
import { callTool, type ToolReply } from "./mcp";
import { connectNewUser } from "./oauth";
import { withOwnerDb } from "./owner-db";

const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

// B's rows that exist nowhere else.
const MARK = {
  category: "B-Only Marker Category",
  customer: "Zed Marker Wholesale",
  email: "marker@b-only.test",
  city: "Markerville",
  product: "B-Only Marker Product",
  orderNo: "SO-99999",
};
const MARKERS = ["B-Only Marker", "Zed Marker", "marker@b-only.test", "Markerville", "SO-99999"];

function leaks(reply: unknown): string[] {
  const text = JSON.stringify(reply);
  return MARKERS.filter((m) => text.includes(m));
}

describe.skipIf(!env.DATABASE_URL)("data matrix", () => {
  let a: { token: string; orgId: string; dbBinding: string };
  let b: { token: string; orgId: string; dbBinding: string };
  // The true row counts per company and table, read by the owner.
  const truth: Record<string, Record<string, number>> = {};

  beforeAll(async () => {
    a = await connectNewUser("Matrix Company A");
    b = await connectNewUser("Matrix Company B");
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await copyDemoData(db, a.orgId);
      await copyDemoData(db, b.orgId);
      const cat = await db.query<{ id: number }>(
        "INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id AS id",
        [b.orgId, MARK.category],
      );
      const cust = await db.query<{ id: number }>(
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id AS id",
        [b.orgId, MARK.customer, MARK.email, MARK.city],
      );
      const prod = await db.query<{ id: number }>(
        "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 1.23) RETURNING product_id AS id",
        [b.orgId, cat.rows[0]!.id, MARK.product],
      );
      const order = await db.query<{ id: number }>(
        "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-15') RETURNING order_id AS id",
        [b.orgId, MARK.orderNo, cust.rows[0]!.id],
      );
      await db.query(
        "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 7, 1.23)",
        [b.orgId, order.rows[0]!.id, prod.rows[0]!.id],
      );
      await db.query("COMMIT");
      for (const org of [a.orgId, b.orgId]) {
        truth[org] = {};
        for (const table of TABLES) {
          const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [org]);
          truth[org]![table] = rows[0]!.n;
        }
      }
    });
  });

  afterAll(async () => {
    const orgs = [a?.orgId, b?.orgId].filter(Boolean);
    await withOwnerDb(async (db) => {
      for (const table of ["orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  // --- 1. The connector, straight at each table ------------------------------

  describe("each table, through the connector role", () => {
    it.each(TABLES)("%s: A sees exactly its own rows, B exactly its own", async (table) => {
      for (const org of [a.orgId, b.orgId]) {
        // No WHERE clause on purpose: row-level security alone decides.
        const seen = await forTenant({ orgId: org, dbBinding: "HYPERDRIVE" }, async (db) => {
          const { rows } = await db.query<{ total: number; foreign: number }>(
            `SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE org_id <> current_setting('app.tenant_id'))::int AS foreign
             FROM ${table}`,
          );
          return rows[0]!;
        });
        expect(seen.total, `${table} as ${org}`).toBe(truth[org]![table]);
        expect(seen.total).toBeGreaterThan(0);
        expect(seen.foreign).toBe(0);
      }
      expect(truth[b.orgId]![table]).toBe(truth[a.orgId]![table]! + 1); // B's marker row
    });

    it.each(TABLES)("%s: with no company set, the connector sees nothing", async (table) => {
      const n = await withConnectorNoTenant(async (db) => {
        const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        return rows[0]!.n;
      });
      expect(n).toBe(0);
    });

    it.each(TABLES)("%s: A can't change or delete B's rows", async (table) => {
      const changed = await forTenant(a, async (db) => {
        const updated = await db.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [b.orgId]);
        const deleted = await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [b.orgId]);
        return (updated.rowCount ?? 0) + (deleted.rowCount ?? 0);
      });
      expect(changed).toBe(0);
      const still = await withOwnerDb(async (db) => {
        const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [b.orgId]);
        return rows[0]!.n;
      });
      expect(still).toBe(truth[b.orgId]![table]);
    });

    it("refuses A writing a row for B into every table (WITH CHECK)", async () => {
      const ids = await withOwnerDb(async (db) => {
        const one = async (sql: string) => (await db.query<{ id: number }>(sql, [b.orgId])).rows[0]!.id;
        return {
          category: await one("SELECT category_id AS id FROM categories WHERE org_id = $1 LIMIT 1"),
          customer: await one("SELECT customer_id AS id FROM customers WHERE org_id = $1 LIMIT 1"),
          product: await one("SELECT product_id AS id FROM products WHERE org_id = $1 LIMIT 1"),
          order: await one("SELECT order_id AS id FROM orders WHERE org_id = $1 LIMIT 1"),
        };
      });
      const attempts: Record<(typeof TABLES)[number], [string, unknown[]]> = {
        categories: ["INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [b.orgId]],
        customers: [
          "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Planted', 'planted@example.com', 'X')",
          [b.orgId],
        ],
        products: [
          "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Planted', 1)",
          [b.orgId, ids.category],
        ],
        orders: [
          "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-PLANTED', $2, '2026-11-01')",
          [b.orgId, ids.customer],
        ],
        order_items: [
          "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 99, $3, 1, 1)",
          [b.orgId, ids.order, ids.product],
        ],
      };
      for (const table of TABLES) {
        const [sql, params] = attempts[table];
        await expect(forTenant(a, (db) => db.query(sql, params)), table).rejects.toThrow(/row-level security/);
      }
      // And A can't move one of its own rows over to B.
      await expect(
        forTenant(a, (db) => db.query("UPDATE categories SET org_id = $1 WHERE org_id = $2", [b.orgId, a.orgId])),
      ).rejects.toThrow(/row-level security/);
    });

    it("keeps companies apart on one reused connection, 50 switches in a row", async () => {
      await withConnectorNoTenant(async (db) => {
        for (let i = 0; i < 50; i++) {
          const org = i % 2 === 0 ? a.orgId : b.orgId;
          await db.query("BEGIN");
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
          const { rows } = await db.query<{ me: string; markers: number }>(
            "SELECT current_setting('app.tenant_id', true) AS me, count(*)::int AS markers FROM customers WHERE email = $1",
            [MARK.email],
          );
          await db.query("COMMIT");
          expect(rows[0]).toEqual({ me: org, markers: org === b.orgId ? 1 : 0 });
        }
        // After the last COMMIT, the connection carries no company.
        const after = await db.query<{ me: string | null; n: number }>(
          "SELECT current_setting('app.tenant_id', true) AS me, (SELECT count(*)::int FROM orders) AS n",
        );
        expect(after.rows[0]!.me ?? "").toBe("");
        expect(after.rows[0]!.n).toBe(0);
      });
      // 200 round trips to Neon from a laptop: give it time.
    }, 120_000);

    it("gives 20 concurrent calls for A and B each their own answer", async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => {
          const ctx = i % 2 === 0 ? a : b;
          return forTenant(
            ctx,
            async (db) => {
              const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [
                ctx.orgId,
              ]);
              return { org: ctx.orgId, n: rows[0]!.n };
            },
            { readOnly: true },
          );
        }),
      );
      for (const r of results) expect(r.n).toBe(truth[r.org]!.orders);
    });
  });

  // --- 2. Every tool, as company A ---------------------------------------------

  describe("every tool, as company A", () => {
    it("describe_schema counts exactly A's rows", async () => {
      const reply = await callTool(a.token, "describe_schema", {});
      expect(leaks(reply)).toEqual([]);
      const tables = reply.result?.structuredContent?.tables as { table: string; rowsInYourCompany: number }[];
      for (const t of tables) expect(t.rowsInYourCompany, t.table).toBe(truth[a.orgId]![t.table]);
    });

    it("answer_business_question shows nothing of B's in any question", async () => {
      for (const question of QUESTIONS) {
        const reply = await callTool(a.token, "answer_business_question", { question, limit: 25 });
        expect(reply.result?.isError, question).toBeFalsy();
        expect(leaks(reply), question).toEqual([]);
      }
    });

    it("compare_designs shows nothing of B's in any comparison", async () => {
      for (const comparison of COMPARISONS) {
        const reply = await callTool(a.token, "compare_designs", { comparison });
        expect(reply.result?.isError, comparison).toBeFalsy();
        expect(leaks(reply), comparison).toEqual([]);
      }
    });

    it("list_orders pages through exactly A's orders, and B's marker can't be found by filter", async () => {
      let cursor: string | null = null;
      let count = 0;
      do {
        const reply: ToolReply = await callTool(a.token, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
        expect(leaks(reply)).toEqual([]);
        count += (reply.result?.structuredContent?.orders as unknown[]).length;
        cursor = reply.result?.structuredContent?.next_cursor as string | null;
      } while (cursor);
      expect(count).toBe(truth[a.orgId]!.orders);

      for (const filter of [{ customer: "Zed Marker" }, { customer: MARK.email }, { product: "B-Only" }]) {
        const reply = await callTool(a.token, "list_orders", filter);
        expect(reply.result?.structuredContent?.orders, JSON.stringify(filter)).toEqual([]);
      }
      // The marker is real: B finds it with the same filter.
      const own = await callTool(b.token, "list_orders", { customer: "Zed Marker" });
      expect((own.result?.structuredContent?.orders as { order_no: string }[])[0]?.order_no).toBe(MARK.orderNo);
    });

    it("get_sales_summary shows nothing of B's, by month, product or customer", async () => {
      for (const group_by of SUMMARY_GROUPS) {
        const reply = await callTool(a.token, "get_sales_summary", { group_by, limit: 25 });
        expect(leaks(reply), group_by).toEqual([]);
        expect((reply.result?.structuredContent?.totals as { orders: number }).orders).toBe(truth[a.orgId]!.orders);
      }
    });

    it("list_company_members lists only A's people", async () => {
      const reply = await callTool(a.token, "list_company_members", {});
      expect(JSON.stringify(reply)).not.toContain("Matrix Company B");
      expect(JSON.stringify(reply)).toContain("Matrix Company A");
    });
  });

  // --- 3. "Not found" is the same for B's row and for no row -----------------

  describe("not found", () => {
    const same = (reply: ToolReply, value: string) => reply.result?.content[0]?.text.replace(value, "<value>");

    it("create_order: B's customer is as unknown to A as a customer that doesn't exist", async () => {
      const item = [{ product: "Saffron 1g", quantity: 1 }];
      const theirs = await callTool(a.token, "create_order", { customer_email: MARK.email, items: item });
      const nobody = await callTool(a.token, "create_order", { customer_email: "nobody@nowhere.test", items: item });
      expect(theirs.result?.isError).toBe(true);
      expect(same(theirs, MARK.email)).toBe(same(nobody, "nobody@nowhere.test"));
    });

    it("create_order: B's product is as unknown to A as a product that doesn't exist", async () => {
      const email = "orders@bluebaydeli.com";
      const theirs = await callTool(a.token, "create_order", {
        customer_email: email,
        items: [{ product: MARK.product, quantity: 1 }],
      });
      const nothing = await callTool(a.token, "create_order", {
        customer_email: email,
        items: [{ product: "No Such Product", quantity: 1 }],
      });
      expect(theirs.result?.isError).toBe(true);
      expect(same(theirs, MARK.product)).toBe(same(nothing, "No Such Product"));
      // Neither attempt wrote anything.
      const orders = await forTenant(a, async (db) => (await db.query("SELECT 1 FROM orders WHERE org_id = $1", [a.orgId])).rowCount);
      expect(orders).toBe(truth[a.orgId]!.orders);
    });
  });
});
