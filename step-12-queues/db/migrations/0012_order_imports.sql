-- 0012_order_imports.sql
--
-- BULK ORDER IMPORTS (step 12)
--
-- bulk_import_orders records an import here, then sends its rows to a queue.
-- The queue's consumer saves the orders later and records what happened to
-- each row.
--   imports      one row per import: who started it, how big it is, its state
--   import_rows  one row per CSV row that has been dealt with
--
-- A queue may deliver a message twice, so a repeat must change nothing.
-- import_rows is how: its key is the import and the row number, and a row is
-- written in the same transaction as the order it became. If it is already
-- there, the row is done. Progress is counted from this table, never kept in a
-- counter, which a repeated message would add to twice.

CREATE TABLE imports (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  import_id   uuid        NOT NULL,
  -- The Better Auth user ID of whoever started it (an ID only).
  started_by  text        NOT NULL CHECK (started_by <> ''),
  -- SHA-256 of the file's rows. One import per file per company, so sending
  -- the same file again can't record its orders twice.
  file_hash   text        NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  total_rows  integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  -- running   its rows are in the queue, or being saved
  -- finished  every row is in import_rows
  -- refused   whoever started it lost the right to import, so it was stopped
  -- failed    its rows couldn't be put in the queue
  status      text        NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'finished', 'refused', 'failed')),
  -- Why it was refused or failed.
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- When its rows were last sent to the queue.
  queued_at   timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (org_id, import_id),
  UNIQUE (org_id, file_hash),
  CHECK ((status IN ('refused', 'failed')) = (reason IS NOT NULL)),
  CHECK ((status = 'finished') = (finished_at IS NOT NULL))
);

-- "This person's latest import."
CREATE INDEX imports_started_by_idx ON imports (org_id, started_by, created_at);

CREATE TABLE import_rows (
  org_id    text    NOT NULL CHECK (org_id <> ''),
  import_id uuid    NOT NULL,
  -- 1 is the first row after the CSV's header.
  row_no    integer NOT NULL CHECK (row_no > 0),
  status    text    NOT NULL CHECK (status IN ('imported', 'failed')),
  -- The order it became, or why it didn't become one.
  order_no  text,
  reason    text,
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE,
  CHECK ((status = 'imported') = (order_no IS NOT NULL)),
  CHECK ((status = 'failed') = (reason IS NOT NULL))
);

-- No DELETE: an import's record is kept. A row's outcome is never changed.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE imports     ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports     FORCE  ROW LEVEL SECURITY;
ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON imports FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON import_rows FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
