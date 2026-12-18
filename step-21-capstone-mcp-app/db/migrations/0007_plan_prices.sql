-- 0007_plan_prices.sql
--
-- THE REAL PLAN PRICES (prompt 8, NOTES.md section 10)
--
-- 0004_billing.sql seeded the three plans with placeholder prices carried
-- over from step 20 ($19, $59, $149). Prompt 8 set the prices from the
-- running costs and the value to a small stockroom: Starter $29, Team $79,
-- Business $199 a month, per company. The limits don't change.
--
-- src/plans.ts holds the same values, and test/billing.test.ts checks that
-- Neon and the code agree. Stripe gets the new amounts from
-- `npm run stripe:setup`, which creates a new Price under the same lookup key
-- and archives the old one, so Checkout finds the new price by its key.
-- A company already subscribed keeps paying the old Price until it changes
-- plan in Stripe's portal (Stripe never moves a subscription by itself).

UPDATE plans SET price_cents =  2900 WHERE plan_id = 'starter';
UPDATE plans SET price_cents =  7900 WHERE plan_id = 'team';
UPDATE plans SET price_cents = 19900 WHERE plan_id = 'business';

-- Fail the migration, rather than leave Neon half-updated, if a plan is missing.
DO $$
BEGIN
  IF (SELECT count(*) FROM plans WHERE price_cents IN (2900, 7900, 19900)) <> 3 THEN
    RAISE EXCEPTION 'expected the three plans starter, team and business';
  END IF;
END
$$;
