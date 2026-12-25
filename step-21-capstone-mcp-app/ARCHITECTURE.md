# ARCHITECTURE.md

The server's files are all coding agents touch when they add a tool or fix a
bug, and nobody reads every line they write (book lesson 15.10). These rules
describe the boundaries the code already keeps, so a change that crosses one
shows up before it merges. `scripts/check-architecture.sh` checks the ones a
text search can check; `npm run check:architecture` runs it.

Written for step 18's server (`src/`, a flat folder, no subfolders). Each rule
says why it exists, not just what it says.

## 1. Only `src/db.ts` opens a transaction or calls `set_config`

`forTenant` (in `src/db.ts`) is the only place that opens a Postgres
transaction, runs `BEGIN`/`COMMIT`/`ROLLBACK`, or calls
`set_config('app.tenant_id', ...)`. Every other file that touches the
database — tools in `src/index.ts`, and the per-feature modules such as
`src/orders.ts`, `src/reports.ts`, `src/settings.ts` — calls `forTenant` and
runs its queries inside the callback it is given. None of them opens a
connection or sets the tenant itself.

**Why:** row-level security only works because every query runs with
`app.tenant_id` set to the caller's company for that one transaction
(`set_config(..., true)`, scoped `LOCAL`). If a second place could open a
connection and skip that call, RLS would show it every company's rows. One
place to get this right is easier to audit than many.

**Checkable:** yes. The script searches every `src/*.ts` file except `db.ts`
for `set_config(` and for `"BEGIN` / `'BEGIN` (the transaction-opening SQL),
and fails on any match. It can't tell a *correct* call to `forTenant` from a
bypass of it — it only catches code that goes around `forTenant` entirely by
calling the driver or writing `set_config` itself.

## 2. Only `src/tenant.ts` builds KV keys and Durable Object names

Every Workers KV key and Durable Object name in the server is built by
`tenantKey(ctx, ...)` or `tenantObjectName(ctx, ...)` in `src/tenant.ts`.
`src/settings.ts` (the settings cache), `src/company-events.ts` (the
company's webhook-subscription object) and `src/user-state.ts` (a user's
drafts and rate limit) all import these two functions rather than
concatenating an `org:${orgId}` string themselves.

**Why:** a key or name built by hand, one character different from the
helper's, either misses its data or — worse — collides with another
company's. Building every key the same way, in one file, means a change to
the naming scheme (or a fix to it) happens once.

**Checkable:** yes, but only the hand-built half. The script searches every
`src/*.ts` file except `tenant.ts` and `confirm.ts` for a tenant-scoped key
built by hand — `confirm.ts`'s `confirmationBinding()` also writes
`` `org:${ctx.orgId}` ``, but as one line of text it HMAC-signs into a
confirmation's seal, never as a KV key or a Durable Object name. Nothing is
ever looked up by that string, so it can't cause the collision this rule
exists to prevent, and the search would otherwise flag it on every run for
no reason. Elsewhere, the search looks for
the literal pattern `` `org:${ `` or `"org:" +` or `'org:' +` — and fails on
any match. It does **not** check that every `env.CACHE.get/put/delete(` or
`.getByName(` call is actually passed a key from `tenantKey`/
`tenantObjectName`: `src/settings.ts` builds its key into a `key` variable
two lines before calling `env.CACHE.get(key, ...)`, so a same-line text
match for "this call's argument is a `tenantKey(` call" would wrongly fail
on that correct, already-working code. Proving the *right* key reaches the
call needs the type checker or a test, not a text search; see the next
section.

## 3. Only `src/auth.ts`, `src/confirm.ts` and `src/outbox.ts` read secrets from `env`

`src/auth.ts` reads `BETTER_AUTH_SECRET`/`BETTER_AUTH_SECRETS` for Better
Auth itself. `src/confirm.ts` reads `REQUEST_STATE_KEY` to seal a
confirmation's `requestState` and, through a key derived from it, to encrypt
the approval page's links. `src/outbox.ts` reads the same
`REQUEST_STATE_KEY` to sign the cursor tag an events client gets back from
`events/list` (a separate HMAC use of the same key, not a shared helper).
No other file reads any of these three.

**Why:** a secret read in one extra place is one more place a future edit
could log it, put it in an error message, or send it somewhere it shouldn't.
Three named readers, each with one job, are easy to check against this list;
"whichever file happens to need it" is not.

**Checkable:** yes. The script searches every `src/*.ts` file except these
three for `env.BETTER_AUTH_SECRET`, `env.BETTER_AUTH_SECRETS` or
`env.REQUEST_STATE_KEY`, and fails on any match.

## 4. Only `src/db.ts` imports `"pg"`

`src/db.ts` is the only file that imports anything from `pg` (`Client`).
Every other file that needs a query's shape imports only the `Db` *type*
(`import type { Db } from "./db"`) and gets an actual connection by calling
`forTenant`, never by constructing one itself.

**Why:** this is what makes rule 1 possible to keep. If only one file can
import the driver, only that file can open a connection at all, so "only
`db.ts` opens a transaction" isn't just a convention — nothing else is
*able* to.

**Checkable:** yes. The script searches every `src/*.ts` file except `db.ts`
for `from "pg"` or `from 'pg'`, and fails on any match.

## 5. No tool input schema has an `orgId` or `userId` field

None of the 29 tools' Zod input schemas in `src/index.ts` accepts a company
or user ID as an argument. The company, the user and their role come only
from the verified token for that connection (resolved once per request by
`src/tenant.ts`), never from anything the model sends.

**Why:** this is the whole multi-tenancy model (AGENTS.md, "Where the tenant
comes from"). A tool that took `orgId` as an argument would let a model (or
anyone it listens to) ask for another company's data just by naming it.

**Checkable:** yes, with a caveat. The script searches `src/index.ts` for an
input schema field literally named `orgId` or `userId` (`orgId:` / `userId:`
inside a `z.object({...})`), and fails on any match. It can't catch a field
with a different name that is used the same way (for example `company_id`),
or a nested object field — it only catches the two names this rule names.

## 6. Only `src/billing.ts` talks to Stripe

`src/billing.ts` (step 20) is the only file that imports the `stripe`
package or reads `STRIPE_SECRET_KEY` or `STRIPE_WEBHOOK_SECRET` from `env`.
Tools and routes in `src/index.ts` call its functions (start a Checkout,
handle a webhook) and never hold a Stripe client or a Stripe key.

**Why:** the Stripe secret key can charge and refund real money once it is a
live key, and the webhook secret is what lets the server believe a payment
happened. One file that holds both, refuses a live key, and verifies every
webhook's signature is one place to get payment right. A second Stripe
client somewhere else could skip the signature check or the test-mode
check, and change a company's plan with no payment behind it.

**Checkable:** yes. The script searches every `src/*.ts` file except
`billing.ts` for an import from `"stripe"` and for `env.STRIPE_SECRET_KEY`
or `env.STRIPE_WEBHOOK_SECRET`, and fails on any match.

## What this check cannot catch

This is a text search, not a type checker or a running test. It cannot see:

- A bypass that doesn't match the exact patterns above (a different string
  concatenation style, a renamed variable, a secret read through an
  indirection).
- Whether a KV or Durable Object call site actually got its key from
  `tenantKey`/`tenantObjectName` (rule 2) rather than some other string that
  merely wasn't built from `org:` by hand. It only catches the hand-built
  case, not a wrong-but-not-literal one.
- Whether a `forTenant` call is itself correct (right `ctx`, right
  `options.readOnly`/`options.as`) — only that one exists instead of a direct
  driver call.
- Anything in `test/`, `scripts/` or `widgets/`. Scripts run with the
  owner's connection string on purpose (migrations, seeding) and widgets run
  in the browser, not in the Worker; neither follows these six rules, and
  the check doesn't apply them there.
- Runtime behavior: a file that passes every search here can still leak data
  if its logic is wrong. The cross-tenant test suite (`test/tenancy/`) is
  what actually proves isolation; this check only keeps the *shape* of the
  code from drifting away from it.

If the check ever fails on code nobody meant to change, that's a sign either
the rule or the code is wrong — stop and decide which before working around
it.
