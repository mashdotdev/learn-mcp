-- 0006_row_level_security.sql
--
-- ROW-LEVEL SECURITY (book lessons 19.8 and 19.9)
--
-- Until now, keeping companies apart depended on every query remembering
-- `WHERE org_id = $1`. One forgotten clause, one bug, and a tool would show
-- one company another's orders. Row-level security moves that rule into the
-- database: Postgres adds the policy's condition to every query the connector
-- runs on these tables, whatever the query says.
--
-- How the company reaches the policy: src/db.ts's forTenant() opens a
-- transaction and runs
--   SELECT set_config('app.tenant_id', $1, true)
-- with the company from the verified token. The `true` makes the setting last
-- for that transaction only, so a pooled connection never carries one
-- company's setting into the next request (lesson 19.9).
--
-- The policy, for each business table:
--   USING       which existing rows a query may see, update or delete
--   WITH CHECK  which rows it may write (insert, or change a row into)
-- Both say: only rows whose org_id is the current company.
--
-- Failing closed: current_setting('app.tenant_id', true) returns NULL when no
-- company was set (or '' on a connection where it was set and has since
-- ended). `org_id = NULL` is never true and no org_id is '', so a query that
-- forgot to set the company sees no rows and can write none.
--
-- ENABLE turns the policies on. FORCE applies them to the table's owner too,
-- so no role that owns a table skips them by accident. Roles with BYPASSRLS
-- still skip them: on Neon that includes neondb_owner (via neon_superuser),
-- which is exactly why the Worker never connects as the owner (0005).
--
-- The policy is granted TO stockroom_app only. Any other role without
-- BYPASSRLS gets no policy at all, which means no rows.

ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories  FORCE  ROW LEVEL SECURITY;
ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE  ROW LEVEL SECURITY;
ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE  ROW LEVEL SECURITY;
ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON categories FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON customers FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON products FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON orders FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON order_items FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- What row-level security does NOT cover, and how this database closes it
-- (lesson 19.10). The role check test (test/role-check.test.ts) fails if any
-- of these stops being true:
-- - TRUNCATE ignores policies: no role holds it on these tables (0005).
-- - A SECURITY DEFINER function runs as its owner, who bypasses RLS: there
--   are none, and the connector may execute none.
-- - A view runs with its owner's rights unless it is security_invoker, and a
--   materialized view is a copy with no policies: there are none the
--   connector can read.
-- - Unique and foreign keys are checked across all rows: every key starts
--   with org_id (0004), so a clash can only happen inside one company.
