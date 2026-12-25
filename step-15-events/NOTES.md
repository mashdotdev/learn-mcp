Live `/mcp` URL: <https://learn-mcp-step-15.mashhoodhussaincr.workers.dev/mcp>

# Step 15 notes: Events

## What was built (so far)

- **Two event types** (`src/events.ts`), each with a Zod schema for its subscription arguments and its payload. `events/list` turns these into JSON Schema.
  - **`order.created`**: `{ order_no, order_date, total, currency, customer }`. The customer appears by name only, with no email and no order lines. The optional argument `min_total` filters out small orders.
  - **`sales.threshold_reached`**: `{ month, total, threshold, currency }`. It fires at most once per company per month, when the month's sales reach the company playbook's `monthly_revenue_target` (step 10). There is no second setting for the same number.
- **A transactional outbox**: the table `event_outbox` (migration `0016_event_outbox.sql`), with row-level security forced like every business table.
- **Publishing through a queue** (`learn-mcp-step-15-events`, with the dead-letter queue `-events-dlq`): `src/outbox.ts` and `src/event-consumer.ts`.
- **Webhook subscriptions** in one `CompanyEvents` Durable Object per company (`src/company-events.ts`).
- **The Events methods** (`src/event-methods.ts`): `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe`, plus the `io.modelcontextprotocol/events` extension in `server/discover`.
- **Webhook safety and signing** (`src/webhooks.ts`): our own URL and address checks, and Standard Webhooks signatures.
- **A sweeper** on a cron trigger every 5 minutes: it republishes anything whose queue message was lost, and deletes events older than 7 days.

## Where subscriptions and threshold state live

### Subscriptions: one Durable Object per company, not per user

I looked at two places:

| | Per user, in step 11's `UserState` object | One object per company, named from the company ID |
| --- | --- | --- |
| **Simple to write** | Yes: each user's own object, already there. | One new class, but one place to look. |
| **`order.created` fan-out** | Has to find every subscribed user. No index of "who subscribed" exists, so the publisher would have to list members from D1 and then call each member's object, mostly to hear "no subscriptions". | One call: `subscribersOf(name)`. |
| **`sales.threshold_reached`** | Company-wide, so the same problem as above for every crossing. | The same one call. |
| **Cost per event** | One Durable Object call per member of the company. | One Durable Object call per event. |
| **What one object holds** | Only that user's subscriptions. | Every member's subscriptions, so a bug in the object could mix them up. |
| **Load** | Spread over many objects. | One object per company. Fine at our size (a capped 20 subscriptions per user), but a very large company could make it hot. |

**Chosen: one `CompanyEvents` object per company.** Both events are about the company, not about one person, so fan-out is the common path, and it should be one call. I handled the downside, one object holding everyone's subscriptions, in code:

- The object's name comes from the verified company ID (`tenantObjectName`, `org:<orgId>`), never from tool input.
- A subscription's ID is derived from the subscriber's user ID, the URL, the event and its arguments. No method accepts an ID, so one member can never address another's subscription, and `events/unsubscribe` only removes the caller's own.
- Every stored subscription carries its `orgId` and `userId`. The consumer checks the `orgId` against the message's company before each delivery, and re-checks the user's membership in D1, then and there.
- The object never calls Neon or the network. It stores and answers; the queue consumer does the work.

### Threshold state: in Neon, as the outbox row itself

Whether a month has fired is not stored in a Durable Object. It is the outbox row's `dedupe_key` (`threshold:<YYYY-MM>`, unique per company), written **in the same transaction as the order that crossed the target**. Any other place has a gap:

- A Durable Object flag set _after_ the commit can be lost if the Worker dies between the two, so the event is never sent.
- A flag set _before_ the commit stays set when the order rolls back, so an event announces sales that never happened.

With the row in Neon, the order and its event commit together or not at all. Two orders crossing at once both see the total over the target; the unique key makes the second insert do nothing.

## The transactional outbox, step by step

1. **In the order's transaction:** `create_order` (and `submit_draft`, which shares `createOrder`) inserts `order.created`, then checks the month against the target and may insert `sales.threshold_reached`.
   - A refused or rolled-back order writes no event, because the rows were never committed.
   - A resubmitted draft (`alreadyRecorded`) writes nothing new.
   - A bulk import (step 12) inserts only the threshold check for the months it touched, with no `order.created` per row, as decided in prompt 2.
2. **After the commit, the kick:** the tool sends one small `publish` message per new event (`env.EVENTS.sendBatch`) and returns. If that send fails, the tool still succeeds: the event is safe in the outbox, and the sweeper will kick it later.
3. **Publish (queue consumer):** gives the event its place in the company's stream, `pub_seq`, under a per-company advisory lock.
   - `seq` is the order of writes, but transactions can commit out of that order. A reader at `seq` 7 could otherwise miss a `seq` 6 that committed a moment later, so readers use `pub_seq`, which is assigned only after commit and in order.
   - It is also per company, so a cursor reveals nothing about how busy other companies are.
   - Publishing is idempotent: an event that already has a `pub_seq` keeps it.
4. **Fan-out:** the consumer asks the company's object for matching webhook subscriptions and queues one `deliver` message for each.
   - The object remembers which deliveries are still pending, so a repeated publish never re-sends an event that was already delivered.
5. **Deliver:**
   - re-check the subscription;
   - re-check the owner's membership (if they were removed, the subscription ends with a signed `terminated` message);
   - re-check the URL and its addresses;
   - POST the signed event.
   - Failures retry at 30 s, 1, 2 and 4 minutes, then the dead-letter queue gives up on that delivery so the subscriber's cursor can move on.
6. **Sweeper (every 5 minutes):** runs as the service identity `service:outbox-sweeper`, with no person behind it. Company by company, under each company's row-level security, it re-kicks events still unpublished after a minute and deletes events older than 7 days.

So a slow webhook never blocks a tool call, a send that fails after the commit is retried rather than lost, and a rolled-back order never produces an event.

Every event row and every queue message carries the step 7 tenant envelope (`orgId`, `userId`, `requestId`), and the consumer re-resolves the company from D1 (`tenantForJob`) before touching data.

## From an event to a widget or a report task

An event only says that something happened. What follows is an ordinary tool call the model makes, and `src/event-actions.ts` (`followUpsFor`) works out which calls fit and what their arguments are:

| Event | Follow-up | Shows | Ask the user first? |
| --- | --- | --- | --- |
| `order.created` | `list_orders` with `customer` and `from = to = order_date` | the orders table widget | No: it only reads |
| `sales.threshold_reached` | `get_sales_summary` with `group_by: "product"`, from the month's first day to today (or to its last day, once it is over) | the sales chart widget | No: it only reads |
| `sales.threshold_reached` | `generate_sales_report` with `last_month` = the month, `months: 1` | a report task, then the status card through `get_report_status` | **Yes**: it writes a report and starts a Workflow. Only possible once the month is over (`available_from`) |

The two rules behind this table:

- **Receiving an event never authorizes an action** (the Events spec). A widget that only reads can open straight away. Anything that writes or runs a job is suggested with `needs_user_ok: true`, and the model asks first.
- **The payload is data, not instructions.** The customer's name is text a user typed. It is only ever used as `list_orders`' search filter, cut to that tool's 100-character limit, and the event descriptions tell the model to treat it as data.

The same guidance is in each event type's description in `events/list`, which is what a client with Events support (ChatGPT) reads. A client without it (Claude) will get the same follow-ups attached to each event by `list_recent_events` (prompt 6).

### Example flow: the monthly target is reached

Stockroom's sales manager subscribed to `sales.threshold_reached` in ChatGPT. A colleague then records an order in Claude, and that order takes December past the target.

```mermaid
sequenceDiagram
    actor Colleague
    participant Claude
    participant Server as Stockroom MCP server
    participant Neon
    participant Queue as Events queue
    participant ChatGPT
    actor Manager

    Colleague->>Claude: "Record 40 units of olive oil for Blue Bay Deli"
    Claude->>Server: create_order
    Server->>Neon: one transaction: the order + order.created + sales.threshold_reached (2026-12)
    Server-->>Claude: order SO-10171 saved
    Server->>Queue: publish (after the commit)
    Queue->>Server: consumer: give pub_seq, find subscribers in this company
    Server->>ChatGPT: signed webhook POST: sales.threshold_reached {month 2026-12, total, threshold}
    ChatGPT->>Manager: "December just passed your 10,000 target"
    ChatGPT->>Server: get_sales_summary {group_by product, 2026-12-01 to today}
    Server-->>ChatGPT: sales chart widget
    ChatGPT->>Manager: "Want the formal December report when the month closes?"
    Manager->>ChatGPT: "Yes" (on or after 1 January)
    ChatGPT->>Server: generate_sales_report {last_month 2026-12, months 1}
    Server-->>ChatGPT: report task (Workflow run)
    ChatGPT->>Server: get_report_status
    Server-->>ChatGPT: status card, then the finished report for an admin to approve
```

The same flow in words:

1. **The colleague's order** is saved in Claude. The order, its `order.created` event and the `sales.threshold_reached` event commit together in one transaction. `create_order` returns at once.
2. **The queue consumer** publishes the event and finds the manager's webhook subscription in the company's `CompanyEvents` object. It re-checks that the manager is still a member, then POSTs the signed event.
3. **ChatGPT's model reads the event** and the event type's description. It calls `get_sales_summary` for December by product, which only reads, so it can do this without asking. The manager sees the sales chart.
4. **It offers the report but doesn't start it.** December is still running, so it offers the report for when the month is over. When the manager says yes on or after 1 January, it calls `generate_sales_report` with exactly the suggested arguments. That starts the step 14 report task, which a company admin still approves (step 13).

### Example flow: a new order

Someone watching `order.created` (for example with `min_total: 1000`, to hear only about large orders) gets `{order_no, order_date, total, currency, customer}`. The model calls `list_orders` with `customer` = that name and `from = to = order_date`, and the order opens in the orders table widget, where the user can sort and page.

`test/event-actions.test.ts` checks every row of the table above. It calls each suggested tool through `/mcp` with exactly the suggested arguments:

- the new order appears in `list_orders`;
- the month's chart has products;
- the report starts as a task and `get_report_status` follows it.

## Webhook URLs: checked by us

The platform's own egress rules are not the only guard. `src/webhooks.ts` checks every callback URL itself:

- **https only**, on the default port, with no user name or password in the URL.
- **Every address must be public.** An IP written in the URL, or every A and AAAA record that DNS returns for the name (asked over DNS-over-HTTPS), must be outside the IANA special-purpose ranges:
  - private, loopback, link-local (including the `169.254.169.254` metadata address), CGNAT, documentation, benchmarking, multicast and reserved;
  - for IPv6: only global unicast (`2000::/3`), minus the documentation, 6to4 and other special blocks. An IPv4-mapped address is checked as IPv4.
- **Checked at subscribe time and again before every delivery**, so a name that later points at a private address (DNS rebinding) is caught at delivery.
- **Redirects are never followed** (`redirect: "manual"`). A 3xx answer counts as a final failure, so a public endpoint can't bounce us to a private one.
- **Only fixed error categories are reported back** (`connection_refused`, `timeout`, `http_4xx` …), never an endpoint's own reply, so nobody can use us to read an internal service's answer.
- **A verification challenge comes first.** The endpoint must echo a signed one-time challenge before it gets any event, so nobody can point our deliveries at someone else's URL.

**The limit I can't close in a Worker:** `fetch()` resolves the name again itself and can't be pinned to the address I checked. A DNS server that answers "public" to my check and "private" a moment later could still win that race. My check narrows the window to milliseconds, and Cloudflare's egress (which doesn't route to private networks) is the second guard.

## Where ChatGPT's draft-era client differs from the final spec

ChatGPT's Events support was built on a draft of the spec. I followed the final spec and noted each difference:

| | Final spec (what I built) | ChatGPT's page |
| --- | --- | --- |
| Capability | `extensions["io.modelcontextprotocol/events"]` | a top-level `events` key. I send it too; a test confirms `server/discover` keeps it. |
| Callback failure error | `-32027` (CallbackEndpointError) | `-32015` |
| `webhook-id` | must not be the `eventId`. I use a hash of subscription ID and event ID, the same on every retry. | says to use the `eventId` |
| Unsubscribing an unknown subscription | the spec allows NotFound | "idempotent": I return `{}`, which tells nothing about other subscriptions |

Claude doesn't support Events at all yet, so in Claude the `list_recent_events` fallback tool (prompt 6) is how events are seen.

## Push (`events/stream`): designed for, not built

Only poll and webhook are offered (both event types list `delivery: ["poll", "webhook"]`), and `events/stream` returns "method not found". To add push later:

- one hibernating Durable Object per open stream, named from the company and user, holding the request open;
- send `notifications/events/active`, then `notifications/events/event` as each event is published, plus heartbeats;
- the publish step would notify stream objects as well as queue webhook deliveries;
- the outbox, `pub_seq` cursors and payloads stay exactly as they are.

## Resources (second Cloudflare account)

- Queues: `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq` (created 2026-12-09).
- Durable Object class `CompanyEvents` (migration tag `v2`), beside `UserState`.
- Cron trigger: `*/5 * * * *`, for the sweeper.
- Migration `0016_event_outbox.sql`, applied to both tenant databases on the dev and production branches.

## The fallback: `list_recent_events`

For apps without Events support (Claude today), a read-only tool returns the same events:

- **What it returns:** the company's events from the last 7 days, newest first, optionally only one kind (`name`), 1 to 20 per page, with a `next_cursor`.
- **Follow-ups:** each event carries its follow-ups from `src/event-actions.ts`.
- **Untrusted text:** values in the text reply are JSON-quoted, so a customer name reads as data.
- **Cursors:** a page cursor is bound to the company, the user and the filter, so a cursor from anyone else gets a plain error.

## Duplicates, at every stage

| Stage | What could repeat | What stops it |
| --- | --- | --- |
| Writing | The same order recorded twice (a resubmitted draft) | `createOrder` returns `alreadyRecorded`, and the outbox's unique `(org_id, dedupe_key)` (`order:<order_no>`, `threshold:<month>`) adds no second row |
| Publishing | The kick and the sweeper both publish the same row | `publishEvent` keeps the place the row already has |
| Fan-out | A retried publish | `addPending` returns only subscriptions still waiting for that place, so nothing already delivered is queued again |
| Delivery | The queue delivers a message twice (at least once) | `deliver` skips a place that is no longer pending (already delivered or given up on) |
| Receiver | Two copies sent at the very same moment | both carry the same `webhook-id` and `eventId`, so the receiver keeps the first |

## Deploy (2026-12-10)

- Migration `0016_event_outbox.sql` was applied to the deployed `step-15` branches in both projects (`learn-mcp-2` and `learn-mcp-ent-retailer-2`).
- Deployed as `learn-mcp-step-15` on the second Cloudflare account. The cron trigger, both events queues and the `CompanyEvents` Durable Object came with the deploy.
- Its own `BETTER_AUTH_SECRET`, and new connector passwords for both databases (Worker secrets `HYPERDRIVE_URL` and `HYPERDRIVE_ENT_RETAILER_URL`).
- Its D1 is new, so I signed up again: two accounts, each in its own company on the shared tier. Both companies were seeded with the demo data (167 orders each). Seeding copies rows directly, so it creates no events.

## How to trigger each event and confirm it arrived

Before you start, sign up through Claude (or ChatGPT) and have your company seeded. Signing up makes you your company's admin.

### `order.created`

1. **Trigger:** in Claude, say "Record an order for Blue Bay Deli: 2 Saffron 1g". `create_order` saves it.
2. **Confirm in Claude** (no Events support): "Any new events?" Claude calls `list_recent_events`. The order is at the top, with its order number. Its follow-up opens the order in the orders table.
3. **Confirm in ChatGPT** (webhook):
   - Connect the server in ChatGPT's developer mode (Plugins) and let it subscribe to "New order".
   - Record another order in Claude.
   - ChatGPT is told within seconds, and can show the order with `list_orders`.

### `sales.threshold_reached`

It fires once per company per month, when the month's revenue reaches the playbook target.

1. **Trigger:**
   - Say "Set our monthly revenue target to 10, with product term 'Olive oil: minimum order 12 bottles' and sign-off step 'Orders over 20000: finance lead'". That runs `update_company_playbook`.
   - Then record any order. December's total is now over 10, so the event fires.
2. **Confirm:** ask "Did we hit our target?" `list_recent_events` shows `sales.threshold_reached` for 2026-12, with the total and the target. Its follow-ups chart the month's products and offer the December report from 1 January.
3. **Again in another month:** December has now fired, so it won't fire again in December. To see it once more, record an order with an earlier `order_date` (for example "dated 2026-11-15"). November's total is far over 10, so `sales.threshold_reached` fires for 2026-11. That's a finished month, so its report can start now.

### Behind the scenes

`npx wrangler tail learn-mcp-step-15` (with `CLOUDFLARE_ACCOUNT_ID` set to the second account) shows one JSON line per queue message. The line holds IDs and outcomes only, never a payload or URL:

- `"kind":"publish"` with `"outcome":"published"`;
- for each webhook delivery, `"kind":"deliver"` with `"outcome":"delivered"`. A repeat shows `"duplicate"`.

## Automated tests

- `test/events.test.ts`: the event schemas and descriptors.
- `test/webhooks.test.ts` (51 tests):
  - URL and address checks: IPv4, IPv6, mapped addresses, mixed DNS answers;
  - secret format;
  - the Standard Webhooks spec's own signing example;
  - stable `webhook-id`s;
  - subscription IDs that don't depend on key order;
  - subscription lifetimes.
- `test/event-outbox.test.ts` (8 tests, on the dev branch, with a fake network):
  - `server/discover` and `events/list`;
  - one `order.created` per order, and none for a refused order;
  - the threshold fires once per month;
  - polling from now, filters, and another company's cursor;
  - refused subscriptions: wrong mode, http, private address, bad secret;
  - verification, signed delivery, the same `webhook-id` on a duplicate delivery, unsubscribe;
  - no delivery to another company's subscriber;
  - termination when the owner leaves.
- `test/tenancy/cross-tenant.test.ts`: `list_recent_events` is in the every-tool probe. A new test covers a shared company and a dedicated one, each with an event at place 1 of its own stream:
  - `list_recent_events`, `events/poll` and webhook delivery each give a company only its own event;
  - the other company's cursor gets nothing;
  - a delivery message naming the other company's subscription sends nothing.
- Full run on 2026-12-10: 417 of 417 passed.
- `test/event-actions.test.ts` (7 tests): the follow-ups for each event, and each suggested call made through `/mcp`.
- `test/query-check.test.ts` now also checks that every `event_outbox` query names the company.

## Client tests (2026-12-10)

Both apps were signed in with the same account, `technologistpro7@gmail.com` (Mashal's company, shared tier, seeded), so both saw the same company's events. I watched the deployed Worker's log with `wrangler tail` throughout.

### Claude (no Events support): the fallback works

- **Recording an order:** `create_order` succeeded. Within a second the log showed the event published from the outbox (`"kind":"publish"`, `"outcome":"published"`).
- **Seeing it:** `list_recent_events` returned it, with its follow-ups.

### ChatGPT (webhook only): it found the events but never subscribed

- **Discovery worked.** ChatGPT's client called `events/list` when it connected (16:41) and again after the app was refreshed (16:49). Both calls were answered.
- **In a normal chat,** asked to subscribe to new orders, the model said the app had no subscribe action and offered a daily check instead.
- **In a Work chat** (where OpenAI says Events subscriptions are made), it said it was "watching for new Stockroom order events". All it actually did was call `list_recent_events` once.
- **Then I recorded an order in Claude.** It was published, but ChatGPT never called `events/subscribe`. With no subscription, the server had no webhook address, so nothing was delivered. When asked again, the model said Stockroom "doesn't expose a subscribe control" and offered to poll every 15 minutes or hourly. I declined, because that would be the fallback tool on a timer, not Events.

### What I checked on the server side

- `server/discover` sends both `extensions["io.modelcontextprotocol/events"]` (the final spec) and the top-level `events: {}` that ChatGPT's page asks for. An automated test now checks both.
- Each `events/list` descriptor has the fields OpenAI's page lists (`name`, `description`, `delivery`, `inputSchema`, `payloadSchema`), with `additionalProperties: false`.
- The subscribe, verification, signed delivery, unsubscribe and duplicate paths all pass the automated tests with a fake receiver. They haven't been exercised by a real ChatGPT subscription.

### Why ChatGPT didn't subscribe: open

The subscription never started, so the decision was ChatGPT's. Possible causes, in order:

1. **Our `delivery: ["poll", "webhook"]`.** OpenAI's example lists `["webhook"]` only, and ChatGPT supports only webhook. It might skip an event that lists a mode it doesn't support.
   - **The check:** see whether "New order" and "Monthly sales target reached" appear on the app's page in ChatGPT, next to its tools.
   - **If they don't,** advertise webhook-only descriptors to ChatGPT and test again. That's a server change, so it needs a decision first.
2. **Account or workspace limits.** OpenAI says workspace controls for event-triggered tasks apply, but doesn't say which plans include Events.
3. **A developer-mode app** may not be allowed to subscribe, while a published plugin is. OpenAI doesn't say either way.

**Plugin page check:** _to record: are the two events listed on the app's page? (yes / no, with a screenshot)_

### What this shows for the step

- **The transactional outbox and the queue work in production.** A real order produced a real event, published without slowing the tool call.
- **The fallback carries the feature in both apps today,** as the step's client-support note expects.
- **Webhook delivery to a real client is still unproven.** It is tested only against a fake receiver, and depends on ChatGPT creating a subscription.

## Practice questions

Practice: _your answers, e.g. 1 B, 2 D, …_

## Project defence

- Video: _(link)_

## Reflection

_Three lines in your own words:_

- **What I learned:** Events are saved with the change that caused them. In `src/outbox.ts`, `order.created` and the threshold row go in the order's own transaction, so a rolled-back order writes nothing, and the month's `dedupe_key` is what stops `sales.threshold_reached` firing twice. A Durable Object flag would be wrong either way: set before the commit, it survives a rollback; set after, it can be lost. Publishing is a separate step, because transactions commit out of order. The queue consumer in `src/event-consumer.ts` gives each row a per-company `pub_seq` under a lock, and the five-minute sweeper runs as `service:outbox-sweeper` and re-kicks anything still unpublished. Subscriptions are one `CompanyEvents` Durable Object per company (`src/company-events.ts`) because both events are company-wide, so one call fans an event out to every subscriber. That object holds every member's subscriptions, so it keys each one to its owner and the consumer re-checks membership before each delivery. Webhook checks in `src/webhooks.ts` run at subscribe time and again before every delivery, redirects are refused, and errors are fixed categories. `fetch()` resolves DNS again, so a lookup that changes between the check and the send can't be closed in a Worker; Cloudflare's egress is the second guard.
- **What was hard, and how I got past it:** Retrying safely. The kick, the sweep, a redelivered queue message and two orders crossing the target in the same month can all repeat work, so each stage has one guard: unique `(org_id, dedupe_key)` on write, `pub_seq` set once, `CompanyEvents` enqueuing only places still pending, and delivery skipping places already done. ChatGPT called `events/list` but never `events/subscribe`, so I never saw a real webhook delivery. I checked `server/discover` and the event descriptors against its page, listed the likely causes (delivery modes, plan limits, developer mode), and declined its offer to poll on a timer because that is the fallback tool, not Events. Webhook delivery is tested against a fake receiver only.
- **What I will learn next on my own:** Push delivery (`events/stream`), which adds a hibernating Durable Object per open stream while the outbox and `pub_seq` stay as they are. I'll also retry ChatGPT's subscribe flow once its Events support is further along, and check whether the events appear on the app's page.
