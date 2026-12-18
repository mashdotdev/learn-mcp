-- 0001_connector_role.sql
--
-- THE WORKER'S OWN DATABASE ROLE (least privilege, book lessons 19.8 and 19.10)
--
-- Stockroom Inventory's data lives in its own Neon project
-- (stockroom-inventory), on two branches: staging (the top-level Worker,
-- local dev and the tests) and production. Two roles share the work:
--   neondb_owner   runs these migrations and maintenance scripts. It never
--                  serves a request. On Neon it joins neon_superuser, which
--                  carries BYPASSRLS, so it must not.
--   stockroom_app  the connector: the only role the Worker uses. It may read
--                  and write the rows each later migration grants it, and
--                  nothing else: it can't change the schema, can't TRUNCATE,
--                  and can't skip row-level security.
--
-- The role is created here, with SQL, on purpose. Roles made in the Neon
-- Console, CLI or API join neon_superuser and get BYPASSRLS; a role made with
-- CREATE ROLE gets only what we grant.
--
-- It is created NOLOGIN, with no password: a password is a secret and never
-- goes in git. `npm run db:connector -- --dev` (or --prod) sets one per
-- branch, outside git, and writes the connection string where the Worker
-- reads it (.dev.vars locally, a Worker secret when deployed).
--
-- Roles are not copied to Neon branches that already exist, so this file runs
-- on each branch; it is safe on a branch that already has the role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;

-- Nobody but the owner creates objects in public. (Postgres 15+ already
-- revokes this from PUBLIC; saying it again makes the rule visible here.)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- The connector may use the schema. Each table's own migration grants it
-- exactly the row rights that table needs, turns on forced row-level
-- security and adds the company policy:
--
--   CREATE POLICY tenant_isolation ON <table> FOR ALL TO stockroom_app
--     USING      (org_id = current_setting('app.tenant_id', true))
--     WITH CHECK (org_id = current_setting('app.tenant_id', true));
--
-- src/db.ts's forTenant() sets app.tenant_id for one transaction only, from
-- the verified token's company. With no company set, current_setting returns
-- NULL (or ''), which matches no org_id, so a query that forgot to set the
-- company sees no rows and can write none (failing closed).
GRANT USAGE ON SCHEMA public TO stockroom_app;
