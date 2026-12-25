Live /mcp URL: https://learn-mcp-step-20-staging.mashhoodhussaincr.workers.dev/mcp

# Step 20 notes

## Deployment (staging, 2026-12-16)

- Worker `learn-mcp-step-20-staging`, deployed with `npm run deploy:staging`.
- Neon: project learn-mcp-3, branch `step-20-staging` (shared); project learn-mcp-ent-retailer-3, branch `step-20-staging` (enterprise). All 21 migrations applied.
- Secrets (`wrangler secret put --env staging`): BETTER_AUTH_SECRET, REQUEST_STATE_KEY, STRIPE_SECRET_KEY (test key), STRIPE_WEBHOOK_SECRET, HYPERDRIVE_URL and HYPERDRIVE_ENT_RETAILER_URL (set by `npm run db:connector -- --staging`).
- Hyperdrive (2026-12-21): the shared database now goes through Hyperdrive config `learn-mcp-step-20-staging` (Neon's direct endpoint, query caching off, signed in as `stockroom_app`), bound as `HYPERDRIVE` in the staging environment. `src/db.ts` uses the binding before any secret. The enterprise database stays on its secret, because the second Cloudflare account's free plan allows 10 Hyperdrive configs and steps 14 to 20 share it. `npm run db:connector -- --staging` now updates the config along with the secret.
- Stripe, test mode: a webhook endpoint to `/stripe/webhook` for `checkout.session.completed` and `customer.subscription.created/updated/deleted`. The customer portal allows switching between the three Stockroom prices, which is how an existing subscription changes plan.
- Scripts run with `--remote` now work on staging by default, or production with `--env production`, and read that environment's D1 and owner strings together.

## Test-mode walkthrough

<!-- Record what happened in Claude and ChatGPT: the purchase, the limit, the upgrade, get_my_plan. -->

## Reflection

**What I learned:** The plan check belongs on the server: `safely()` calls `usePlan()` on every tool call, and the model and widgets never decide. The three plans in `src/plans.ts` come from real costs, Workers Paid plus Neon compute, and about two Starter companies cover the fixed costs. Reports and imports get their own limits because they keep Neon awake. Usage is counted per company in a `CompanyUsage` Durable Object named `org:<orgId>`, with the same rule as step 11: no await between the check and the count, so 20 calls racing for the last 10 tool calls let exactly 10 through. Payment stays on Stripe's page. `upgrade_plan` hands over a URL through URL-mode elicitation, prices are found by lookup key, and only the Stripe webhook writes the plan to Neon. I also learned that directory rules differ: OpenAI's guidelines don't allow a listing to show plans or promote upgrades, so `DISTRIBUTION.md` spells out a `chatgpt_listing` profile that hides them while keeping the same limits.

**What was hard, and how I got past it:** Keeping the count right while the plan lives in Neon. The object can't call Neon between the check and the count, or the burst test fails, so it keeps a copy of the plan, and the webhook calls `forgetPlan()` when the plan changes. The copy expires after ten minutes anyway, so a lost message heals itself. Keeping `src/plans.ts` and the Neon `plans` table in step with each other was the other tricky part; a test now checks that the two lists match.

**What I will learn next on my own:** I'll build the `chatgpt_listing` profile and test that every tool on that path stays inside OpenAI's rules, then finish the listing pack: publish the privacy policy and terms, take screenshots, create the reviewer accounts, and decide how long to keep audit rows. After that, I want to try the whole flow once with live-mode Stripe.
