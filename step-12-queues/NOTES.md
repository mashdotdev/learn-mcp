Live `/mcp` URL: <https://learn-mcp-step-12.mashrtx7.workers.dev/mcp>

# Step 12 notes: bulk imports with Queues

## What was built

- **`bulk_import_orders`** (admins only): takes CSV text, records the import in Neon, queues its rows 50 to a message and answers at once.
- **A queue consumer** in the same Worker (`src/import-consumer.ts`): saves the good rows as orders and records why each bad row failed.
- **A dead-letter consumer:** marks rows that ran out of retries as failed, so the import still finishes.
- **`get_import_status`:** rows imported, failed and waiting, with failures grouped by reason. Users see only their own imports.

## Design decisions

| Decision | Why |
| --- | --- |
| One CSV row is one order with one product | Rows stay independent, so they can be split into messages anywhere. |
| The CSV gives the price charged | Today's list price would be wrong for old sales. |
| At most 500 rows and 50 KB | The CSV passes through the model's context. |
| Orders and their `import_rows` are saved in one transaction | Delivery is at least once. A row in `import_rows` is done, so a repeated message skips it. |
| The same file never starts a second import in a company | Sending it again returns the first import, or resumes it if it stopped. |
| The message carries no role or database name | Both are looked up when it is handled, because they may have changed. |
| Failure reasons are fixed sentences | They group well, and the status report never passes CSV text to the model. |

**What is retried:** only a problem that might go away, such as Neon being unreachable. That message is retried after 30, 60 and 120 seconds, then goes to the dead-letter queue. Bad rows, refused imports and malformed messages are never retried.

Known limits: customers and products must already exist. A corrected file counts as new, so send only the corrected rows, or the good ones are imported twice.

## Deploy (2026-12-08)

- Migration `0012_order_imports.sql` was applied to the deployed `step-12` branches in both Neon projects.
- Deployed as `learn-mcp-step-12`, with its own D1, KV, queues and `BETTER_AUTH_SECRET`.
- Both Neon databases are reached through Worker secrets, because the free plan's 10 Hyperdrive configs are used up.
- Both test companies (shared tier) were seeded with the demo data.

## Automated tests

The full run passed: 283 tests in 24 files.

- **Tenant isolation:** every message carries the tenant envelope, and the consumer writes only if the import belongs to that company and user. Neither company can import into the other (`test/tenancy/cross-tenant.test.ts`).
- **Authority at run time:** when the user is removed or demoted mid-import, the remaining rows are refused and no more orders are written (`test/import-consumer.test.ts`).
- **No duplicates:** the same message twice in one batch, at the same moment, or later (`test/import-consumer.test.ts`).
- **Retries and dead letters:** only the message that failed is retried, and a dead letter's rows are marked failed (`test/import-consumer.test.ts`).

## Client tests (2026-12-08)

Claude and ChatGPT each imported `sample-orders.csv` into a different company. It has 12 rows, six of them deliberately bad.

| | Claude (`claude.png`) | ChatGPT (`chatgpt.png`) |
| --- | --- | --- |
| Imported | 6 | 6 |
| Failed | 6 (rows 3, 5, 7, 9, 11, 12) | 6 (the same rows) |
| Time from queued to finished | 4 seconds | 5 seconds |

The live database agrees: each company went from 167 orders to 173. Both companies sent the same file, and each got its own import.

Retries and the dead-letter queue were tested only by the automated tests, not on the live server.

## Looking ahead: file uploads

Once clients support MCP's File Uploads extension (an experimental draft in November 2026), the CSV would no longer pass through the model:

1. The server gives the client a pre-signed URL to upload the file to Cloudflare R2, under a key starting `org:<orgId>:` taken from the verified token.
2. `bulk_import_orders` takes a reference to that upload instead of CSV text, and checks that it belongs to the caller's company.
3. The queue message carries the R2 key, and a consumer re-checks the company and the user's role, reads the file and splits it into rows.

The 50 KB limit could then rise a lot. The row checks, `import_rows` and the status tool would stay the same.

## Practice questions

Practice: _your answers, e.g. 1 B, 2 D, …_

## Reflection

- **What I learned:** A queue delivers at least once, so the code has to survive a second copy. `saveRows` locks the import with `FOR UPDATE`, `rowsNotDone` skips rows already in `import_rows`, and orders plus `import_rows` go in one `forTenant` transaction. `recordRows` has no `ON CONFLICT` on purpose: a repeat insert fails and takes the orders with it, which is better than a quiet duplicate order.
- **What was hard, and how I got past it:** Deciding what to retry. Retrying every throw would retry a bad CSV row forever, so `handleQueue` retries only unexpected errors, at 30, 60 and 120 seconds, and `max_retries: 3` with a `dead_letter_queue` in `wrangler.jsonc` ends the loop; a malformed message is logged and acked. Bad rows never throw, because `checkRow` returns a fixed sentence from `REASONS`, so they cannot be retried and cannot send CSV text back to the model. The role check sits inside `saveRows`, after the lock, because a user demoted between queueing and running should not keep the admin rights they had when they started. `test/import-consumer.test.ts` covers that demotion and a repeated message.
- **What I will learn next on my own:** File Uploads with R2, so the CSV stops passing through the model (`CSV_LIMITS.maxBytes` is 50,000 for that reason), and how to force a retry and a dead letter on the live server, since only Vitest has exercised those paths.
