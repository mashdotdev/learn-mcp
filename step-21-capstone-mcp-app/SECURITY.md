# Security: threat model for Stockroom Inventory (step 21)

This is the threat model for Stockroom Inventory, the capstone's MCP server. It
lists what is worth protecting, who might attack it and how, and **one or more
automated tests for each risk** that show the attack fails today. It replaces
the sales server's SECURITY.md from steps 16 to 20. Several controls carry
over from that server, and the risks that went away with the sales features
(webhook subscriptions, per-user rate limits, background work acting for a
person) were dropped.

Written 2026-12-18. Review it whenever a tool, a role or a data store is added.

## 1. Scope and method

- **In scope:** the Worker `learn-mcp-step-21` (staging) and
  `learn-mcp-step-21-production`. That covers `/mcp`, the OAuth endpoints and
  pages, the Stripe webhook, the D1 sign-in database, the `stockroom-inventory`
  Neon project and its two branches, the `CompanyUsage` Durable Object and
  the five widgets.
- **Out of scope:** the security of Claude, ChatGPT, Cloudflare, Neon and Stripe
  themselves, and the user's own device.
- **Method:** list the assets, attackers and entry points, then rank each risk
  by its likelihood and its impact on a small distributor. Each risk names its
  controls, the tests that prove them, and what remains. The tests run in the
  Workers runtime (`npm test`). The ones that need Neon run against the staging
  branch, locally and before each release (RELEASE-CHECKLIST.md).

## 2. The system at a glance

```text
Claude / ChatGPT ──OAuth 2.1 + PKCE──► Better Auth (D1: users, companies, roles, tokens)
      │
      └─ Bearer token ─► /mcp gate: signature, issuer, audience, expiry, scopes,
                          membership + role re-read from D1 on EVERY request
                              │
                              ▼
                     tool wrapper (safely): plan check, log line, trace span, audit row
                              │
                              ▼
               forTenant(): one transaction, SET app.tenant_id, role stockroom_app
                              │
                              ▼
               Neon: every table org_id-keyed, row-level security FORCED
Stripe ──signed webhook──► /stripe/webhook ─► stockroom_billing (its own narrow role)
```

## 3. Assets

| Asset | Why it matters |
|---|---|
| Each company's inventory: products, stock movements, suppliers and their prices, purchase orders | Competitors would pay for supplier prices and order volumes. Wrong stock levels cost sales |
| The power to spend money | An approved purchase order commits the company to pay a supplier |
| Membership and roles | A manager can approve orders, change prices and settings, and invite or remove people |
| The company's plan and usage | Unbounded use costs the operator money, and a forged upgrade gives the plan away free |
| Secrets: `BETTER_AUTH_SECRET`, the JWT signing keys, `REQUEST_STATE_KEY`, the connector password, the Stripe keys, the owner connection strings | Any one of these breaks one of the controls below |
| The audit trail | Answers "who approved PO-0012?" after something goes wrong |

## 4. Attackers

1. **An outsider with no account**, probing the public endpoints.
2. **A user of another company**: signed in, and with a valid token for their
   own company. They are the most likely attacker on a multi-tenant SaaS.
3. **A staff member** reaching for a manager's powers (approving their own
   order, changing prices).
4. **A former member or demoted manager** whose token hasn't expired yet.
5. **Text that reaches the model**: a supplier's notes pasted from an email, a
   CSV price list, an order note, a display name. An injected instruction
   tries to turn the user's own AI into the attacker.
6. **A malicious or confused MCP client** that registers itself and asks for a token.
7. **Someone who forges the Stripe webhook** to get a plan for free.

## 5. Entry points

| Entry point | Authentication |
|---|---|
| `POST /mcp` (tools, resources, skills) | Bearer access token (JWT), audience `<origin>/mcp`, plus scopes `stockroom:read`, `:write` and `:admin` |
| `/api/auth/*` (sign-up, sign-in, OAuth authorize/token/register, CIMD) | Session cookie or OAuth flow. Only 5 of the organization plugin's endpoints are reachable |
| `/sign-in`, `/choose-company`, `/consent`, `/accept-invitation`, `/plans` | Pages. They act only through `/api/auth` |
| `POST /stripe/webhook` | Stripe signature on the raw body |
| Tool arguments and CSV text | Validated by Zod 4 schemas with bounds on every field |

## 6. Risk register

Likelihood (L) and impact (I) are rated H(igh), M(edium) or L(ow), for a
product sold to many small companies. Every test named below is in `test/`.

| # | Risk | L / I | Main controls | Tests that prove them |
|---|---|---|---|---|
| 1 | **Cross-tenant read or write.** Company B guesses A's PO number, SKU or supplier, smuggles A's IDs into arguments, or replays A's cursor | M / H | Company only from the verified token; no tool takes an org or user ID; RLS forced on every table; composite `(org_id, …)` foreign keys; cursors bound to company and user | `tenancy/cross-tenant.test.ts` (every tool both ways, A's SKUs, supplier names and PO numbers, both companies' PO-0001, cursors, confirmations, unfiltered queries see only own rows, forged writes); `tool-contract.test.ts` "never lets a tool take the company or the user as input"; `role-check.test.ts` (RLS forced, USING + WITH CHECK, no BYPASSRLS); `tenant.test.ts` "never uses a company named in tool arguments" |
| 2 | **Prompt injection** through supplier notes, PO and movement notes, CSV cells, product names or display names makes the model approve, cancel, import or remove someone | H / H | Stored text quoted on one line and marked as data (`src/untrusted.ts`, `_meta` field list); approving an order and changing the approval limit happen only on a page the manager opens in their browser (risk 3); every other destructive tool needs a typed confirmation; neither summary repeats stored text; destructive hints so hosts ask too | `untrusted.test.ts` "injected supplier notes, order notes and CSV cells" (both tests), "an injected display name"; `security-risks.test.ts` risk 1; `confirmations.test.ts`; `skills.test.ts` "keeps an injection attempt as quoted data" |
| 3 | **Forged or replayed confirmation**: a "yes" the person never gave, or a confirmation from another user, company, tool or set of arguments | M / H | `requestState` / two-call token sealed by HMAC (`REQUEST_STATE_KEY`), bound to company, user, tool, an argument hash and a 5-minute expiry; the confirm word is the PO number, `IMPORT` or the email. **Approving or rejecting an order, and changing the approval limit, can't be confirmed in the chat at all**: the tool returns an encrypted 15-minute link to `/approve`, and `src/approval-page.ts` checks the page's origin, the signed-in session (the person the link was made for), and their role now, before it writes | `approval-page.test.ts` (all of it: the model can't approve with a token, a form, an access token or a raised limit; no session, a colleague, another site, an expired or altered link, a demoted or removed manager; two clicks at once); `confirmations.test.ts` "refused retries…" (missing, altered, expired, other args, other manager, other company), "what a seal is bound to"; `tenancy/cross-tenant.test.ts` "refuses A's confirmation to cancel its PO-0005 when B sends it for B's own PO-0005" |
| 4 | **Staff use manager powers** (approve their own PO, change prices, import, invite) | M / H | Role re-read from D1 on each request and checked in every manager tool; the `stockroom:admin` scope is needed as well (step-up), and a scope never grants a role | `tool-matrix.test.ts` "refuses staff with a 403-style error" (every manager tool); `scopes.test.ts` "checks the ROLE as well…"; `inventory.test.ts` "approve_purchase_order: managers only…"; `imports.test.ts` "refuses staff…" |
| 5 | **Stale authority**: a removed member or a demoted manager keeps acting with a token that hasn't expired | M / H | Membership and role re-checked on every request, before the tool runs and again inside a confirmed call; no background work acts for a person | `security-risks.test.ts` risk 8; `confirmations.test.ts` "authority at run time…" (demoted or removed between asking and confirming); `tenant.test.ts` "through /mcp"; `tenancy/cross-tenant.test.ts` "a member removed from B loses B's data on the next call" |
| 6 | **Token misuse**: a token for another server (wrong audience), from another issuer, expired, tampered with or unsigned | M / H | `requireMcpAuth` checks signature, issuer, audience `<origin>/mcp`, expiry and `azp`; the raw token is never passed on (no passthrough) | `scopes.test.ts` "the token: issuer, audience and expiry" (5 tests); `auth.test.ts` "/mcp without a valid token"; `security-risks.test.ts` risk 2 |
| 7 | **Over-broad tokens**: a connection gets more power than the user meant | M / M | Three scopes; clients connect with read, write and admin (admin used to be a step-up on the first manager tool, but ChatGPT can't complete a step-up, so manager tools never worked there); the role check, not the scope, stops staff; a token without admin is still refused with a step-up challenge; every tool has exactly one scope | `scopes.test.ts` "scopes per tool"; `security-risks.test.ts` risk 2 |
| 8 | **Inventory corruption**: two sales of the last unit at once, stock below zero, receiving more than ordered or twice, a retried write applied twice | M / M | `SELECT … FOR UPDATE` on the product row; CHECKs; append-only movements; a `request_id` on every everyday write and on imports | `inventory.test.ts` "two sales of the last unit at once, only one goes through", "refuses stock below zero…", "receive_delivery: … never more than ordered, never twice", "a sale, its retry, and a reused request_id"; `imports.test.ts` (replay, reused key) |
| 9 | **Cost and denial of service**: one company (or a runaway agent) makes unbounded calls, or sends huge imports | M / M | Plan limits checked on every call in the company's own Durable Object (atomic); `import_csv` capped at 500 rows and 50 KB and counted against import rows; every string, number and list in every schema is bounded; Better Auth rate limits (sign-in, client registration per IP) | `plan-check.test.ts` (limits, bursts, one company never stops another); `security-risks.test.ts` risk 6, "limits client registration per IP address"; `input-schemas.test.ts` "bound every string, number and list of every tool"; `auth.test.ts` "slows down password guessing" |
| 10 | **Forged payment**: a fake Stripe webhook, a replayed one, or a client that claims it paid, giving a plan for free | L / M | Signature checked on the raw body; 5-minute timestamp tolerance; events processed once; the plan comes from the session recorded server-side, never from metadata; the webhook runs as `stockroom_billing`, which can see one session and change nothing else; test-mode keys only | `billing.test.ts` "the Stripe webhook's front door", "the webhook" (6 tests), "test mode only"; `service-identity.test.ts`; `security-risks.test.ts` "lets a company's plan be changed only by its manager" |
| 11 | **A second way in through Better Auth**: a signed-in browser calls the organization plugin's endpoints directly (create a company, change a role, remove a member), skipping scopes, confirmations and the audit log | M / H | Only the 5 endpoints our pages use are routed; the rest answer 404 before Better Auth sees them; CSRF origin checks; tokens only for a signed-in person | `security-risks.test.ts` "risks 4 and 5"; `auth.test.ts` "doesn't let a cross-site page sign people up (CSRF)", "only issues tokens to a signed-in person" |
| 12 | **Information disclosure**: stack traces, SQL, constraint names, another company's data or a secret in a tool result, log or error | M / M | `safely()` turns any throw into a fixed, recoverable message; logs carry IDs, outcomes and error codes only, never inputs or results | `security-risks.test.ts` risk 9 and risk 10; `secrets.test.ts` "no secret in logs, errors or tool results at run time"; `audit.test.ts` "refuses a value shaped like personal data", "keeps an error's code, never its message" |
| 13 | **Leaked secrets** in code, config, the repo or a log | L / H | Secrets only in Wrangler secrets and git-ignored files; placeholders in `.dev.vars.example`; Stripe live keys refused | `secrets.test.ts` "no secret in the code or the committed config" (4 tests), "BETTER_AUTH_SECRETS, for rotating the auth secret" |
| 14 | **Widgets as an attack surface**: a widget loads a script, sends data out, or renders stored text as HTML | L / M | An empty CSP on every widget (no connect, resource or frame domains); React text only, no raw HTML; buttons go back through the chat (`sendMessage`), so the server's checks still apply | `security-risks.test.ts` risk 11; `untrusted.test.ts` "widgets: show data as text"; `widgets.test.ts` |

**Tenant isolation** (risk 1) is the one that fails a step outright. The
cross-tenant suite seeds company A with Harbor Hardware and company B with
Green Basket Grocers, so both have a PO-0001, an HH-style SKU list and
suppliers. It also checks that a hash of B's inventory rows doesn't change
while A attacks. It fails if a new tool is added without a row in it.

## 7. Notes on the highest risks

**Risk 2, prompt injection.** This is the most likely risk, because a
distributor's supplier notes and price lists come from outside the company. The
design assumes the model *can* be fooled and makes that harmless: everything
that spends money or changes data in bulk asks the person.
`approve_purchase_order`, and `update_company_settings` when it changes the
approval limit, can't act at all: they return a link to the approval page, and
only the manager's click there decides. The rest (`cancel_purchase_order`,
`import_csv`, `update_product`, `update_supplier`,
`set_supplier_price` when it replaces a price, `remove_member`,
the other settings, `update_company_playbook`) ask the person to type a
word. The question is built from server-checked values (the PO number, counts,
amounts, the new values the user typed), never from a stored note or name.
An `import_csv` reply reports bad rows by row number with a fixed reason, so a
cell's text never travels back to the model. What remains: a non-destructive
write that the model is fooled into making, such as recording a sale or
creating a small purchase order. These are reversible, they are logged under
the user who connected, and an order below the threshold still has to be sent
by a person, because Stockroom sends no email.

**Risk 5, stale authority.** Prompt 6 dropped the Workflow and the queue, so
there is no work that runs later on a person's behalf. Every consequential
action happens inside the request that asks for it, after that request has
re-read the caller's membership and role from D1. The only job with no person
behind it, the Stripe webhook, runs as the service identity `stockroom_billing`
with the least scope it needs, and the audit log says so.

**Risk 1, isolation.** Row-level security is the last line, not the only one.
Lookups by PO number, SKU or name happen inside the caller's company, and a
row from another company is reported as "not found", never as "forbidden",
so B can't even learn that A has a PO-0007.

## 8. Accepted risks and what is out of scope

- **No email verification before use.** Sign-up gives each person their own
  company at once. Invitations do need a verified address. The cost of a fake
  account is one empty company, bounded by the starter plan's limits.
- **No per-IP limit on `/mcp` before sign-in.** Unauthenticated requests are
  answered with a 401 and do no work. Cloudflare's own DDoS protection sits in
  front of the Worker.
- **A typed word is weaker than the approval page.** In an app with no
  confirmation form, the reply gives the model both the sealed token and the
  word, so a model that ignores its instructions could confirm by itself. The
  approval page closes this for approvals and the approval limit. It is still
  open for the other confirmed tools: cancelling an order, imports, prices,
  members and the playbook.
- **An agent that controls the manager's own browser** could press the
  page's button, because it acts inside their signed-in session. The page
  doesn't ask for the password again.
- **Splitting an order.** Several orders, each below the approval limit, are
  sent without a manager, whoever creates them. The dashboard and the audit
  log show them. A limit of 0 makes every order wait.
- **The audit row is written after the reply.** If Neon is unreachable the row
  is lost, but the `tool_call` log line remains and an `audit_not_written`
  line flags it.
- **Single sign-on, enterprise databases and customer-managed keys** are left
  out (NOTES.md section 7) until a customer asks.
- **The model can still be wrong** in ways that aren't attacks: it can pick the
  wrong product. The eval (NOTES.md section 9) measures tool and screen choice,
  and confirmations show exactly what will happen.

## 9. Secrets: where each one lives and how to rotate it

The rules: a secret lives only in the system that checks it, and in a Wrangler
secret (for each deployed environment) or a git-ignored file (`.dev.vars` for
staging and local runs, `.dev.vars.prod` for production) on the build machine.
Staging and production never share a value. Generate each value with
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
Rotate at once on a suspected leak, otherwise once a year. Add
`--env production` to every `wrangler` command for production.

| Secret | Where | Protects | Rotate | What users notice |
|---|---|---|---|---|
| `BETTER_AUTH_SECRET` (+ `BETTER_AUTH_SECRETS`) | Wrangler secret; `.dev.vars` | Sessions, cookies, and the encrypted JWT signing keys in D1 | Add a version: `wrangler secret put BETTER_AUTH_SECRETS` with `1:<new>`, keep `BETTER_AUTH_SECRET`, deploy, check a tool call. Never just replace it | Browser sessions may need a new sign-in; MCP tokens keep working |
| JWT signing keys | D1 `jwks` | Every MCP access token | `wrangler d1 execute <auth db> --remote --command "UPDATE jwks SET expiresAt = <now ms> WHERE expiresAt IS NULL"`. A new key is made on the next sign-in, and old tokens verify until they expire | Nothing |
| `REQUEST_STATE_KEY` | Wrangler secret; `.dev.vars` | Seals confirmations and encrypts approval links (`src/confirm.ts`) | `wrangler secret put REQUEST_STATE_KEY` | A confirmation from the last 5 minutes, or an approval link from the last 15, must be asked for again |
| Connector password | Neon role `stockroom_app`; held only by the Hyperdrive configs `learn-mcp-step-21` and `learn-mcp-step-21-production` (and `.dev.vars` locally), never by the Worker | The Worker's only way into Neon (RLS applies) | `npm run db:connector -- --staging` or `-- --prod`. It sets a new password, checks the login is the limited role, and updates that environment's Hyperdrive config, with no redeploy | Calls fail for a few seconds with "temporary server problem", then succeed on retry |
| Owner connection strings (`DATABASE_URL`) | `.dev.vars`, `.dev.vars.prod` only, never the Worker | Migrations, seeding, tests. They bypass RLS | Reset `neondb_owner`'s password in the Neon console, and write the new string straight into the file | Nothing |
| `STRIPE_SECRET_KEY` | Wrangler secret; read only by `src/billing.ts` | Checkout and portal sessions. Test mode only (`sk_test_`) | Roll it in the Stripe Dashboard, then `wrangler secret put` in each environment | Nothing |
| `STRIPE_WEBHOOK_SECRET` | Wrangler secret; one per environment's endpoint | Which webhook calls are believed | Roll the endpoint's secret in Stripe (the old one stays valid for a while), then `wrangler secret put` | Nothing |
| `CLOUDFLARE_API_TOKEN` (GitHub Actions) | GitHub repository secret | CI/CD deploys to the third Cloudflare account | Create a new token in the Cloudflare dashboard scoped to that account (Workers + D1 edit), update the GitHub secret, then delete the old token | Nothing |
| Eval account and `ANTHROPIC_API_KEY` | `.env.evals` (git-ignored); GitHub secrets | The automated eval. The eval account asks for `stockroom:read` only | Change the eval account's password; roll the API key in the Claude Console | Nothing |

## 10. The audit log and where to look after an incident

- **Audit log** (Neon `audit_log`, `src/audit.ts`): one row per tool call
  that reaches the wrapper, holding `org_id`, `user_id`, `request_id`, `tool`,
  `at`, `outcome` and `duration_ms`, plus an error code for a failure. It holds
  no arguments, results, names, emails, prices or messages, and CHECKs refuse
  any value not shaped like an ID, a fixed word or a number. The connector
  may only add and read rows, for its own company. Keep rows for a year.
- **Logs and traces** (Workers Logs): see OBSERVABILITY.md. Search
  `event:"tool_call"` with `outcome:"refused"` or `"failed"`, and
  `event:"mcp_refused"` for removed members who keep calling.
- **"Who approved PO-0012?"** As the owner in Neon:
  `SELECT status, decided_by, decided_at FROM purchase_orders WHERE org_id = $1 AND po_number = 12;`
  then `SELECT at, user_id, outcome FROM audit_log WHERE org_id = $1 AND tool IN ('page_approve_order', 'page_reject_order') ORDER BY at DESC;`
  Those two are the manager's click on the approval page; `approve_purchase_order` is only the chat asking for the link.
  Look the user ID up in D1.

## 11. Mapping to the MCP security guidance

| MCP guidance | Where it is handled |
|---|---|
| Token audience validation, no token passthrough | Risk 6; `authInfo.token` is deliberately empty past the gate |
| Confused deputy | No third-party API is called with the user's token; Stripe uses the server's own key, and payment opens outside the chat (URL-mode elicitation) |
| Scope minimisation | Risk 7 |
| Session hijacking | Stateless server: no protocol sessions, and every request carries its own token |
| Prompt injection via tool results | Risk 2 |
| Elicitation for sensitive actions | Risk 3: form mode for confirmations, URL mode for payment, approvals and the approval limit, plus a two-call fallback (or the link as text) |
| Client registration abuse | Risk 11; CIMD allowlist (`isolation.test.ts` "CIMD transport"), DCR rate-limited per IP |
