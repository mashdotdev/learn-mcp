-- 0003_audit_log.sql
--
-- THE AUDIT LOG OF TOOL CALLS (book lesson 18.12)
--
-- One row per tool call: who (the user's ID), which tool, when, and how it
-- ended. Written by src/audit.ts after every call that reaches a tool's
-- handler, whatever its outcome, including calls the plan check refused.
--
-- WHAT IT NEVER HOLDS. No arguments, no results, no names, emails, prices or
-- error messages, and nothing a client sent as text: the columns below are
-- all IDs, fixed words or numbers, and the CHECKs hold them to that shape, so
-- a later bug can't start storing personal data here by accident. user_id is
-- Better Auth's opaque user ID; turning it into a person needs the sign-in
-- database (D1), which only the server and its operator can read.
--
-- APPEND ONLY. The connector may add rows and read them back (row-level
-- security limits both to the company of the transaction). It has no UPDATE,
-- DELETE or TRUNCATE, so a stolen connector password, or a bug, can't rewrite
-- or erase what happened. Removing old rows is a job for the owner role.
--
-- Outcomes: ok, refused (the tool's own answer, e.g. a staff member calling a
-- manager tool), input_required (waiting for the person to confirm),
-- plan_limited (the company's plan or monthly usage stopped it) and failed.

CREATE TABLE audit_log (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  audit_id    bigint      GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     text        NOT NULL CHECK (user_id <> '' AND length(user_id) <= 64),
  request_id  text        NOT NULL CHECK (length(request_id) <= 64),
  tool        text        NOT NULL CHECK (tool ~ '^[a-z_]{1,64}$'),
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'refused', 'input_required', 'plan_limited', 'failed')),
  duration_ms integer     NOT NULL CHECK (duration_ms >= 0),
  -- For a failure only: a Postgres error code (23505) or the error's class
  -- name. Never its message.
  error_code  text        CHECK (error_code ~ '^[A-Za-z0-9_]{1,64}$'),
  PRIMARY KEY (org_id, audit_id)
);

-- "What happened in this company lately", newest first.
CREATE INDEX audit_log_recent_idx ON audit_log (org_id, at DESC);

GRANT SELECT, INSERT ON audit_log TO stockroom_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON audit_log FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
