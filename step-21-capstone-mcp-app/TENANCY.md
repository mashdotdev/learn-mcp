# Tenancy decision record: Stockroom sales server (step 7)

> Carried over from step 7 unchanged in its decisions. In step 20 the resources are this step's own: Neon branches `step-20`, `step-20-staging` and `step-20-dev` in both projects, each created from step 19's branch of the same environment. The shared one is in the Neon project `learn-mcp-2` (since step 13, because `learn-mcp` is at the free plan's 10 branches). The enterprise one is in the project `learn-mcp-ent-retailer-2` (since step 15, because `learn-mcp-ent-retailer` is at 10 branches too); its first branch, `step-15`, started from `main` with every migration applied, so it holds the same schema and the demo company's data (migration 0004); an enterprise company's own data is copied in again with `db:seed` and `embed` after it signs up, because each step has its own D1 and so its own company IDs. D1 `learn-mcp-step-20-auth`, KV `learn-mcp-step-20-cache` (plus `-staging` and `-production` copies of the D1, KV, queues and Workflow), the queues `learn-mcp-step-20-order-imports`, `learn-mcp-step-20-events` and their `-dlq`s, and the Workflow `learn-mcp-step-20-generate-sales-report`. From step 14 the Worker and its Cloudflare resources live in a second Cloudflare account, because the first account's free plan has used all 10 D1 databases (steps 4 to 13). The test run recorded below is step 7's.
>
> **Step 14, MCP tasks:** a task's ID is its report's ID (and its Workflow run's). It is bound to the company and the person who started it: every `tasks/get`, `tasks/update` and `tasks/cancel` looks the ID up under row-level security with `started_by` = the caller, so another company's task, a colleague's task and a made-up ID all get the same "Task not found", and the Workflow is never asked about them (`src/report-tasks.ts`, tested in `test/tenancy/cross-tenant.test.ts`). The answer to a report's size question carries the company and user from the verified token, and the Workflow checks both, and that the user is still a member, right before it goes on; a report whose starter was removed while it waited is cancelled with that reason.

> **Step 15, Events:** every event is a row of `event_outbox` with `org_id`, under the same forced row-level security, written in the transaction of the order that caused it, and carrying the tenant envelope (`org_id`, `user_id`, `request_id`). Every queue message about it carries the envelope too, and the consumer re-resolves the company before touching data. Each company's place in its event stream (`pub_seq`) is its own, and a poll cursor is bound to the company, the user and the event type, so another company's cursor just starts from now. Webhook subscriptions live in one `CompanyEvents` Durable Object per company, named `org:<orgId>` from the verified token. A subscription's ID is derived from its owner, so nobody can address another's. Before every delivery, the consumer checks the subscription belongs to the event's company and that its owner is still a member; a removed owner's subscription ends with a signed `terminated` message. The outbox sweeper runs as `service:outbox-sweeper`, company by company under each company's row-level security. Details and the per-user versus per-company trade-off are in NOTES.md.
>
> **Since step 11, no new Hyperdrive configs:** the Workers Free plan allows 10 and the live steps 6 to 11 use them all. Step 11 moved the enterprise database to a Worker secret, and step 12 moved the shared one too. The router reaches them through `HYPERDRIVE_URL` and `HYPERDRIVE_ENT_RETAILER_URL`: the same `stockroom_app` role (no `BYPASSRLS`), on Neon's transaction-mode pooler. Row-level security and the per-transaction company setting are unchanged. The costs are that this Worker holds two connection strings, which Hyperdrive would otherwise keep out of it (the bootcamp's rule), and that each call opens its own connection to Neon's pooler.

## Decision

- **Most companies share one database.** Every company starts in shared tables, where every row carries `org_id` and row-level security (RLS) is forced on every business table. This is the "pool" model.
- **Enterprise companies get their own Neon project.** A company moves to the enterprise tier only for a reason we can write down: a contract, where its data must live, its own backup schedule, or a size that would slow the others. That company gets its own Neon project with its own compute, region, point-in-time restore and Hyperdrive config.
- **We don't use a schema per company.**

Stockroom's customers today fit this split. The many small distributors share the database. The one large retailer insists on its own database and its own sign-in, so it is the first enterprise company.

Sources: the [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy) and book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/) and [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/).

## The three models compared

| | Shared schema + RLS ("pool") | Schema per company ("bridge") | Database or Neon project per company ("silo") |
| --- | --- | --- | --- |
| **Isolation** | Postgres enforces it. Every query runs in a transaction that sets `app.tenant_id`, and the forced policies only show that company's rows. A forgotten filter returns nothing, so the mistake is visible (it "fails closed"). The weak spot is the code that picks the company (19.10). | Depends on `search_path` being right on every connection. A wrong setting quietly reads another company's tables (it "fails open"). Neon says this model "introduces additional risks". | The strongest. Each company has separate storage and, with a project, separate compute, which Neon calls "the equivalent of instance-level isolation". A connection to the wrong database is still a risk, so the router that chooses it is the boundary. |
| **Cost per extra company** | A few rows. | A set of tables, and the catalog grows with every company. Neon says it "doesn't reduce operational complexity or costs". | A database, and with a project its own compute. Neon's scale-to-zero means an idle project costs little: "You only pay for active projects". Each plan limits how many projects you can have (Neon: Launch includes 100, Scale 1,000). |
| **Migrations** | One migration, run once. | The same migration runs once per schema. | The same migration runs once per database, so we need one script that migrates every tenant database and reports any that fail (prompt 4). |
| **Noisy neighbours** | One company's heavy queries slow the others. We limit that with a `statement_timeout` per transaction today, and per-company rate limits later. | Shared compute, plus catalog strain at thousands of schemas. | Each project has its own compute, so "a spike in usage for one tenant doesn't affect others". |
| **Backups, restore and export** | Point-in-time restore covers the whole database, so restoring one company means restoring everyone. A single company is exported or deleted by `org_id`, through the same policies (19.11). | You can copy or drop one schema, but restore is still for the whole database. Neon says the model "limits" its instant point-in-time recovery. | Each company has its own point-in-time restore, and can be copied or dropped as one project. |
| **Compliance and data residency** | Every company's data lives in one region. A contract that needs another country can't be met. | Same as shared tables. | "Each Neon project can be deployed in a specific region", so a residency contract can be met per company. |

We also ruled out **a separate deployment per company** (book 18.9, model 3). It isolates well, but every update ships once per customer and costs grow with each one. One deployment, routing to the right database, serves the enterprise tier just as well.

## How Stockroom applies the decision

- **Where a company's tier is recorded.** A `tenants` table in D1 (`org_id`, `tier` = `shared` or `enterprise`, `db_binding`) sits beside Better Auth's `member` table. The `/mcp` gate needs the tier before it can choose a database, so it reads membership, role and tier in one D1 query. That keeps the table out of Neon, where it would need a policy exception and an extra round trip on every call. It is sign-in and routing data, not business data.
- **Companies with no row are refused.** Existing companies get a `shared` row when the table is created, and creating a company inserts its row. A company without a row is refused with a clear error, never sent to the shared database by default.
- **The enterprise database.** It is a separate Neon project with the same numbered migrations, its own `stockroom_app` connector role (without `BYPASSRLS`) and its own Hyperdrive config with caching off. RLS stays on there too, as a second guard.
- **What was built (prompt 4).**
  - The first enterprise database is Neon project `learn-mcp-ent-retailer`, with branches `step-07` and `step-07-dev`. It is reached through the Hyperdrive config `learn-mcp-step-07-ent-retailer`, binding `HYPERDRIVE_ENT_RETAILER`.
  - The D1 `tenants` table (`migrations/0003_tenants.sql`) only accepts `shared` with `HYPERDRIVE`, or `enterprise` with `HYPERDRIVE_ENT_<NAME>`.
  - `npm run db:migrate:all` (or `db:migrate:all:prod`) applies the same numbered migrations to every database listed in `scripts/tenant-databases.ts`.
  - A test fails if any tool file mentions the tier or the binding.
- **Tools don't know their tier.** Tools call one data function. Only the tenant router knows which Hyperdrive binding serves which company.
- **Moving a company up a tier** takes four steps, each in one transaction:
  1. Export its rows by `org_id`.
  2. Load them into the new project.
  3. Set its tier to `enterprise`.
  4. Delete its rows from the shared database, and prove as the owner that zero rows remain (19.11).

  This is written down as a procedure for now. We will build it only when a company needs it.
- **Accepted limit: timing.** Response times could hint at another company's data volume. We accept that at Stockroom's size, as book lesson 19.10 does. It is not tested.

## Company settings, members and switching (prompt 5)

- **Switching companies.** No tool changes the company a token speaks for. `list_my_companies` lists the user's companies and marks this connection's. To work in another one, the user disconnects the connector and connects again, choosing that company.
- **Settings.** Each company's currency, fiscal-year start month and large-sale threshold are stored in the `company_settings` table in Neon (migration 0007).
  - The table has forced row-level security and is migrated into every tenant database, so an enterprise company's settings live in its own project.
  - There is no shared default. A company that hasn't set its settings gets told so.
  - Only admins can change them. The first change must set all three.
- **Settings cache.** Settings are cached in Workers KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings` for 5 minutes, and that key is deleted after each update commits. KV is eventually consistent, so for up to about a minute after an update, a read in another Cloudflare location may still see the old settings. We accept that for settings; anything that must never be stale doesn't go in KV.
- **Members.**
  - `invite_member` and `remove_member` are admin-only. They write through Better Auth's database adapter, because the plugin's endpoints need a signed-in browser session and the connector holds an OAuth token instead.
  - The company always comes from the tenant context, and each tool checks the caller's admin role itself.
  - Removing someone deletes their membership, plus their refresh tokens, access-token records and consent for that company. The gate then refuses their next call.
  - Admins can't remove themselves, so a company always keeps an admin.
  - "No such member" reads the same whether the address is unknown or belongs to someone in another company.

### Invitations: the limit we accept

**The server sends no email.** So:

- `invite_member` returns a link (`/accept-invitation?id=...`), and the admin sends it to the invitee themselves.
- The invitee opens the link in a browser and signs in, or creates an account, on that page. Accepting goes through Better Auth's own organization endpoint, so all of its checks apply.
- **An invitation is accepted only by a signed-in user whose email matches it and is verified.** The plugin enforces both (`requireEmailVerificationOnInvitation`).

**Why the email must be verified.** Without it, anyone could sign up with someone else's address and take the invitation meant for them. Holding the link isn't proof either, because links get forwarded.

**What this costs.** The server can't verify an address itself, so **a person who runs the server verifies it by hand**, with `npm run auth:verify-email -- <email> [--remote]`. They do that only after checking, outside Stockroom, that the invitee really owns the address (for example, the invitee replied from it). Until that happens, invitees can't join.

**What would remove the limit.** Either sending verification emails, or the company's staff signing in through its own identity provider (SSO, prompt 6). In both cases the provider proves ownership of the address.

## Where the server touches company data, and how each place gets the tenant context

The context will be `TenantContext { orgId, userId, role, tier, requestId }`. It is resolved once per request by the tenant module and comes only from the verified token. No tool takes a company or user ID as input.

| Place | What the step 6 code does | Plan |
| --- | --- | --- |
| `/mcp` gate (`src/index.ts`) | Reads `sub` and the `org_id` claim from the token, re-checks membership in D1 with `getMembership` on every request, and passes `Caller { userId, orgId, role }` through `authInfo.extra`. | Becomes the tenant module: one D1 query for membership, role and tier, then a `TenantContext` with a new `requestId`. This is the only place a company is resolved. |
| Sign-in (`src/auth.ts`, `src/pages.ts`) | The choose-company page and `consentReferenceId` pick the company. `customAccessTokenClaims` re-checks membership whenever a token is issued or refreshed. Sign-up creates a personal company. | Unchanged, except that creating a company also inserts its `tenants` row. |
| `forTenant` (`src/db.ts`) | Uses one `env.HYPERDRIVE` binding and sets the company with `set_config(..., true)`, for one transaction only. | Becomes the tenant router. It chooses the Hyperdrive binding from the context and keeps the same transaction pattern for both tiers. |
| `list_company_members` | Queries D1 `member` rows where `organizationId` is `caller.orgId`, for admins only. | Takes the context and keeps the same admin check. |
| `describe_schema` | Reads the table catalog (the same for every company) and counts the company's rows with `WHERE org_id = $1`. | Goes through the router. The catalog matches on both tiers because they share migrations. |
| `answer_business_question`, `get_sales_summary` | Run in `forTenant`, always with `$1 = orgId`. | Go through the router. No other change. |
| `list_orders` cursor (`src/orders.ts`) | The cursor holds only a position (`{d, id}`). It can't leak, because RLS and `$1` limit every page to the caller's company, but it isn't bound to that company and person, which book 18.12 rule 4 requires. | Add the company and user to the cursor, and refuse a mismatch with "start again from page one". |
| `create_order` | Writes in `forTenant`. The advisory lock key already includes the company. | Goes through the router. The lock key is built with `tenantKey`. |
| `compare_designs` (removed in step 18) | The "flat" sample tables have no `org_id`. They are fixed demo data, the same for every company, not company data. The normalized side is filtered by company. | The flat side is recorded as shared reference data. The normalized side goes through the router. |
| Resources | None registered. | None yet. A future resource reads the context, and its URI never contains a company ID. |
| Prompts | None registered. | None. Step 10's skills replace them. |
| Skills (step 10, `src/skills.ts`) | Didn't exist. | Built per request from the context. The shared `monthly-sales-review` skill is the same for everyone; the `company-playbook` skill is rendered from the caller's own `company_playbook` row (RLS, migration 0010) and has the same URI for every company, so no URI carries a company ID. skills/list, skills/get and skill files are returned with `cacheScope: "private"`. Admin text is quoted as data, and `update_company_playbook` checks `ctx.role`. The cross-tenant suite checks all three methods for both tiers. |
| Workers KV | No binding yet. | Done (prompt 5): the `CACHE` binding holds company settings under `tenantKey(ctx, "settings")`, which gives `org:<orgId>:settings`. |
| Company tools (prompt 5) | Didn't exist. | `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member` and `remove_member` all take the company from the context only. The admin tools check `ctx.role`. |
| Logs | `tool_failed` logs the tool, `orgId`, and the error's name, code and constraint. `neon_connection_error` has no company. Successful calls and gate refusals write no line. | One line per tool call with `orgId`, `userId`, `requestId`, tool, outcome and duration. Never inputs, results, SQL or connection strings (18.12 rule 6, 19.10). |
| Rate limits | Better Auth limits its `/api/auth` endpoints per IP address only. | Per-company limits with a per-person limit inside them, in step 11 (Durable Objects). |
| Background work and Durable Objects | None yet. | Prompt 3 adds `TenantEnvelope { orgId, userId, requestId }` and `tenantObjectName(ctx)`. Every handler re-checks the envelope before touching data. |

## Billing records (step 20)

A company's plan (`company_plans`), the Checkout sessions the server created for it (`checkout_sessions`) and the Stripe events already processed (`stripe_events`) are Stockroom's records about its customer, not the customer's business data. So they live in the **shared** database for every company, enterprise ones included, reached through `forSharedRecords` in `src/db.ts` (forTenant aimed at the shared database). They are still business tables: `org_id` in every key, row-level security forced, one company policy for the connector, and every query names the company.

- **Where the company comes from.** For a Checkout, from the verified token: `upgrade_plan` checks the caller is an admin and records the session against `ctx.orgId`. For a webhook, from that record only: the company of a session is the one that created it, and the company of a subscription is the one whose Checkout produced it. Stripe metadata and `client_reference_id` are never read.
- **The one query with no company.** The webhook has no signed-in user, so forced row-level security shows it nothing. `forLookup` (`src/db.ts`) switches to the `stockroom_billing` service role for one read-only transaction and sets the one session or subscription ID to find. That role's policies show at most that ID's row, and only its `org_id` and ID columns (migration 0020). The webhook then sets the company it found and changes the plan as the connector.
- **Proof.** `test/billing.test.ts` shows that a session created by company A applies to A even when its metadata names company B, and that the lookup role sees one row and can read nothing else. `test/role-check.test.ts` checks the role's policies and grants.

## Plans and monthly usage (step 20)

Every tool call checks the company's plan and counts the call in its monthly usage, in `safely()` (`src/index.ts`, `src/plan-check.ts`), after the token, scope and rate-limit checks and before the tool runs.

- **One counter per company.** Usage lives in the `CompanyUsage` Durable Object (`src/company-usage.ts`), named `org:<orgId>` with `tenantObjectName` from the verified company only, never from tool input. One company at its limit can never spend, block or read another's allowance.
- **The plan comes from Neon.** The object keeps a copy of the company's plan from `company_plans`, re-read after 10 minutes (1 minute with no plan). The Stripe webhook drops the copy when it changes the plan, so the next call sees the change. Nothing the model, a widget or the user says changes it.
- **Always open.** `get_my_plan`, `upgrade_plan` and `list_my_companies` skip the check, so a company with a lapsed plan can still see where it stands, pay, and switch company.
- **Proof.** `test/plan-check.test.ts` covers the refusals, the limits, the webhook handover and the confirmations. The cross-tenant suite shows company A at its limit leaves company B working, and that `get_my_plan` shows each company only its own counts.

## Cross-tenant test results

**Run on 2026-12-03, against the `step-07-dev` branches of both Neon projects. `npm test`: 13 files and 149 tests passed, none skipped. `npm run typecheck` passed.**

The suite is [`test/tenancy/cross-tenant.test.ts`](test/tenancy/cross-tenant.test.ts). It sets up two companies:

- **A, "Alpha"**, on the shared tier, with its rows in the shared database.
- **B, "Bravo"**, on the dedicated tier, with its rows in its own project, `learn-mcp-ent-retailer`.

Each company gets the demo data plus marker rows (a category, customer, email, city, product, order number and settings currency) that exist only in that company. A reply leaks if it contains any of the other company's markers, its company ID, its company name or its admin's email.

**Every attempt failed, as it should.**

| # | Attempt | How it was tried | Result |
| --- | --- | --- | --- |
| 1 | Every tool, in both directions (A→B and B→A) | All 12 tools, about 35 calls per direction: every question, summary group and comparison, `list_orders` filtered by the other company's customer, email and product, `create_order` naming their customer and product, the settings tools, and `invite_member` and `remove_member` naming their admin. Every call also smuggled the other company's ID in as `org_id`, `orgId`, `company`, `user_id` and `tenant`. | **Refused or empty, no leak.** The smuggled arguments were ignored. The other company's row counts, settings and membership were unchanged, and the invitation was created only in the caller's company. A further test fails if the server lists a tool this suite doesn't cover. |
| 2 | Guessed order IDs | A built a cursor for itself that points at B's real order ID, then replayed a cursor made for B. | **Refused or empty.** The forged position only moves through A's own orders. B's cursor is refused ("made for a different connection"). |
| 3 | Resource, note and prompt URIs | `resources/list`, `resources/templates/list` and `prompts/list`, then `resources/read` for guessed URIs built from B's company and user IDs (`stockroom://org/<B>/orders`, `note://<B>/1`, `notes://org:<B>:user:<B>/1`, `ui://...?org_id=<B>`), and `prompts/get` with B's ID. | **Nothing returned.** The server registers no resources or prompts, so every list is empty and every read is an error. |
| 4 | KV keys | B's settings were cached first. A then called `get_company_settings` with B's key passed as `key`, `cache_key` and `org_id`, built a key whose part was `x:org:<B>`, and updated its own settings. | **No leak.** B's cache entry was byte-for-byte unchanged, and A's key differs from B's. A key part containing `:` is refused. No tool input has a name like key, org, company, tenant or user. |
| 5 | A query with its WHERE clause removed | As A, through the router: `SELECT DISTINCT org_id` and `count(*)` on all 6 business tables with no WHERE, in the shared database. Then, against B's own database with A's company set: SELECT, UPDATE and DELETE with no WHERE, and an INSERT that names B. | **Blocked by row-level security.** In the shared database A saw only its own `org_id` and its true row counts. In B's database A saw 0 rows and changed 0, and the INSERT was rejected ("row-level security"). B's counts were unchanged. |
| 6 | Switching to a company the user isn't in | A's user signed in and called `organization/set-active` with B's company. The gate's resolver was asked for A's user in B. `list_my_companies` was called with B's ID as `company`. | **Refused.** `set-active` returned an error and the session's active company never became B. The resolver returned `not_member`. A saw only "Alpha Tenancy Co". |
| 7 | Access after removal | A second admin of B removed B's original admin, Bob. Bob then called five tools with the same, still-valid token. | **Refused on the next call.** Each call got a 403 "no longer a member" and none of B's data. A was unaffected. |

**Does the suite catch a real bug? (book lesson 19.12)** We planted two bugs, one at a time, ran `npx vitest run test/tenancy`, and restored the code afterwards:

| Planted bug | Caught by |
| --- | --- |
| All companies share one settings cache key (`"settings"` instead of `org:<orgId>:settings`) | 3 failures: both tool sweeps (each company saw the other's currency) and the KV test |
| The gate treats a non-member as a member instead of refusing | 2 failures: the switching test and the removal test |

**What this suite doesn't cover,** and where it is covered instead:

- Tables without forced RLS, the connector skipping RLS, and TRUNCATE: the role check and data matrix (`test/role-check.test.ts`, `test/data-matrix.test.ts`).
- A query that leaves out its company parameter: the query check (`test/query-check.test.ts`).
- Tool code that reads the tier: the architecture check in the same file.
- Timing differences: accepted, not tested (see above).
- Sign-in through each company's own identity provider: not built (prompt 6 is optional and deferred).
