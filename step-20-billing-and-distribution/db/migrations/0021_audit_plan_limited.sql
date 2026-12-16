-- 0021_audit_plan_limited.sql
--
-- A NEW AUDIT OUTCOME: plan_limited (step 20)
--
-- From step 20 every tool call is checked against the company's plan and its
-- monthly usage (src/plan-check.ts) before it runs. A call refused there is
-- audited as 'plan_limited', separate from 'rate_limited' (one person's
-- calls per minute) and 'refused' (the tool's own answer), so an admin can
-- see how often the plan, not the person, stopped work.
--
-- Runs on every tenant database (npm run db:migrate:all), because audit_log
-- lives in each company's own database. 0018 declared the CHECK inline, so
-- Postgres named it audit_log_outcome_check.

ALTER TABLE audit_log DROP CONSTRAINT audit_log_outcome_check;

ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_outcome_check
  CHECK (outcome IN ('ok', 'refused', 'input_required', 'rate_limited', 'plan_limited', 'failed'));
