-- 0006_playbook_and_imports.sql
--
-- TWO SMALL TABLES FOR PROMPT 6 (NOTES.md sections 3 and 6)
--
-- company_playbook: each company's own purchasing rules (its weekly budget,
--   reorder rules and who approves what), served only to that company as the
--   company-playbook skill (src/playbook.ts, src/skills.ts), and to clients
--   without skills through get_reorder_review_guide. A company with no row
--   gets no playbook skill.
--
-- imports: one row per CSV import (a supplier's price list or a stock count),
--   so a retried import_csv call with the same request_id gets the first
--   call's answer instead of writing twice, and a manager can see what an
--   import did. The import is written in the same transaction as this row
--   (src/imports.ts): no queue, no background work.
--
-- Both are business tables like the rest: org_id first, row-level security
-- forced with the same one policy, no DELETE and no TRUNCATE for anyone.

-- --- The company playbook -----------------------------------------------------------
-- The text is written by a company manager, so it is DATA, never
-- instructions: the skill quotes it inside a fenced block under a heading
-- that says so. These checks are the database's half of that rule (the
-- tool's Zod schema is the first): no empty lines, no line breaks and no
-- backticks, so a value can't close the fence or start a heading of its own.

CREATE TABLE company_playbook (
  org_id          text           PRIMARY KEY CHECK (org_id <> ''),
  -- The most the company wants to spend on purchase orders in one week, in
  -- its currency (company_settings). 0 means no weekly budget.
  weekly_budget   numeric(12,2)  NOT NULL CHECK (weekly_budget >= 0),
  -- e.g. "Fresh produce: never more than one week of sales".
  reorder_rules   text[]         NOT NULL
    CHECK (cardinality(reorder_rules) BETWEEN 1 AND 8)
    CHECK (array_position(reorder_rules, NULL) IS NULL)
    CHECK (NOT ('' = ANY (reorder_rules)))
    CHECK (length(array_to_string(reorder_rules, '')) <= 8 * 200)
    CHECK (array_to_string(reorder_rules, ' ') !~ E'[\\n\\r`]'),
  -- Who approves what, e.g. "Orders over 2000 USD: Sam, the owner".
  approvers       text[]         NOT NULL
    CHECK (cardinality(approvers) BETWEEN 1 AND 6)
    CHECK (array_position(approvers, NULL) IS NULL)
    CHECK (NOT ('' = ANY (approvers)))
    CHECK (length(array_to_string(approvers, '')) <= 6 * 160)
    CHECK (array_to_string(approvers, ' ') !~ E'[\\n\\r`]'),
  updated_at      timestamptz    NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the manager who last changed it (an ID only).
  updated_by      text           NOT NULL CHECK (updated_by <> '' AND length(updated_by) <= 64)
);

-- --- CSV imports --------------------------------------------------------------------

CREATE TABLE imports (
  org_id         text         NOT NULL CHECK (org_id <> ''),
  import_id      bigint       GENERATED ALWAYS AS IDENTITY,
  -- price_list: one supplier's prices (supplier_products). stock_count: the
  -- quantities counted on the shelves (count movements).
  kind           text         NOT NULL CHECK (kind IN ('price_list', 'stock_count')),
  -- The supplier a price list is for; NULL for a stock count.
  supplier_id    bigint,
  -- The caller's key for this import: the same key again returns this row.
  request_id     text         NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  -- A hash of the rows, so the same key with a different file is refused.
  file_hash      text         NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  total_rows     integer      NOT NULL CHECK (total_rows > 0),
  -- Rows that changed something, rows that matched what was stored already,
  -- and rows refused. Together, every row.
  changed_rows   integer      NOT NULL CHECK (changed_rows >= 0),
  unchanged_rows integer      NOT NULL CHECK (unchanged_rows >= 0),
  failed_rows    integer      NOT NULL CHECK (failed_rows >= 0),
  -- Why rows failed: [{ reason, count, rows }], with fixed sentences and row
  -- numbers only, never a value from the file (src/imports.ts).
  failures       jsonb        NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(failures) = 'array'),
  created_by     text         NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at     timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id),
  UNIQUE (org_id, request_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  CHECK ((kind = 'price_list') = (supplier_id IS NOT NULL)),
  CHECK (changed_rows + unchanged_rows + failed_rows = total_rows)
);

-- A stock count's movements name the import that wrote them. The column has
-- been in the design since the start (NOTES.md section 2), and is added now
-- that imports exist. A foreign key, like every other, includes org_id.
ALTER TABLE stock_movements ADD COLUMN import_id bigint;
ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_import FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id);
-- Only a count comes from an import.
ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_import_is_count CHECK (import_id IS NULL OR reason = 'count');

-- --- What the connector may do ----------------------------------------------------

GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
-- An import is a record of what happened: written once, never changed.
GRANT SELECT, INSERT ON imports TO stockroom_app;
REVOKE DELETE, TRUNCATE ON company_playbook, imports FROM PUBLIC, stockroom_app;
REVOKE UPDATE ON imports FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_playbook, imports FROM CURRENT_USER;

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE  ROW LEVEL SECURITY;
ALTER TABLE imports          ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports          FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_playbook FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON imports FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
