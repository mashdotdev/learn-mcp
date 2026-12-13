-- 0014_report_updated_at.sql
--
-- WHEN A REPORT LAST CHANGED (step 14)
--
-- A report is now also an MCP task (src/report-tasks.ts), and every task
-- reply must say when the task last changed (lastUpdatedAt). The Workflow
-- updates the row as it goes (running, each page read, saved, published...),
-- so a trigger stamps the time on every update. The Workflow's code doesn't
-- change, and no update can forget to set it.

ALTER TABLE reports ADD COLUMN updated_at timestamptz;

-- Rows from before this migration: the latest time we know of.
UPDATE reports SET updated_at = greatest(created_at, saved_at, published_at);

ALTER TABLE reports ALTER COLUMN updated_at SET DEFAULT now();
ALTER TABLE reports ALTER COLUMN updated_at SET NOT NULL;

-- Runs as whoever updates the row (stockroom_app) and touches only that row,
-- so it needs no privileges of its own and row-level security still applies.
CREATE FUNCTION reports_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER reports_touch_updated_at
  BEFORE UPDATE ON reports
  FOR EACH ROW EXECUTE FUNCTION reports_touch_updated_at();
