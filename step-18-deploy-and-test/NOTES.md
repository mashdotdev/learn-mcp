Live MCP server: https://learn-mcp-step-18-production.mashhoodhussaincr.workers.dev/mcp

# Step 18 notes: deploy and test

The code, the staging and production environments in `wrangler.jsonc`, [TEST-PLAN.md](TEST-PLAN.md) and [RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md) were written on 2026-12-13. Production was first deployed on 2026-12-19.

## Deploy (production, 2026-12-19)

- **Neon.** The step-18 branches planned in `learn-mcp-2` and `learn-mcp-ent-retailer-2` couldn't be made, because both projects were at the free plan's 10 branches. So production uses a new `step-18` branch from `main` in `learn-mcp-3` (shared) and in `learn-mcp-ent-retailer-3` (enterprise). All 19 migrations were applied to both with `npm run db:migrate:all:prod`.
- **Cloudflare** (second account). Worker `learn-mcp-step-18-production` with D1 `learn-mcp-step-18-auth-production` (auth migrations applied), KV `learn-mcp-step-18-cache-production`, the four production queues, and the Workflow.
- **Secrets** (`--env production`). New random `BETTER_AUTH_SECRET` and `REQUEST_STATE_KEY`. `HYPERDRIVE_URL` and `HYPERDRIVE_ENT_RETAILER_URL` were set by `npm run db:connector -- --prod --env production` (add `--tenant HYPERDRIVE_ENT_RETAILER` for the second). The script checked that each one signs in as `stockroom_app` without BYPASSRLS.
- **Hyperdrive (2026-12-21).** The shared database now goes through Hyperdrive config `learn-mcp-step-18-production` (Neon's direct endpoint, query caching off, signed in as `stockroom_app`), bound as `HYPERDRIVE` in the production environment. `src/db.ts` uses the binding before any secret. The enterprise database stays on its secret, because the second Cloudflare account's free plan allows 10 Hyperdrive configs and steps 14 to 20 share it. `npm run db:connector -- --prod --env production` now updates the config along with the secret.
- **Checked from outside.** `/mcp` without a token answers 401 with `WWW-Authenticate` naming the resource metadata and the scopes. The protected-resource and authorization-server metadata answer 200, and `/sign-in` loads.
- **Script fixes found while deploying.** `db:connector` put the database secrets on the top-level Worker, so it now takes `--env`. `db:seed`, `embed`, `tenant:set-tier` and `auth:verify-email` read `learn-mcp-step-18-auth`, a D1 database that no longer exists. They now read the deployed environment's D1 when given `--env production` (`d1Target()` in `scripts/tenant-databases.ts`).
- **Known limit: no outbox sweeper cron.** The account has reached the Workers Free limit of 5 cron triggers (error 10072), so the `*/5` sweeper isn't scheduled in production. Events are still published through the events queue when they happen. What's missing is the safety net: re-publishing an event whose queue message was lost, and deleting events older than 7 days.
- **Staging** (`learn-mcp-step-18-staging`) is not deployed.

## Cross-tenant suite against staging

_(the run before the production release: date and pass count)_

## Cross-client test plan (production)

Seeded on 2026-12-19: each test company (one per client account) has the sample sales data (16 products, 12 customers, 167 orders from December 2025 to November 2026) and Harbor's three sales policies.

First pass, 2026-12-19 ([claude.png](claude.png), [chatgpt.png](chatgpt.png)):

| Section of TEST-PLAN.md | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| 1. Connection and authentication | ✅ OAuth sign-in, connector works | | ✅ OAuth sign-in, connector works |
| 2. Tools list | ✅ 27 listed (it said "26" but named 27) | | ✅ 27 listed |
| Company and members | ✅ `list_company_members` | | ✅ `get_company_settings` (no settings set yet, so null) |
| Recent events | ✅ none in the last 7 days | | |
| Widgets | ✅ order form: order SO-10168 recorded | | ✅ sales chart: Dec 2025 to Nov 2026, 167 orders, 25,172.40 |
| Drafts | ✅ `add_to_draft` | | ✅ `add_to_draft` |
| Settings | Asked which setting I meant (there is no "alert threshold") and that a currency be set first | | Same question: offered the monthly revenue target |
| Confirmations | | | |
| Differences between clients | | | |

27 is right: the server registers 28 tools, and `get_report_details` is for the task-status widget only. The plan's "monthly sales alert threshold" prompt matched no setting. The real ones are the large-sale threshold (`update_company_settings`, which needs a currency the first time) and the monthly revenue target (the playbook). Both clients asked instead of guessing.

## Project defence

- Video: _(link)_

## Reflection

**What I learned:** A deploy tests the setup around the server as much as the server. Nothing in the local run would have caught the Neon branch limit, `db:connector` putting secrets on the top-level Worker instead of the `production` environment, or four scripts reading a D1 database that no longer existed. Production also runs without one of its planned safety nets: the account is at the free plan's 5 cron triggers, so the `*/5` outbox sweeper is not scheduled and a lost event message is never re-published. From the clients, the server's own count is the authority. Claude said "26 tools" and named 27, and 27 is right, because `get_report_details` is registered for the task-status widget and kept out of the normal list. Both clients asked which setting I meant instead of guessing at "alert threshold", which is what the schemas are for.

**What was hard, and how I got past it:** Getting production to match staging took the longest, because each failure hid the next one. Error 10072 on the cron took me a while to read as a plan limit rather than a config mistake, so I deployed without the sweeper and wrote it down as a known limit. The scripts were the other half: once `db:connector` took `--env`, the seed, embed, `tenant:set-tier` and `auth:verify-email` scripts still pointed at `learn-mcp-step-18-auth`, so I moved them onto `d1Target()` in `scripts/tenant-databases.ts` and checked each one against the deployed environment. The test plan needed the same honesty. "Monthly sales alert threshold" matched no setting, so I recorded in NOTES.md that the real settings are the large-sale threshold and the monthly revenue target.

**What I will learn next on my own:** I want to finish the rows this pass left open: the Claude Desktop column, confirmations, the differences between clients, and the cross-tenant suite against a deployed staging. After that I want the outbox sweep to run somewhere it fits, either folded into an existing cron or moved to a Workflow, so production gets the safety net back without buying a plan.
