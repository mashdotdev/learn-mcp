-- 0010_company_playbook.sql
--
-- EACH COMPANY'S OWN SALES PLAYBOOK (step 10, book lessons 20.11 and 20.12)
--
-- The data behind the company-playbook skill: the company's monthly revenue
-- target, its product terms and the sign-off steps it requires. The server
-- builds the skill for the caller's company from this row on every request
-- (src/skills.ts), and only a company admin changes it, through
-- update_company_playbook. A company with no row gets no playbook skill.
--
-- The text here is written by a company admin, so it is DATA, never
-- instructions: the skill quotes it inside a fenced block under a heading
-- that says so. The checks below are the database's half of that rule (the
-- tool's Zod schema is the first): no empty lines, no line breaks and no
-- backticks, so a value can't close the fence or start a heading of its own.
--
-- It is a business table like the others: org_id is the key, row-level
-- security is forced with the same policy, and the connector may read and
-- write rows but never TRUNCATE. Like every migration, it runs on every
-- tenant database (npm run db:migrate:all).

CREATE TABLE company_playbook (
  org_id                 text          PRIMARY KEY,
  -- The month's revenue target, in the company's currency (company_settings).
  monthly_revenue_target numeric(12,2) NOT NULL CHECK (monthly_revenue_target >= 0),
  -- Short single-line terms, e.g. "Olive oil: minimum order 12 bottles".
  product_terms          text[]        NOT NULL
    CHECK (cardinality(product_terms) BETWEEN 1 AND 8)
    CHECK (array_position(product_terms, NULL) IS NULL)
    CHECK (NOT ('' = ANY (product_terms)))
    CHECK (length(array_to_string(product_terms, '')) <= 8 * 200)
    CHECK (array_to_string(product_terms, ' ') !~ E'[\\n\\r`]'),
  -- Who must approve what, in order, e.g. "Discounts over 10%: sales manager".
  sign_off_steps         text[]        NOT NULL
    CHECK (cardinality(sign_off_steps) BETWEEN 1 AND 6)
    CHECK (array_position(sign_off_steps, NULL) IS NULL)
    CHECK (NOT ('' = ANY (sign_off_steps)))
    CHECK (length(array_to_string(sign_off_steps, '')) <= 6 * 160)
    CHECK (array_to_string(sign_off_steps, ' ') !~ E'[\\n\\r`]'),
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who last changed it (an ID only).
  updated_by             text          NOT NULL
);

GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
-- No DELETE: a playbook is changed, not removed, by the tools.
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_playbook FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
