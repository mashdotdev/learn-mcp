// Proves the Worker itself, running in workerd like production, can reach
// Neon through src/db.ts's forTenant, as the connector role, with the company
// set for exactly one transaction. Uses your step-10-dev branch; skipped when
// no DATABASE_URL is available (see vitest.config.ts).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";

const SOME_COMPANY = { orgId: "db-test-company", dbBinding: "HYPERDRIVE" };

describe.skipIf(!env.DATABASE_URL)("Neon connection", () => {
  it("runs a query from the Worker runtime, with the company set for the transaction", async () => {
    const row = await forTenant(SOME_COMPANY, async (db) => {
      const result = await db.query<{ answer: number; version: string; company: string }>(
        `SELECT 1 + 1 AS answer, current_setting('server_version') AS version,
                current_setting('app.tenant_id', true) AS company`,
      );
      return result.rows[0];
    });
    expect(row?.answer).toBe(2);
    expect(row?.version).toMatch(/^\d+/);
    expect(row?.company).toBe("db-test-company");
  });

  // Step 8: an HNSW search filters to the company after finding the nearest
  // vectors, so it must keep scanning until it has enough of the company's own
  // rows (migration 0009). Set per transaction, like the company.
  it("turns on pgvector's iterative index scan for the transaction only", async () => {
    const inside = await forTenant(SOME_COMPANY, async (db) =>
      (await db.query<{ v: string }>("SELECT current_setting('hnsw.iterative_scan', true) AS v")).rows[0]?.v,
    );
    expect(inside).toBe("strict_order");
  });

  it("connects as the connector role, which can't skip row-level security or change the schema", async () => {
    const me = await forTenant(SOME_COMPANY, async (db) => {
      const { rows } = await db.query<{ who: string; bypass: boolean; superuser: boolean; create: boolean }>(
        `SELECT current_user AS who, rolbypassrls AS bypass, rolsuper AS superuser,
                has_schema_privilege('public', 'CREATE') AS create
         FROM pg_roles WHERE rolname = current_user`,
      );
      return rows[0];
    });
    expect(me).toEqual({ who: "stockroom_app", bypass: false, superuser: false, create: false });
    // Owner-only tables stay out of reach.
    await expect(
      forTenant(SOME_COMPANY, (db) => db.query("SELECT 1 FROM staging.sales_1nf LIMIT 1")),
    ).rejects.toThrow(/permission denied/);
    await expect(forTenant(SOME_COMPANY, (db) => db.query("TRUNCATE order_items"))).rejects.toThrow(
      /permission denied/,
    );
  });

  it("refuses to run without a company", async () => {
    await expect(forTenant({ orgId: "", dbBinding: "HYPERDRIVE" }, (db) => db.query("SELECT 1"))).rejects.toThrow(/company/);
  });

  it("makes read-only transactions refuse writes", async () => {
    await expect(
      forTenant(SOME_COMPANY, (db) => db.query("DELETE FROM orders WHERE org_id = $1", [SOME_COMPANY.orgId]), {
        readOnly: true,
      }),
    ).rejects.toThrow(/read-only transaction/);
  });

  it("closes the connection even when the query fails", async () => {
    await expect(
      forTenant(SOME_COMPANY, (db) => db.query("SELECT * FROM a_table_that_does_not_exist")),
    ).rejects.toThrow(/does not exist/);
    // A fresh call still works: nothing was left half-open.
    await expect(forTenant(SOME_COMPANY, (db) => db.query("SELECT 1"))).resolves.toBeDefined();
  });
});
