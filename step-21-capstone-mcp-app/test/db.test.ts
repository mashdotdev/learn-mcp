// Proves the Worker itself, running in workerd like production, can reach
// Neon through src/db.ts's forTenant, as the connector role, with the company
// set for exactly one transaction. Uses the staging branch; skipped when no
// DATABASE_URL is available (see vitest.config.ts).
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

  it("refuses a database binding other than the shared one, without connecting", async () => {
    await expect(forTenant({ orgId: "db-test-company", dbBinding: "HYPERDRIVE_ENT_ANY" }, (db) => db.query("SELECT 1"))).rejects.toThrow(
      /Unknown database binding/,
    );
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
      forTenant(SOME_COMPANY, (db) => db.query("SELECT 1 FROM public.schema_migrations LIMIT 1")),
    ).rejects.toThrow(/permission denied/);
    await expect(forTenant(SOME_COMPANY, (db) => db.query("TRUNCATE company_settings"))).rejects.toThrow(
      /permission denied/,
    );
  });

  it("refuses to run without a company", async () => {
    await expect(forTenant({ orgId: "", dbBinding: "HYPERDRIVE" }, (db) => db.query("SELECT 1"))).rejects.toThrow(/company/);
  });

  it("makes read-only transactions refuse writes", async () => {
    await expect(
      forTenant(SOME_COMPANY, (db) => db.query("UPDATE company_settings SET currency = 'EUR' WHERE org_id = $1", [SOME_COMPANY.orgId]), {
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
