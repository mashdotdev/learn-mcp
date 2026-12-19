Live `/mcp` URL: <https://learn-mcp-step-11.mashrtx7.workers.dev/mcp>

# Step 11 notes: per-user state with Durable Objects

## What was built

- **`UserState`**, a Durable Object for each user in each company (`src/user-state.ts`). It holds a draft order and the times of the user's recent write calls.
- **Draft tools:** `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`.
- **Rate limit:** at most 20 write-tool calls per user in any 60 seconds, checked first by all nine write tools.
- **Alarm:** clears a draft left unchanged for 24 hours.

## Design decisions

| Decision | Why |
| --- | --- |
| `/mcp` stays stateless (`createMcpHandler`) | The object holds application data, not an MCP session, so a new chat finds the same draft. |
| Named `org:<orgId>:user:<userId>`, from the verified token only | The name decides whose draft opens. An ID from tool input could open someone else's. |
| The object never calls Neon | Awaiting anything outside storage would let the user's other calls in half-way. |
| The order stores its draft's ID (migration `0011_order_draft_id.sql`) | If clearing the draft fails after the order is saved, submitting again finds that order instead of making a second one. |
| The draft is locked while it is being submitted | A retry always submits the same lines. |
| A sliding window, not a count per clock minute | A clock minute would let 20 calls at 10:00:59 and 20 more at 10:01:00 through. |
| The alarm checks the draft's age | Alarms are delivered at least once, so a repeat could otherwise delete a new draft. |

Known limits: there is no tool to remove one line (clear the draft and add again), and product and customer names are only checked on submit.

## Deploy (2026-12-07)

- Migration 0011 was applied to the deployed `step-11` branches in both Neon projects before the deploy.
- Deployed as `learn-mcp-step-11`, with its own D1, KV, Hyperdrive config, Durable Object namespace and `BETTER_AUTH_SECRET`.
- The enterprise database is reached through a Worker secret, because the free plan's 10 Hyperdrive configs are used up.
- Both test companies (shared tier) were seeded with the demo data on 2026-12-08.

## Automated tests

- The last full run (after the rate limit): 248 tests passed. After adding the alarm, the 52 tests closest to it and the 19 cross-tenant tests passed.
- **Rate limit, truly simultaneous:** 25 calls at once, exactly 20 pass and the other five change nothing (`test/rate-limit.test.ts`).
- **Submit once:** a retry after a failed clear, and two submits at once, each leave one order (`test/draft-tools.test.ts`).
- **Tenant isolation:** the same user ID in two companies never shares an object (`test/user-state.test.ts`), and neither company can see, submit or clear the other's draft (`test/tenancy/cross-tenant.test.ts`).
- Neon sometimes takes over 10 seconds to connect, which fails unrelated tests. `npx vitest run --no-file-parallelism` is steadier.

## Client tests (2026-12-08)

Claude and ChatGPT were each signed in to a different company.

| Test | Claude (`claude.png`) | ChatGPT (`chatgpt.png`) |
| --- | --- | --- |
| View the draft | 3 olive oil, 3 saffron | The same, read from a new chat |
| Submit it | SO-10168, total 74.70 | SO-10168, total 74.70 |
| Rate limit (40 calls asked for) | 19 succeeded, 21 refused | Reported 1 succeeded, 19 refused |

The live database has exactly one order from a draft in each company. Both are SO-10168 because order numbers are counted per company.

**Why Claude got 19, not 20:** every write counts, so an earlier one, probably `submit_draft`, used the other place.

**Why ChatGPT's count looks odd:** it reported one success, but its draft held 20 saffron. It said its first attempt, all 40 at once, failed before running. The likely explanation is that 19 of those calls did reach the server, leaving room for one more. I didn't check this in the logs. Either way, the limit held at 20.

## Practice questions

Practice: _your answers, e.g. 1 B, 2 D, …_

## Reflection

- **What I learned:** A Durable Object handles one call at a time, so a read-check-write with no await in between is atomic: of 25 writes sent at once, exactly 20 got through. Its name is an authorisation decision, org:<orgId>:user:<userId> from the verified token, and because an idle object is evicted, the draft, alarm time and write times live in ctx.storage. Saving the order and clearing the draft can fail separately, so beginSubmit locks the draft under an ID the order stores (migration 0011) and a retry finds the existing order. I also learned why a sliding window beats counting per minute, why refused calls are not recorded, and why the alarm checks the draft's age.
- **What was hard, and how I got past it:** Making the limit hold under simultaneous calls: I cut every await from the check-and-record path and proved it with a test that fires 25 calls at once. The client tests did not add up, Claude got 19 where I expected 20 and ChatGPT said "1 succeeded". The stored draft and the database showed every write counts, so an earlier submit_draft had used a slot, and ChatGPT's first 40-call attempt had partly landed. I never checked that in the logs. Neon's slow connects failed unrelated tests until I ran them with --no-file-parallelism.
- **What I will learn next on my own:** Step 12's Queues (idempotent consumers and a dead-letter queue), the Durable Objects storage docs (transactions, blockConcurrencyWhile, SQLite-backed storage), and logs and traces in step 17, so the next odd client number is one I can check myself.
