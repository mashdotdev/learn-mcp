-- 0017_service_roles.sql
--
-- A SERVICE IDENTITY FOR WORK WITH NO PERSON BEHIND IT (step 17, book lesson
-- 20.14)
--
-- The outbox sweeper (src/event-consumer.ts) runs every 5 minutes from cron.
-- No user asked for it, so it must not act with a user's authority, and it
-- shouldn't hold the connector's full rights either: stockroom_app can read
-- and write every business table. The sweeper needs exactly two things:
--   - find events whose publishing was missed (read a few outbox columns),
--     and re-queue them;
--   - delete events past the retention period.
--
-- So it gets its own role, stockroom_sweeper, with only those rights. The
-- Worker still connects as stockroom_app, and switches to this role for the
-- sweeper's transaction only (SET LOCAL ROLE in src/db.ts), so no new
-- password or connection string is needed. Inside that transaction it can't
-- read an order, a customer, an event's data, or write anything but a delete
-- of old outbox rows. Row-level security still applies, through its own
-- policy below.
--
-- NOLOGIN: nobody can connect as it directly. Like 0005, safe to run on a
-- branch that already has the role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_sweeper') THEN
    CREATE ROLE stockroom_sweeper NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;

-- The connector may switch to it (SET), and back at the end of the
-- transaction. INHERIT FALSE: the connector does NOT get this role's rights
-- or policies on its own, so the one-policy-per-role rule of 0006 still holds
-- for it. (Postgres 16+; Neon runs 18.)
GRANT stockroom_sweeper TO stockroom_app WITH INHERIT FALSE, SET TRUE;

GRANT USAGE ON SCHEMA public TO stockroom_sweeper;
-- Only the columns the sweeper reads: which rows are unpublished and old,
-- and the envelope to re-queue them with. Not the event's data.
GRANT SELECT (org_id, seq, user_id, request_id, occurred_at, pub_seq) ON event_outbox TO stockroom_sweeper;
GRANT DELETE ON event_outbox TO stockroom_sweeper;

CREATE POLICY sweeper_isolation ON event_outbox FOR ALL TO stockroom_sweeper
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
