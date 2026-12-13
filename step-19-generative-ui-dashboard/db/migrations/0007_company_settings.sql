-- 0007_company_settings.sql
--
-- EACH COMPANY'S OWN SETTINGS (book lesson 19.11)
--
-- Per-company rules live in data, not in code: one row per company, read by
-- get_company_settings and changed only by a company admin through
-- update_company_settings. There is no shared default row. A company that
-- hasn't set its settings has no row, and the tools say so, rather than
-- quietly using another company's (or a made-up) value.
--
-- It is a business table like the others: org_id is the key, row-level
-- security is forced with the same policy, and the connector may read and
-- write rows but never TRUNCATE. The Worker caches a company's row in Workers
-- KV under org:<orgId>:settings and deletes that entry on every update.
--
-- Like every migration, it runs on every tenant database (npm run
-- db:migrate:all), so an enterprise company's settings live in its own
-- project, next to its own sales data.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY,
  -- ISO 4217 code, e.g. USD, EUR, PKR: three capital letters.
  currency                char(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's fiscal year starts: 1 = January ... 12 = December.
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Orders at or above this amount count as large sales (in the currency above).
  sales_threshold         numeric(12,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who last changed them (an ID, not a
  -- name or email: no personal data from the sign-in database is copied here).
  updated_by              text          NOT NULL
);

GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
-- No DELETE: a company's settings are changed, not removed, by the tools.
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_settings FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
