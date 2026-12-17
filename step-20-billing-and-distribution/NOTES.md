Live /mcp URL: https://learn-mcp-step-20-staging.mashhoodhussaincr.workers.dev/mcp

# Step 20 notes

## Deployment (staging, 2026-12-16)

- Worker `learn-mcp-step-20-staging`, deployed with `npm run deploy:staging`.
- Neon: project learn-mcp-3, branch `step-20-staging` (shared); project learn-mcp-ent-retailer-3, branch `step-20-staging` (enterprise). All 21 migrations applied.
- Secrets (`wrangler secret put --env staging`): BETTER_AUTH_SECRET, REQUEST_STATE_KEY, STRIPE_SECRET_KEY (test key), STRIPE_WEBHOOK_SECRET, HYPERDRIVE_URL and HYPERDRIVE_ENT_RETAILER_URL (set by `npm run db:connector -- --staging`).
- Stripe, test mode: a webhook endpoint to `/stripe/webhook` for `checkout.session.completed` and `customer.subscription.created/updated/deleted`. The customer portal allows switching between the three Stockroom prices, which is how an existing subscription changes plan.
- Scripts run with `--remote` now work on staging by default, or production with `--env production`, and read that environment's D1 and owner strings together.

## Test-mode walkthrough

<!-- Record what happened in Claude and ChatGPT: the purchase, the limit, the upgrade, get_my_plan. -->

## Reflection

<!-- Three lines in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
