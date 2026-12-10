// Checks the normalized sales schema on your step-16-dev branch: the demo data
// arrived whole, and the constraints refuse bad rows, above all a row that
// points at another company's row. Every test runs in a transaction that is
// rolled back, so the branch is left as the migrations made it.
// Needs `npm run db:migrate` on that branch first. Skipped without a
// DATABASE_URL (see vitest.config.ts).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/db";
import { withOwnerDb } from "./owner-db";

const DEMO = "demo-company";

// Runs `fn` in a transaction and always rolls it back.
function inRollback<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      return await fn(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

// Postgres error codes: https://www.postgresql.org/docs/current/errcodes-appendix.html
const FOREIGN_KEY_VIOLATION = "23503";
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";

async function expectSqlError(
  db: Db,
  sql: string,
  params: unknown[],
  code: string,
): Promise<void> {
  await db.query("SAVEPOINT attempt");
  await expect(db.query(sql, params)).rejects.toMatchObject({ code });
  await db.query("ROLLBACK TO SAVEPOINT attempt");
}

describe.skipIf(!env.DATABASE_URL)("normalized sales schema", () => {
  it("holds the whole spreadsheet for the demo company, totals unchanged", async () => {
    const totals = await withOwnerDb(async (db) => {
      const { rows } = await db.query<{ orders: number; lines: number; revenue: string }>(
        `SELECT
           (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
           count(*)::int AS lines,
           sum(quantity * unit_price)::text AS revenue
         FROM order_items WHERE org_id = $1`,
        [DEMO],
      );
      const { rows: flat } = await db.query<{ revenue: string }>(
        "SELECT sum(quantity * unit_price)::text AS revenue FROM staging.sales_1nf",
      );
      return { ...rows[0]!, flatRevenue: flat[0]!.revenue };
    });
    expect(totals.orders).toBe(167);
    expect(totals.lines).toBe(427);
    expect(totals.revenue).toBe(totals.flatRevenue);
  });

  it("refuses an order that points at another company's customer", async () => {
    await inRollback(async (db) => {
      const { rows } = await db.query<{ customer_id: number }>(
        "SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1",
        [DEMO],
      );
      // The customer ID exists, but belongs to the demo company. Because the
      // foreign key is (org_id, customer_id), company B can't use it.
      await expectSqlError(
        db,
        "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-1', $2, '2026-12-01')",
        ["company-b", rows[0]!.customer_id],
        FOREIGN_KEY_VIOLATION,
      );
    });
  });

  it("refuses an order line that points at another company's product", async () => {
    await inRollback(async (db) => {
      const { rows } = await db.query<{ product_id: number }>(
        "SELECT product_id FROM products WHERE org_id = $1 LIMIT 1",
        [DEMO],
      );
      await db.query(
        "INSERT INTO customers (org_id, name, email, city) VALUES ('company-b', 'B Shop', 'b@shop.com', 'Austin')",
      );
      const order = await db.query<{ order_id: number }>(
        `INSERT INTO orders (org_id, order_no, customer_id, order_date)
         SELECT 'company-b', 'SO-1', customer_id, '2026-12-01' FROM customers WHERE org_id = 'company-b'
         RETURNING order_id`,
      );
      await expectSqlError(
        db,
        "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('company-b', $1, 1, $2, 1, 1.00)",
        [order.rows[0]!.order_id, rows[0]!.product_id],
        FOREIGN_KEY_VIOLATION,
      );
    });
  });

  it("keeps emails unique per company, not across companies", async () => {
    await inRollback(async (db) => {
      // The demo company already has this customer.
      await expectSqlError(
        db,
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Copy', 'orders@bluebaydeli.com', 'Houston')",
        [DEMO],
        UNIQUE_VIOLATION,
      );
      // Another company may have a customer with the same email.
      await expect(
        db.query(
          "INSERT INTO customers (org_id, name, email, city) VALUES ('company-b', 'Blue Bay Deli', 'orders@bluebaydeli.com', 'Houston')",
        ),
      ).resolves.toMatchObject({ rowCount: 1 });
    });
  });

  it("refuses values the business rules forbid", async () => {
    await inRollback(async (db) => {
      await expectSqlError(
        db,
        "UPDATE order_items SET quantity = 0 WHERE org_id = $1",
        [DEMO],
        CHECK_VIOLATION,
      );
      await expectSqlError(
        db,
        "UPDATE products SET list_price = -1 WHERE org_id = $1",
        [DEMO],
        CHECK_VIOLATION,
      );
      await expectSqlError(
        db,
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Caps', 'Orders@Caps.com', 'Waco')",
        [DEMO],
        CHECK_VIOLATION,
      );
    });
  });

  it("keeps a product's facts when an order is deleted (no delete anomaly)", async () => {
    await inRollback(async (db) => {
      await db.query("DELETE FROM orders WHERE org_id = $1 AND order_no = 'SO-10050'", [DEMO]);
      const { rows } = await db.query<{ list_price: string }>(
        "SELECT list_price::text FROM products WHERE org_id = $1 AND name = 'Saffron 1g'",
        [DEMO],
      );
      expect(rows[0]?.list_price).toBe("14.00");
      // And a product that has sales can't be deleted out from under them.
      await expectSqlError(
        db,
        "DELETE FROM products WHERE org_id = $1 AND name = 'Basmati Rice 5kg'",
        [DEMO],
        FOREIGN_KEY_VIOLATION,
      );
    });
  });
});
