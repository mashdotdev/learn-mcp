-- 0020_billing.sql
--
-- PLANS AND PAYMENT (step 20, book lessons 17.9 and 20.15)
--
-- Stockroom sells three monthly plans per company. Stripe takes the payment
-- on its own Checkout page, outside the chat, and tells the server with a
-- signed webhook. This migration adds what the server needs to keep each
-- company's plan in Neon, the source of truth:
--
--   plans              the three plans and their monthly limits (the same
--                      for everyone, like staging.flat_sales: no org_id)
--   company_plans      each company's plan, as Stripe last reported it
--   checkout_sessions  every Checkout session the server created, and for
--                      which company: the ONLY way a webhook finds a company
--   stripe_events      each Stripe event already processed, so a retried or
--                      replayed event changes nothing the second time
--
-- These tables live in the SHARED database for every company, enterprise
-- ones too: they are Stockroom's records about its customer, not the
-- customer's business data (src/billing.ts always routes them to HYPERDRIVE).
-- They are still business tables in every other way: org_id in every key,
-- row-level security forced, one company policy for the connector.

-- --- The plan catalogue -----------------------------------------------------
-- src/plans.ts holds the same rows; test/billing.test.ts checks they match.
-- Limits are per company, per calendar month (UTC).
CREATE TABLE plans (
  plan_id          text    PRIMARY KEY CHECK (plan_id IN ('starter', 'team', 'enterprise')),
  name             text    NOT NULL,
  price_cents      integer NOT NULL CHECK (price_cents > 0),
  -- The Stripe Price's lookup key (scripts/stripe-setup.ts creates it).
  stripe_lookup_key text   NOT NULL UNIQUE,
  trial_days       integer NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
  tool_calls       integer NOT NULL CHECK (tool_calls > 0),
  ai_searches      integer NOT NULL CHECK (ai_searches > 0),
  report_months    integer NOT NULL CHECK (report_months > 0),
  import_rows      integer NOT NULL CHECK (import_rows > 0),
  dedicated_database boolean NOT NULL DEFAULT false
);

INSERT INTO plans (plan_id, name, price_cents, stripe_lookup_key, trial_days, tool_calls, ai_searches, report_months, import_rows, dedicated_database) VALUES
  ('starter',    'Starter',     1900, 'stockroom_starter_monthly',    14,   3000,   300,   6,   2000, false),
  ('team',       'Team',        5900, 'stockroom_team_monthly',        0,  15000,  1500,  36,  20000, false),
  ('enterprise', 'Enterprise', 29900, 'stockroom_enterprise_monthly',  0, 100000, 10000, 240, 200000, true);

-- Read-only for the connector: the server never changes a price at run time.
GRANT SELECT ON plans TO stockroom_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON plans FROM PUBLIC, stockroom_app;

-- --- Each company's plan ----------------------------------------------------
-- One row per company whose Checkout completed. No row = no plan.
-- status is Stripe's subscription status, stored as Stripe sent it; the
-- plan check (step 20, prompt 4) decides which statuses allow tool calls.
CREATE TABLE company_plans (
  org_id                 text        NOT NULL CHECK (org_id <> ''),
  plan_id                text        NOT NULL REFERENCES plans (plan_id),
  status                 text        NOT NULL CHECK (status IN (
                           'incomplete', 'incomplete_expired', 'trialing',
                           'active', 'past_due', 'unpaid', 'canceled', 'paused')),
  stripe_customer_id     text        CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id text        CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  current_period_end     timestamptz,
  -- The Starter trial is offered once per company.
  trial_used             boolean     NOT NULL DEFAULT false,
  -- The Stripe event (its `created`, Unix seconds) behind the plan as it is
  -- now. An event created before this one is older than what is applied,
  -- so it is ignored: Stripe doesn't promise to deliver events in order.
  last_event_created     bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id),
  -- Every key starts with org_id (0004): a clash can only be inside one company.
  UNIQUE (org_id, stripe_subscription_id)
);
-- For the webhook's lookup by subscription (not unique on its own, on purpose:
-- see the key rule above; src/billing.ts refuses a lookup that finds two).
CREATE INDEX company_plans_subscription_idx ON company_plans (stripe_subscription_id);

-- --- Checkout sessions the server created -----------------------------------
CREATE TABLE checkout_sessions (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  session_id   text        NOT NULL CHECK (session_id ~ '^cs_(test|live)_[A-Za-z0-9]{1,250}$'),
  plan_id      text        NOT NULL REFERENCES plans (plan_id),
  -- Who started it: an admin or owner of the company, from the token.
  created_by   text        NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (org_id, session_id)
);
CREATE INDEX checkout_sessions_session_idx ON checkout_sessions (session_id);

-- --- Stripe events already processed ----------------------------------------
CREATE TABLE stripe_events (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  event_id      text        NOT NULL CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,250}$'),
  type          text        NOT NULL CHECK (length(type) <= 100),
  event_created bigint      NOT NULL,
  -- What the event did (applied, stale, ignored) goes to the logs; this
  -- table only remembers that it was processed. The insert, first thing in
  -- the webhook's transaction, is what spots a repeat: the primary key.
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

GRANT SELECT, INSERT, UPDATE ON company_plans     TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT         ON stripe_events     TO stockroom_app;
REVOKE DELETE, TRUNCATE ON company_plans, checkout_sessions, stripe_events FROM PUBLIC, stockroom_app;
REVOKE UPDATE ON stripe_events FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_plans, checkout_sessions, stripe_events FROM CURRENT_USER;

ALTER TABLE company_plans     ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans     FORCE  ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE  ROW LEVEL SECURITY;
ALTER TABLE stripe_events     ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events     FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_plans FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON checkout_sessions FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON stripe_events FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- --- The webhook's one narrow lookup ----------------------------------------
-- Stripe's webhook arrives with no signed-in user, so there is no company to
-- set, and forced row-level security shows the connector nothing. The webhook
-- must still find which company a Checkout session (or a subscription)
-- belongs to, from OUR record, never from Stripe metadata or anything the
-- client sent.
--
-- It does that as a service identity (src/service-identity.ts, like the
-- outbox sweeper in 0017): the role stockroom_billing, switched to with
-- SET LOCAL ROLE for one read-only transaction (forLookup in src/db.ts).
-- That role can read two columns of two tables, and its policies show it at
-- most the rows whose session or subscription ID equals the one ID set for
-- that transaction (app.lookup_key). It can't list sessions, read a plan,
-- or write anything. Once it has the company, the webhook sets the tenant
-- with forTenant (step 6) and changes the plan as the connector, under the
-- ordinary company policy.
--
-- Not a SECURITY DEFINER function: those run as their owner, who bypasses
-- row-level security, and test/role-check.test.ts allows the connector none.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_billing') THEN
    CREATE ROLE stockroom_billing NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;

-- INHERIT FALSE: the connector gets none of this role's rights or policies
-- unless it switches to it, as with stockroom_sweeper.
GRANT stockroom_billing TO stockroom_app WITH INHERIT FALSE, SET TRUE;

GRANT USAGE ON SCHEMA public TO stockroom_billing;
GRANT SELECT (org_id, session_id) ON checkout_sessions TO stockroom_billing;
GRANT SELECT (org_id, stripe_subscription_id) ON company_plans TO stockroom_billing;

CREATE POLICY billing_lookup ON checkout_sessions FOR SELECT TO stockroom_billing
  USING (session_id = current_setting('app.lookup_key', true));
CREATE POLICY billing_lookup ON company_plans FOR SELECT TO stockroom_billing
  USING (stripe_subscription_id = current_setting('app.lookup_key', true));
