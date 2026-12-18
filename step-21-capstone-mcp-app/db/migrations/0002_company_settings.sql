-- 0002_company_settings.sql
--
-- EACH COMPANY'S OWN SETTINGS (book lesson 19.11; NOTES.md section 2)
--
-- Per-company rules live in data, not in code: one row per company, read by
-- get_company_settings and changed only by a manager through
-- update_company_settings. There is no shared default row. A company that
-- hasn't saved its settings has no row, and the tools say so, rather than
-- quietly using another company's (or a made-up) value.
--
-- No cache: the Worker reads this row from Neon every time (src/settings.ts),
-- because the approval threshold decides whether a purchase order waits for
-- a manager, and a stale copy could let one through.

CREATE TABLE company_settings (
  org_id                 text          PRIMARY KEY CHECK (org_id <> ''),
  -- ISO 4217 code, e.g. USD, EUR, PKR: three capital letters.
  currency               char(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Purchase orders whose total is at or above this amount (in the currency
  -- above) wait for a manager's approval. 0 means every purchase order does.
  approval_threshold     numeric(12,2) NOT NULL DEFAULT 0 CHECK (approval_threshold >= 0),
  -- The delivery lead time to assume for a supplier that has none of its own.
  default_lead_time_days smallint      NOT NULL DEFAULT 7 CHECK (default_lead_time_days BETWEEN 0 AND 365),
  -- The next purchase order number this company hands out (PO-0001, ...).
  -- Taken and bumped in the transaction that creates the order (prompt 4), so
  -- numbers are per company and never shared between companies.
  next_po_number         integer       NOT NULL DEFAULT 1 CHECK (next_po_number > 0),
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the manager who last changed them (an ID, not
  -- a name or email: no personal data from the sign-in database is copied).
  updated_by             text          NOT NULL CHECK (updated_by <> '' AND length(updated_by) <= 64)
);

GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
-- No DELETE: a company's settings are changed, not removed, by the tools.
-- TRUNCATE skips row-level security, so nobody keeps it (lesson 19.10).
REVOKE DELETE, TRUNCATE ON company_settings FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_settings FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
