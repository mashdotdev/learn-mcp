-- 0013_sales_reports.sql
--
-- SALES REPORTS (step 13)
--
-- One row per report, written by the generate_sales_report Workflow
-- (src/report-workflow.ts). Cloudflare forgets a finished run after 3 days on
-- the free plan, so this table, not the Workflow, is the lasting record.

CREATE TABLE reports (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- Also the Workflow run's ID.
  report_id    uuid        NOT NULL,
  -- The Better Auth user ID of whoever started it (an ID only).
  started_by   text        NOT NULL CHECK (started_by <> ''),
  -- 12 whole months: the first day of the first, the last day of the last.
  period_start date        NOT NULL CHECK (extract(day FROM period_start) = 1),
  period_end   date        NOT NULL,
  -- queued             recorded, but the Workflow hasn't begun
  -- running            being built
  -- awaiting_approval  saved, waiting for an admin
  -- published          approved, so the whole company may read it
  -- refused            someone involved lost the right to it, so it was stopped
  -- expired            nobody approved it in time
  -- failed             it couldn't be built
  status       text        NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- Why it was refused, expired or failed.
  reason       text,
  -- Progress. total_pages is null until the Workflow has counted the orders.
  total_pages  integer     CHECK (total_pages >= 0),
  pages_read   integer     NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  -- The finished report (ReportContent in src/report-workflow.ts).
  content      jsonb,
  approved_by  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  saved_at     timestamptz,
  published_at timestamptz,
  PRIMARY KEY (org_id, report_id),
  CHECK (period_end = (period_start + interval '1 year' - interval '1 day')::date),
  CHECK (pages_read <= coalesce(total_pages, 0)),
  CHECK ((status IN ('refused', 'expired', 'failed')) = (reason IS NOT NULL)),
  CHECK ((content IS NULL) = (saved_at IS NULL)),
  CHECK (status NOT IN ('awaiting_approval', 'published') OR content IS NOT NULL),
  CHECK ((status = 'published') = (published_at IS NOT NULL)),
  CHECK (status <> 'published' OR approved_by IS NOT NULL)
);

-- One unfinished report per person and period, so asking twice starts one.
CREATE UNIQUE INDEX reports_unfinished_idx ON reports (org_id, started_by, period_start)
  WHERE status IN ('queued', 'running', 'awaiting_approval');

-- "This person's latest report."
CREATE INDEX reports_started_by_idx ON reports (org_id, started_by, created_at);

-- No DELETE: a report's record is kept.
GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON reports FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
