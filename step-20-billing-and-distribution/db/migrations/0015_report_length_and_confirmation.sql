-- 0015_report_length_and_confirmation.sql
--
-- LONGER REPORTS, CONFIRMED FIRST; AND CANCELLING (step 14)
--
-- A report may now cover 1 to 24 whole months (generate_sales_report's
-- `months`), not only 12. One over 12 months is counted first, then waits for
-- the person who started it to confirm its size: the MCP task's
-- input_required, answered with tasks/update (src/report-tasks.ts). And a
-- report can be cancelled (tasks/cancel), which also stops its Workflow run.
--
-- New statuses:
--   awaiting_confirmation  counted, waiting for the starter to confirm its size
--   cancelled              stopped before it was built: cancelled by the starter,
--                          declined, not confirmed in time, or the starter left
-- Every report from before this migration covers 12 months.

ALTER TABLE reports ADD COLUMN months smallint NOT NULL DEFAULT 12 CHECK (months BETWEEN 1 AND 24);
-- How many orders the period holds, counted before the size is confirmed, so
-- the question can state it.
ALTER TABLE reports ADD COLUMN orders_found integer CHECK (orders_found >= 0);

-- The period follows `months` instead of being one year.
ALTER TABLE reports DROP CONSTRAINT reports_check;
ALTER TABLE reports ADD CONSTRAINT reports_period_matches_months
  CHECK (period_end = (period_start + make_interval(months => months) - interval '1 day')::date);

ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check CHECK (status IN (
  'queued', 'running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));

-- A cancelled report says why, like a refused, expired or failed one.
ALTER TABLE reports DROP CONSTRAINT reports_check2;
ALTER TABLE reports ADD CONSTRAINT reports_reason_when_stopped
  CHECK ((status IN ('refused', 'expired', 'failed', 'cancelled')) = (reason IS NOT NULL));

-- Waiting for confirmation is unfinished, so it still blocks a second report
-- for the same period.
DROP INDEX reports_unfinished_idx;
CREATE UNIQUE INDEX reports_unfinished_idx ON reports (org_id, started_by, period_start)
  WHERE status IN ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval');
