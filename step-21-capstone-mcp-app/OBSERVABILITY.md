# OBSERVABILITY.md: Stockroom Inventory

Where to look when something breaks, and what is already recorded so you can
look there. Both environments record the same things. Staging is the Worker
`learn-mcp-step-21`, and production is `learn-mcp-step-21-production`.

## The three places telemetry lives

1. **Structured JSON log lines.** `console.log` and `console.error` write one
   JSON object per line, each with an `event` field. Read them live with
   `npx wrangler tail` (add `--env production` for production), or in the
   Cloudflare dashboard under **Workers & Pages → the Worker → Observability →
   Logs**. `observability.logs` in `wrangler.jsonc` turns them on.
2. **Traces.** Cloudflare traces every request on its own, and this server
   adds named spans inside each trace. Find them under **Observability →
   Traces**. `observability.traces` turns them on, and no outside service is
   needed.
3. **The audit log**, in Neon (`audit_log`): one row per tool call, recording
   who called which tool, when, how long it took and how it ended. Row-level
   security keeps each company's rows separate (SECURITY.md section 10).

**What is never recorded, anywhere:** a tool's arguments or result, a
note, name, email, price, SQL, a token, or a database error's message. Postgres
error text can quote row values, so only an error's name and code are
kept. `test/secrets.test.ts` and `test/audit.test.ts` check this.

Sampling is 100% for logs and traces (`head_sampling_rate: 1`), which suits
a small product. Lower it if traffic grows enough to cost money.

## 1. Structured logs: what to search for

| `event` | Written by | When | Fields |
|---|---|---|---|
| `tool_call` | `src/index.ts` (`safely`) | After every tool call | `tool`, `outcome` (`ok`, `refused`, `input_required`, `plan_limited`, `failed`), `durationMs`, `orgId`, `userId`, `requestId`; on `failed` also `error`, `code`, `constraint` |
| `approval_page` | `src/approval-page.ts` | A button pressed on the approval page | As `tool_call`, with `tool` one of `page_approve_order`, `page_reject_order`, `page_save_settings`; on `failed` also `code` |
| `approval_refused` | `src/approval-page.ts` | Someone no longer in the company opens an approval link | `reason`, `orgId`, `userId` |
| `mcp_refused` | `src/index.ts` (the `/mcp` gate) | A valid token whose user is no longer a member, or whose company isn't set up | `reason` (`not_member`, `no_company`, `not_set_up`), `orgId`, `userId` |
| `db_route` | `src/db.ts` (`forTenant`) | Before every transaction | `orgId`, `db` |
| `db_lookup` | `src/db.ts` (`forLookup`) | A service identity's narrow lookup (the Stripe webhook) | `actor`, `db` |
| `neon_connection_error` | `src/db.ts` | A database socket error outside a normal close | `orgId`, `code` |
| `skill_request` | `src/skills.ts` | `skills/list` and `skills/get` | `method`, `orgId`, `userId`, `requestId` |
| `stripe_webhook` | `src/billing.ts` | Each Stripe event handled | `stripeEvent`, `type`, `outcome`, `orgId` |
| `stripe_webhook_refused`, `stripe_webhook_not_configured`, `stripe_webhook_failed` | `src/billing.ts` | A bad signature, a missing secret, or a failure while applying an event | `reason` or `error` and `code` |
| `audit_not_written`, `plan_copy_not_dropped` | `src/audit.ts`, `src/billing.ts` | A side effect was lost after the call itself had finished | `orgId`, `code` |

**Saved queries worth making in the dashboard** (Logs → query builder):

- *Failures*: `event = tool_call AND outcome = failed`, grouped by `tool` and
  `code`. A burst of `failed` on every tool means Neon or the connector
  password is broken (the error code says which); one tool alone means a bug.
- *Refusals by tool*: `event = tool_call AND outcome = refused`. A rise after
  a release usually means a tool description is steering the model wrongly.
  Compare with the eval (NOTES.md section 9).
- *Plan limits*: `outcome = plan_limited`, grouped by `orgId`. This shows a
  company ready for an upgrade, or a runaway agent.
- *Removed members still calling*: `event = mcp_refused`.

**Starting point for "a user says X didn't work":** get their company's ID
(their `list_my_companies` reply, or D1), search Logs for that `orgId` in the
time window, and read the `tool_call` lines in order. The `requestId` on the
failing line also appears on its trace.

## 2. Traces: what's in them

Cloudflare records the incoming request, D1 and Durable Object calls and
outgoing fetches (Stripe) by itself. This server adds two named spans:

- **`tool.call`** (`src/index.ts`, `safely`): one per tool call, with
  attributes `stockroom.tool`, `stockroom.org_id`, `stockroom.request_id`,
  `stockroom.role`, then `stockroom.outcome` and, on failure,
  `stockroom.error_code`. It is the parent of the database spans below, so a
  trace shows which tool a slow query belonged to.
- **`db.forTenant`** and **`db.forLookup`** (`src/db.ts`): one per
  transaction, with `stockroom.org_id`, `stockroom.db`,
  `stockroom.read_only` and, for the Stripe webhook,
  `stockroom.service_identity`. `forTenant` is the only place a transaction
  opens (ARCHITECTURE.md rule 1), so all database work gets a span without
  instrumenting each tool.

**Starting point for "this was slow":** take the `requestId` from the
`tool_call` line, open its trace, and see which span took the time. A long
`db.forTenant` points at the query or Neon (a cold start after the branch
scaled to zero shows as one slow first transaction). A long `tool.call` with
short database spans points at the plan check (the `CompanyUsage` Durable
Object) or the tool's own code. If both are short, the time went to the
model or the client.

## 3. The audit log

`audit_log` (migration 0003) holds what logs can't: a lasting, queryable
history per company, kept after Workers Logs have rolled off. Columns:
`org_id`, `user_id`, `request_id`, `tool`, `outcome`, `duration_ms`,
`error_code`, `at`. It is written after the reply (`waitUntil`), so it never
slows a call. Example: how often did each tool fail in the last week?

```sql
SELECT tool, outcome, count(*), round(avg(duration_ms)) AS avg_ms
FROM audit_log
WHERE org_id = $1 AND at > now() - interval '7 days'
GROUP BY tool, outcome
ORDER BY tool, outcome;
```

Run it as the owner in the Neon SQL editor, on the `production` branch.

## 4. What to watch after a release

Covered in RELEASE-CHECKLIST.md section 5: the failure and refusal queries
above, for the first hour, compared with the hour before the release.

## What this doesn't cover

- **Metrics** (requests, CPU time, error rate) come from the dashboard's
  **Observability → Metrics** tab. There is nothing to configure.
- **Widgets** run in the user's browser, inside the host. A widget bug shows
  in the browser console, not here. The server only sees the tool calls a
  widget makes, and those are logged like any other.
- **Retention and cost** depend on your Cloudflare plan. Check the dashboard's
  Observability settings before relying on logs more than a few days old. For
  anything older, use the audit log.
