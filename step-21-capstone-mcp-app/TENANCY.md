# Tenancy decision record: Stockroom Inventory (step 21)

Stockroom Inventory starts from step 20's tenant module, router and tests, with the sales data removed. This record says what it keeps, what it drops and why. The product design is in [NOTES.md](NOTES.md).

## Decision

- **A tenant is a company**: a Better Auth organization. The company, the user and their role come only from the verified token and the database, once per request (`resolveTenant` in `src/tenant.ts`). No tool, resource or prompt takes a company or user ID as input.
- **Every company shares one database.** Every business row carries `org_id`, and row-level security is forced on every business table (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`). The company is set for one transaction at a time, by `forTenant` in `src/db.ts` only.
- **No enterprise tier.** No Stockroom Inventory customer needs its own database (NOTES.md, section 7). The D1 `tenants` table still has a `tier` column, because its migration was already applied, but the code accepts only `shared` with `HYPERDRIVE`. Any other row is refused as "not set up", never routed somewhere by default (`checkRoute` in `src/tenant.ts`, tested in `test/tenant.test.ts`). Adding a dedicated tier later means adding a binding to `scripts/tenant-databases.ts` and `connectionStringFor` in `src/db.ts`, and widening `checkRoute`.
- **No schema per company**, for the reasons in book lesson [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/): a wrong `search_path` fails open.

## Where the data lives

| Store | What | How it is kept per company |
| --- | --- | --- |
| D1 `learn-mcp-step-21-auth` (staging) and `learn-mcp-step-21-auth-production` | Users, sessions, OAuth clients and tokens, organizations, members and roles, invitations, the `tenants` row | Better Auth's organization plugin. Membership and role are re-read on every request, so a removal or demotion takes effect on the next call |
| Neon project `stockroom-inventory`, branch `staging` (local dev, tests, the staging Worker) or `production` | `company_settings`, `audit_log`, `company_plans`, `checkout_sessions`, `stripe_events`, and the inventory tables (`suppliers`, `products`, `supplier_products`, `purchase_orders`, `purchase_order_lines`, `stock_movements`, plus the `stock_on_hand` view, which is `security_invoker` so the same policies apply through it) | `org_id` in every key, forced row-level security, the connector role `stockroom_app` with no `BYPASSRLS` |
| Durable Object `CompanyUsage` | The company's monthly usage and a copy of its plan | One object per company, named `org:<orgId>` with `tenantObjectName` from the verified company |

The Worker reaches Neon only through Hyperdrive, as the connector role: config `learn-mcp-step-21` for the staging branch and `learn-mcp-step-21-production` for production, both with query caching off (a cached result doesn't know which company it was for) and both pointing at Neon's direct endpoint. The Worker holds no connection string. Migrations run with the owner's connection string from a git-ignored file (`npm run db:migrate:all`, `db:migrate:all:prod`).

## Roles

| | staff | manager |
| --- | --- | --- |
| See the company, its members, settings and plan | ✓ | ✓ |
| Change settings, invite or remove people, change the plan | | ✓ |

The company's creator is its first manager (`creatorRole: "manager"` in `src/auth.ts`). Each manager-only tool checks `ctx.role` itself and answers staff with "Forbidden (403): only company managers can …, ask a manager", so the model can tell the user what to do. A manager can't remove themselves, so a company always keeps one. The inventory roles in NOTES.md (staff record movements and create purchase orders; managers approve, import and edit) are added with those tools.

## Company settings, members and switching

- **Switching companies.** No tool changes the company a token speaks for. `list_my_companies` lists the user's companies and marks this connection's. To work in another, the user reconnects and chooses it.
- **Settings** (`company_settings`, migration 0002): currency, purchase-order approval threshold (0 means every order needs a manager) and default lead time. They are read from Neon in the request's own transaction, with no KV cache, so a change is seen on the next call.
- **Members.** `invite_member` and `remove_member` write through Better Auth's adapter, with the company from the tenant context. Removing someone also deletes their refresh tokens, access-token records and consent for that company. "No such member" reads the same whether the address is unknown or belongs to someone in another company. Invitations are accepted only by a signed-in user whose verified email matches (the step 7 limit still applies: the server sends no email, so the manager sends the link).

## Confirmations

Changing settings, inviting and removing people are confirmed by the user first (`src/confirm.ts`): an elicitation where the client supports it, or the two-call fallback. Either way the confirmation is sealed with HMAC and bound to the company, the user, the tool, its arguments and an expiry, so a confirmation started in one company, or by a colleague, is refused as `mismatch`.

Approving or rejecting a purchase order, and changing the approval limit, are decided on the approval page instead (`/approve`, `src/approval-page.ts`). The link holds the company and the user, encrypted, so the page never takes a company from the browser, not even the session's active one. Before writing, the page checks that the signed-in user is the link's user and re-reads their membership and role in that company. A's link in B's manager's browser is refused (`test/tenancy/cross-tenant.test.ts`).

## Billing and usage

Plans, Checkout sessions and Stripe events are Stockroom's records about its customer, kept in the same database under the same policies. A Checkout is recorded against the caller's company; a webhook finds the company only from that record (never from Stripe metadata), through the narrow `stockroom_billing` lookup role (migration 0004, `forLookup`). Every tool call checks the plan and counts the call in the company's own `CompanyUsage` object, so one company at its limit can't affect another.

## Background work (from prompt 6)

There is no background work acting for a user. Prompt 6 built the CSV imports and the purchase-order approval and chase without Queues or a Workflow (NOTES.md section 7): an import runs in one tool call, in one transaction, and expiry, overdue and flagging are worked out from dates when an order is read. So every write happens in the request that asks for it, after that request has re-checked the caller's membership and role. If background work is ever added, it carries the tenant envelope (`tenantEnvelope` in `src/tenant.ts`), re-resolves the company with `tenantForJob`, and re-checks the acting user right before each write, as AGENTS.md requires.

## Proof

- [`test/tenancy/cross-tenant.test.ts`](test/tenancy/cross-tenant.test.ts): two companies, A and B, in the shared database, each with marker settings and a company name that exist nowhere else. Every tool in both directions with the other company's ID smuggled into the arguments; a confirmation replayed by the other company; usage and billing per company; the audit trail; queries with no WHERE under RLS; writes aimed at the other company; switching companies; and a removed manager's next call. A further test fails if the server lists a tool this suite doesn't cover.
- [`test/tenancy/same-company.test.ts`](test/tenancy/same-company.test.ts): inside one company, a colleague's confirmation is refused, each person gets what their own role allows (read fresh), and the audit log records each call under its own user.
- `test/role-check.test.ts` checks that every business table forces RLS and that the connector and billing roles have only the grants they need.
- **Accepted limit:** response times could hint at another company's data volume. Not tested, as in book lesson [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/).
