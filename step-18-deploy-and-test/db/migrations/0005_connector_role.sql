-- 0005_connector_role.sql
--
-- THE WORKER'S OWN DATABASE ROLE (least privilege, book lessons 19.8 and 19.10)
--
-- Until now the Worker connected as the owner (neondb_owner), the role that
-- created the tables and runs these migrations. On Neon the owner is a member
-- of neon_superuser, which carries BYPASSRLS: it skips row-level security no
-- matter what, and it can drop or alter any table. A server that answers
-- requests from the internet should never hold that much power.
--
-- So we split the work between two roles:
--   neondb_owner   runs migrations and maintenance scripts (db:seed). It never
--                  serves a request.
--   stockroom_app  the connector: the only role the Worker uses, through
--                  Hyperdrive. It can read and write business rows, and
--                  nothing else: it can't change the schema, can't TRUNCATE,
--                  can't skip row-level security (added in 0006).
--
-- The role is created here, with SQL, on purpose. Roles made in the Neon
-- Console, CLI or API join neon_superuser and get BYPASSRLS; a role made with
-- CREATE ROLE gets only what we grant below.
--
-- It is created NOLOGIN, with no password: a password is a secret and never
-- goes in git. `npm run db:connector` sets one per branch, outside git, and
-- puts the connection string where the Worker reads it (.dev.vars locally,
-- the Hyperdrive config in production).
--
-- Roles are not copied to Neon branches that already exist, so this file runs
-- on each branch (step-06 and step-06-dev); it is safe on a branch that
-- already has the role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;

-- Nobody but the owner creates objects in public. (Postgres 15+ already
-- revokes this from PUBLIC; saying it again makes the rule visible here.)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- The business tables: read and write rows, nothing more. Identity columns
-- (the generated IDs) need no sequence grant. No CREATE on the schema and no
-- ownership means no CREATE, ALTER or DROP.
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON categories, customers, products, orders, order_items
  TO stockroom_app;

-- compare_designs reads the original spreadsheet. It is fixed sample data
-- with no org_id, the same for every company, so read-only access to that one
-- table is all the connector gets in staging. The other staging tables and the
-- migrations' own schema_migrations table stay owner-only.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- TRUNCATE empties a table without looking at rows, so row-level security
-- never applies to it (lesson 19.10). Nobody keeps that right, not even the
-- owner: emptying a business table is never part of normal work, and an owner
-- who truly needs it must grant it back to itself on purpose.
REVOKE TRUNCATE ON categories, customers, products, orders, order_items
  FROM PUBLIC, stockroom_app, CURRENT_USER;
