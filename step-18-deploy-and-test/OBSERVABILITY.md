# OBSERVABILITY.md

Where to look when something breaks, and what is already recorded so you can
look there.

## The three places telemetry lives

1. **Structured JSON log lines**, written by `console.log`/`console.error`
   throughout `src/`. Read them live with `wrangler tail`, or in the
   Cloudflare dashboard under **Workers & Pages → learn-mcp-step-18 →
   Observability → Logs**. Enabled by `wrangler.jsonc`'s
   `observability.logs` (step 18).
2. **Traces**, Cloudflare's own distributed tracing for this Worker, with
   this server's own custom spans nested inside the automatic ones. In the
   dashboard under **Observability → Traces**. Enabled by
   `observability.traces` (step 18). Needs no external service: `persist`
   defaults to `true`, so events are stored in Cloudflare's own platform.
3. **The audit log**, one row per tool call, in Neon (`audit_log`, migration
   0018, step 16): who, which tool, when, how long, how it ended. Row-level
   security scopes it to one company, the same as every other business
   table. Query it with `describe_schema`-style SQL through the server's own
   Neon access, or directly against the dev branch while developing.

None of the three ever holds a tool's arguments, its result, an email, a
name, or a database error's message or detail (lesson 19.10): Postgres error
text can quote row values, so only the error's **name** and **code** are
kept, everywhere.

## 1. Structured logs: what to search for

Every line is one JSON object with an `event` field. The ones you'll reach
for most:

| `event` | Where | When | Fields worth searching on |
|---|---|---|---|
| `tool_call` | `src/index.ts` (`safely`) | After every tool call, whatever it did | `tool`, `outcome` (`ok` / `refused` / `input_required` / `rate_limited` / `failed`), `durationMs`, `orgId`, `userId`, `requestId`, and on `failed`: `error`, `code`, `constraint` |
| `events_call` | `src/event-methods.ts` | After every `events/*` extension call | same shape, `method` instead of `tool` |
| `task_call` | `src/report-tasks.ts` | After every `tasks/*` extension call | same shape |
| `skill_request` | `src/skills.ts` | After `skills/list` and `skills/get` | `method`, `orgId`, `userId` |
| `db_route` | `src/db.ts` (`forTenant`) | Before every transaction | `orgId`, `db` (the binding: `HYPERDRIVE` or `HYPERDRIVE_ENT_RETAILER`) — which database a request actually went to |
| `neon_connection_error` | `src/db.ts` | A pg socket error outside a normal close | `orgId`, `code` |
| `import_message` | `src/import-consumer.ts` | Every bulk-import queue message | `queue`, `importId`, `rows`, `attempt`, `outcome` |
| `event_message` | `src/event-consumer.ts` | Every events-queue message (publish or deliver) | `queue`, `kind`, `subscriptionId` or `seq`, `attempt`, `outcome` |
| `outbox_sweep` | `src/event-consumer.ts` (cron, every 5 min) | Each sweeper run | `kicked`, `deleted`, `ms` |
| `report_approval`, `report_size_confirmation` | `src/report-workflow.ts` | A report is approved/refused, or its size is confirmed/cancelled | `orgId`, `userId`, `runId`, `outcome` |
| `mcp_refused`, `mcp_rate_limited` | `src/index.ts` | The `/mcp` gate itself refuses a request, before any tool runs | `orgId`, `userId`, `method`, `bucket` |

A second group says a **write to somewhere else was lost**, not that the
call itself failed — the call to the user already succeeded or failed on
its own terms; these say a side effect (the audit log, an import row, a
cancellation notice) didn't make it and nobody retried it:
`audit_not_written`, `import_not_queued`, `order_refused_by_rule`,
`draft_not_cleared`, `event_kick` (`outcome: "failed"`),
`report_not_started`, `approval_not_sent`, `confirmation_not_sent`,
`embed_failed`. If one of these shows up more than once in a row for the
same `orgId`, something underneath (Neon, the queue, Workers AI) is
degraded, not just one unlucky call.

**Starting point for "a user says X didn't work":** search Logs for their
`orgId` (from `list_my_companies` or the audit log) in the time window they
mention, then read the `tool_call` lines in order — the failing tool's
`requestId` is also on its `db_route`, `import_message` or `event_message`
line, if the call reached that far.

## 2. Traces: what's in them

Cloudflare traces every request automatically once `observability.traces`
is on — no code needed for that part: it captures the incoming `fetch` to
`/mcp`, bindings it calls (KV, Durable Objects, the Workflow, the queue
producers), and the queue consumer and Workflow invocations themselves as
separate traces of their own.

On top of that, this server adds its **own named spans** with
`tracing.enterSpan` (`import { tracing } from "cloudflare:workers"`), so a
slow or failing operation shows up by name, not just by binding:

- **`db.forTenant`** (`src/db.ts`) — one span per transaction, wherever it's
  called from (a tool, a queue consumer, a Workflow step, the sweeper).
  Attributes: `stockroom.org_id`, `stockroom.db`, `stockroom.read_only`,
  and `stockroom.service_identity` when the sweeper runs. Because this is
  the *only* place a transaction opens (ARCHITECTURE.md rule 1), every piece
  of database work anywhere in the server gets a span without having to
  instrument each caller separately.
- **`queue.<queue name>`** (`src/import-consumer.ts`) and
  **`queue.events.<publish|deliver>`** (`src/event-consumer.ts`) — one span
  per queue message. Attributes: `stockroom.org_id`, `stockroom.import_id`
  or `stockroom.subscription_id`, `stockroom.rows`, `stockroom.attempt`.
- **`workflow.<step name>`** (`src/report-workflow.ts`, `tracedStep`) — one
  span per Workflow step (`prepare`, each `read orders page N`,
  `save report`, `publish report`, …), nested around that step's own
  `db.forTenant` span. The step's name matches the name Cloudflare's own
  Workflow dashboard uses for the same `step.do` call, so you can cross
  reference the two views.

A failed `db.forTenant` span is marked with an error status and the
exception's **name only** (never its message), the same rule as the JSON
logs.

**Starting point for "this tool call was slow" or "this import stalled":**
find the request in Traces by its `requestId` (from the matching `tool_call`
or `import_message` log line) and look at which span inside it took the
time — the database, a particular page of a report, or neither (meaning the
time was spent before the server, or in the model's own choices).

## 3. The audit log (Neon)

`audit_log` (migration 0018) holds what the JSON logs can't: a durable,
queryable history per company, kept even after a Worker's logs have rolled
off. Columns: `org_id`, `user_id`, `request_id`, `tool`, `outcome`,
`duration_ms`, `error_code`, `at`. Written in the background
(`waitUntil`) after every tool call reaches a handler, so a slow write to
this table never slows the call itself down — the cost is that if Neon is
briefly unreachable the row is lost (and `audit_not_written` is logged
instead, see above).

It is scoped by row-level security exactly like every other business
table: a query against it only ever sees one company's rows, set by
`app.tenant_id` for that transaction.

## What this doesn't cover

- **Metrics** (requests per second, CPU time, error rate) come from the
  dashboard's own **Observability → Metrics** tab, built from the same
  traces and invocation data; there's nothing to configure beyond
  `observability.enabled`.
- **Durable Object and Workflow run state** (a draft, a rate-limit bucket, a
  report's current step) aren't logged on every change — read them through
  their own tools (`view_draft`, `get_report_status`) or the Cloudflare
  dashboard's own Durable Objects / Workflows panes, which show the
  bindings' current state directly.
- **The widgets** (React, running in the browser, not the Worker) have no
  server-side telemetry at all; a widget bug shows up in the browser's own
  console, not here.
- **Costs and retention**: traces and logs are kept for a limited time
  (Cloudflare's current retention, and ingestion/storage billing, are a
  property of your account and plan, not of this server — check the
  dashboard's Observability settings for the current numbers before relying
  on history older than a few days).
