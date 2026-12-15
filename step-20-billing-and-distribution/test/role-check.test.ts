// THE ROLE CHECK (book lessons 19.10 and 19.12)
//
// Reads Postgres's own catalog, as the owner, and fails if anything would let
// the connector role see or change another company's rows without going
// through row-level security: a role that can skip RLS, a table that isn't
// forced, a policy missing a clause or open to everyone, and the routes RLS
// never covers (TRUNCATE, SECURITY DEFINER functions, views and materialized
// views). The data matrix (data-matrix.test.ts) shows what happens; this file
// shows why, and catches mistakes that don't leak any rows yet.
//
// Runs against your step-20-dev branch; skipped without a DATABASE_URL.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withOwnerDb } from "./owner-db";

const CONNECTOR = "stockroom_app";
const BUSINESS_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
  "company_settings",
  "company_playbook",
  "policy_documents",
  "policy_passages",
  "imports",
  "import_rows",
  "reports",
  // Step 15: the events outbox.
  "event_outbox",
  // Step 18: the audit log of tool calls.
  "audit_log",
  // Step 20: each company's plan, its Checkout sessions, the Stripe events done.
  "company_plans",
  "checkout_sessions",
  "stripe_events",
];
// Step 20: the Stripe webhook's service role (migration 0020) may look up one
// session's or one subscription's company, by the ID set for its transaction.
const LOOKUP_RULE = /= current_setting\('app\.lookup_key'::text, true\)/;
const SERVICE_ROLES = ["{stockroom_sweeper}", "{stockroom_billing}"];
// The policy condition every business table must have, in both clauses.
const COMPANY_RULE = /org_id = current_setting\('app\.tenant_id'::text, true\)/;

const query = <T>(sql: string, params: unknown[] = []) =>
  withOwnerDb(async (db) => (await db.query(sql, params)).rows as T[]);

describe.skipIf(!env.DATABASE_URL)("role check", () => {
  it("gives the connector role no way to skip row-level security or change the schema", async () => {
    const [role] = await query<Record<string, boolean>>(
      `SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb,
              -- membership in neon_superuser would hand it BYPASSRLS's company
              EXISTS (SELECT 1 FROM pg_roles s WHERE s.rolname = 'neon_superuser'
                      AND pg_has_role(r.oid, s.oid, 'MEMBER')) AS in_neon_superuser
       FROM pg_roles r WHERE rolname = $1`,
      [CONNECTOR],
    );
    expect(role).toEqual({
      rolcanlogin: true,
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      in_neon_superuser: false,
    });

    // No CREATE on any schema it can see, and it owns nothing: no DDL.
    const creatable = await query<{ nspname: string }>(
      `SELECT nspname FROM pg_namespace
       WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
         AND has_schema_privilege($1, oid, 'CREATE')`,
      [CONNECTOR],
    );
    expect(creatable).toEqual([]);
    const owned = await query<{ relname: string }>(
      "SELECT relname FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)",
      [CONNECTOR],
    );
    expect(owned).toEqual([]);
  });

  it("forces row-level security on every business table", async () => {
    const tables = await query<{ relname: string; enabled: boolean; forced: boolean }>(
      `SELECT relname, relrowsecurity AS enabled, relforcerowsecurity AS forced
       FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1) ORDER BY relname`,
      [BUSINESS_TABLES],
    );
    expect(tables).toHaveLength(BUSINESS_TABLES.length);
    for (const t of tables) expect(t, t.relname).toMatchObject({ enabled: true, forced: true });
  });

  it("gives every business table a company policy with both USING and WITH CHECK, for the connector only", async () => {
    const policies = await query<{ tablename: string; policyname: string; roles: string; cmd: string; qual: string | null; with_check: string | null }>(
      `SELECT tablename, policyname, roles::text, cmd, qual, with_check
       FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1)`,
      [BUSINESS_TABLES],
    );
    // Step 18: the outbox sweeper's service role (migration 0017) has its own
    // policy on event_outbox, the same company rule, and none anywhere else.
    // It can't widen the connector's access: the connector doesn't inherit
    // that role (checked below).
    const sweeper = policies.filter((p) => p.roles === "{stockroom_sweeper}");
    expect(sweeper.map((p) => p.tablename)).toEqual(BUSINESS_TABLES.includes("event_outbox") ? ["event_outbox"] : []);
    for (const p of sweeper) {
      expect(p.qual).toMatch(COMPANY_RULE);
      expect(p.with_check).toMatch(COMPANY_RULE);
    }
    // Step 20: the billing role's two lookups, read-only, each limited to the
    // one ID set for the transaction. No company rule: there is no company
    // yet when the webhook arrives (src/db.ts forLookup).
    const billing = policies.filter((p) => p.roles === "{stockroom_billing}");
    expect(billing.map((p) => p.tablename).sort()).toEqual(["checkout_sessions", "company_plans"]);
    for (const p of billing) {
      expect(p.cmd, p.tablename).toBe("SELECT");
      expect(p.qual, p.tablename).toMatch(LOOKUP_RULE);
    }
    for (const role of ["stockroom_sweeper", "stockroom_billing"]) {
      const inherits = await query<{ inherit_option: boolean }>(
        `SELECT a.inherit_option FROM pg_auth_members a
         WHERE a.roleid = (SELECT oid FROM pg_roles WHERE rolname = $2)
           AND a.member = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
        [CONNECTOR, role],
      );
      expect(inherits, role).toEqual([{ inherit_option: false }]);
    }

    for (const table of BUSINESS_TABLES) {
      const mine = policies.filter((p) => p.tablename === table && !SERVICE_ROLES.includes(p.roles));
      // Policies are OR-ed together: a second, wider policy would undo the
      // first. Exactly one per table for the connector.
      expect(mine, table).toHaveLength(1);
      const [p] = mine;
      expect(p!.roles, table).toBe(`{${CONNECTOR}}`);
      expect(p!.cmd, table).toBe("ALL");
      expect(p!.qual, `${table}: USING`).toMatch(COMPANY_RULE);
      // Without WITH CHECK, Postgres reuses USING for a FOR ALL policy, so no
      // row leaks yet; but the rule for writes is then implicit and breaks
      // the moment someone splits the policy per command. Required here.
      expect(p!.with_check, `${table}: WITH CHECK`).toMatch(COMPANY_RULE);
    }
  });

  it("lets neither role TRUNCATE a business table, because TRUNCATE ignores row-level security", async () => {
    const rows = await query<{ relname: string; connector: boolean; owner: boolean; anyone: boolean }>(
      `SELECT c.relname,
              has_table_privilege($1, c.oid, 'TRUNCATE') AS connector,
              has_table_privilege(c.relowner, c.oid, 'TRUNCATE') AS owner,
              -- PUBLIC's own grant, read from the table's access list
              EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
                      WHERE a.grantee = 0 AND a.privilege_type = 'TRUNCATE') AS anyone
       FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($2)`,
      [CONNECTOR, BUSINESS_TABLES],
    );
    expect(rows).toHaveLength(BUSINESS_TABLES.length);
    for (const r of rows) expect(r, r.relname).toMatchObject({ connector: false, owner: false, anyone: false });
  });

  it("leaves the connector no SECURITY DEFINER function, ordinary view or materialized view to read through", async () => {
    // A SECURITY DEFINER function runs as its owner, who bypasses RLS.
    const definers = await query<{ fn: string }>(
      `SELECT n.nspname || '.' || p.proname AS fn
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [CONNECTOR],
    );
    expect(definers).toEqual([]);

    // A view runs with its owner's rights unless it is security_invoker; a
    // materialized view is a stored copy with no policies at all.
    const views = await query<{ view: string; kind: string }>(
      `SELECT n.nspname || '.' || c.relname AS view, c.relkind::text AS kind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_table_privilege($1, c.oid, 'SELECT')
         AND (c.relkind = 'm'
              OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)))`,
      [CONNECTOR],
    );
    expect(views).toEqual([]);
  });

  it("grants the connector only the business tables and the shared demo spreadsheet", async () => {
    const readable = await query<{ name: string }>(
      `SELECT n.nspname || '.' || c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_table_privilege($1, c.oid, 'SELECT')
       ORDER BY 1`,
      [CONNECTOR],
    );
    expect(readable.map((r) => r.name)).toEqual([
      // No org_id: the same for everyone. Step 20's plan catalogue
      // (read-only) and step 5's flat spreadsheet.
      ...[...BUSINESS_TABLES.map((t) => `public.${t}`), "public.plans"].sort(),
      "staging.flat_sales",
    ]);
  });
});
