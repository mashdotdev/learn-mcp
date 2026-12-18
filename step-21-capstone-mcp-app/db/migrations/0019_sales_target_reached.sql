-- 0019_sales_target_reached.sql
--
-- RENAME sales.threshold_reached TO sales.target_reached (step 17)
--
-- The step 17 tool-choice evals showed the old name misled the model: the
-- event fires on the playbook's monthly_revenue_target, but "threshold" is
-- the word company_settings uses for a single large order (sales_threshold).
-- The new name says what it is. Its payload's field `threshold` becomes
-- `target` for the same reason.
--
-- Rows already in the outbox (kept for 7 days) are renamed too, so a poll
-- after this migration never returns an event under a name events/list no
-- longer lists. Their dedupe keys move from 'threshold:YYYY-MM' to
-- 'target:YYYY-MM' (what src/outbox.ts now writes), so a month that already
-- fired can't fire a second time under the new key.
--
-- Run as the owner, who bypasses row-level security: this changes every
-- company's rows, which is a migration's job, never the connector's.

ALTER TABLE event_outbox DROP CONSTRAINT event_outbox_name_check;

UPDATE event_outbox
   SET name = 'sales.target_reached',
       data = (data - 'threshold') || jsonb_build_object('target', data -> 'threshold'),
       dedupe_key = 'target:' || substr(dedupe_key, length('threshold:') + 1)
 WHERE name = 'sales.threshold_reached';

ALTER TABLE event_outbox
  ADD CONSTRAINT event_outbox_name_check CHECK (name IN ('order.created', 'sales.target_reached'));
