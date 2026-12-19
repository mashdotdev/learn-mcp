Live `/mcp` URL: <https://learn-mcp-step-14.mashhoodhussaincr.workers.dev/mcp>

# Step 14 notes: long-running work with Tasks

## What was built

- **`generate_sales_report`** builds a sales report of 1 to 24 full months (12 by default) with the step 13 Workflow. What it returns depends on the client:
  - **A client that declares the Tasks extension** gets an MCP task.
  - **Any other client** gets the same answer as `start_sales_report`: a run ID to check with `get_report_status`.
- **The Tasks methods** (`src/report-tasks.ts`): `tasks/get`, `tasks/update` and `tasks/cancel`, and the `io.modelcontextprotocol/tasks` capability in `server/discover`.
- **Confirming a long report:** a report over 12 months moves to `input_required` with a form that states its size. The Workflow waits for the answer (`step.waitForEvent`, up to 24 hours), then builds the report or cancels it.
- **Cancelling:** `tasks/cancel` terminates the Workflow run and marks the report `cancelled`, with the reason.
- **The TaskStatus widget** (`widgets/src/task-status.tsx`), opened by `get_report_status`. It shows the progress (pages of orders read, the current step, or a wait for confirmation), then the finished report. It polls the app-only tool `get_report_details`, which the model never sees.
- **Migrations:**
  - `0014_report_updated_at.sql` adds an `updated_at` column, which gives a task's `lastUpdatedAt`.
  - `0015_report_length_and_confirmation.sql` adds the report length (`months`), the order count (`orders_found`), and the statuses `awaiting_confirmation` and `cancelled`.
- `start_sales_report`, `get_report_status` and `approve_report` from step 13 are unchanged, and remain the fallback.

## How a task maps to the Workflow

One ID does three jobs: **the task ID is the report ID, which is the Workflow run ID**. It is a random UUID, so it can't be guessed. Nothing is held in the Worker's memory: every `tasks/*` call reads the report row in Neon under row-level security, and asks Cloudflare whether the run is still alive.

| Report | Task |
| --- | --- |
| `queued` or `running` | `working`, with the current step as the status message (for example "reading orders, page 2 of 4") |
| `awaiting_confirmation` | `input_required`, with a form that states the months and the number of orders |
| Built (awaiting approval, published, expired, or refused after saving) | `completed`, with the whole report as the result |
| Refused, or too many orders, before anything was built | `completed` with `isError`, and the reason |
| `cancelled` | `cancelled`, with the reason |
| Run broken, or dead in Cloudflare | `failed` (-32603). Cloudflare's own error text is never shown |

**A task belongs to the person who started it.** `tasks/get`, `tasks/update` and `tasks/cancel` look it up by company (from the verified token) and starter. A colleague's task, another company's task and a made-up ID all get the same "Task not found" error.

**Authority at run time:** a confirmation must come from the company and user who started the report. When it arrives, the Workflow checks again that this user is still a member. A user removed while the report waited gets their report cancelled, with that reason, and it isn't built.

## Design decisions

| Decision | Why |
| --- | --- |
| A task is `completed` once the report is built | Approval is a separate admin action, maybe days later. A task shouldn't sit at `working` until then |
| Over 12 months needs confirmation | A longer report reads more orders, so the user confirms its size first |
| Over 12 months is refused without Tasks and form elicitation | Without them, nobody could answer the question, and the run would wait a day for nothing |
| Wait 24 hours for an answer, then cancel | A run that isn't confirmed shouldn't keep a report open for days |
| No `outputSchema` on `generate_sales_report` | A task reply has no `structuredContent`, so the SDK would reject it |
| The widget opens from `get_report_status`, not `generate_sales_report` | A write never opens a widget by itself (step 9) |
| `@modelcontextprotocol/ext-tasks` is a dev dependency only | The SDK has no Tasks runtime. The package's V2 checks confirm in tests that our replies follow the spec |

## Resources

- **A second Cloudflare account** for steps 14 to 20, because the first account has used all 10 of its free D1 databases. Steps 1 to 13 stay on the first account.
  - The step 14 Workflow is new and lives on the second account. The step 13 Workflow is untouched.
- **Cloudflare (second account):** D1 `learn-mcp-step-14-auth`, KV `learn-mcp-step-14-cache`, queues `learn-mcp-step-14-order-imports` and `-dlq`, and the Workflow `learn-mcp-step-14-generate-sales-report`.
- **Neon:** `step-14` (deployed) and `step-14-dev` in `learn-mcp-2` (shared) and in `learn-mcp-ent-retailer` (enterprise).
- **No Hyperdrive:** as in steps 12 and 13, the Worker reaches both databases through Worker secrets.

## Deploy (2026-12-09)

- Migrations 0014 and 0015 were applied to the deployed `step-14` branches in both Neon projects.
- Deployed as `learn-mcp-step-14`, with its own `BETTER_AUTH_SECRET` and new connector passwords for both databases.
- Both test companies (shared tier) were seeded with the demo data: 167 orders each.

## Automated tests

The full run passed: 341 tests in 27 files.

- **Tasks:**
  - `server/discover` lists the extension.
  - A Tasks client gets a task that follows the spec, and a client without Tasks gets the plain reply.
  - Every report state maps to the right task status.
  - Calls without the capability get -32021; unknown and expired tasks get -32602.
- **Confirming:**
  - An 18-month report waits at `input_required` and is built after a "yes" sent with `tasks/update`.
  - A "no", no answer within 24 hours, and an answer from the wrong user each cancel it, with the reason.
- **Removed while waiting:** the user who started a report is removed while it waits for confirmation. The report is cancelled, whether a "yes" or nothing arrives.
- **Cancelling:**
  - `tasks/cancel` terminates the real Workflow run, both while it waits and while it reads orders (held on page 1). No report is saved.
  - A late "yes" or a second cancel changes nothing.
  - A finished task stays finished.
- **Tenant isolation** (`test/tenancy/cross-tenant.test.ts`):
  - Each company starts a live run, one in the shared database and one in the enterprise database.
  - The other company's task ID gets exactly the answer a made-up ID gets, from `tasks/get`, `tasks/update`, `tasks/cancel`, `get_report_details` and `get_report_status`.
  - Its run stays alive and waiting. Each starter can then cancel their own.
- **The widget:** `get_report_details` gives progress in pages and then the whole report, under the same visibility rules as `get_report_status`. It is visible to the widget only, never to the model.

## Client support for Tasks

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 2026-12-09) lists **no Tasks support** for Claude (web), Claude Desktop or ChatGPT. Both clients therefore took the fallback path:
- `generate_sales_report` answered with a run ID.
- Progress and the result came through `get_report_status` and the TaskStatus card.

The task-only features (the size confirmation, `tasks/update` and `tasks/cancel`) are tested by the automated tests above. They can't be tried in these clients until the clients support Tasks. In either client, a report over 12 months is refused with "Nothing was started", by design.

## Client tests (2026-12-09)

Each client started a 12-month report, watched it in the TaskStatus card, retrieved it and published it, in a different company.

| | Claude (`claude.png`) | ChatGPT (`chatgpt.png`) |
| --- | --- | --- |
| Company | Mashhood's company | Mashal's company |
| Run ID | `d43c2dc0-…` | `2306038c-…` |
| Period | 2025-12-01 to 2026-11-30 (12 months) | 2025-12-01 to 2026-11-30 (12 months) |
| Orders, revenue | 167, 25,172.40 | 167, 25,172.40 |
| From start to built | about 6 seconds | about 16 seconds |
| Built to published | about 7 minutes | about 4 minutes |
| Ended | published | published |

Both reports gave the same figures, as they should from the same demo data: best month April 2026 (2,652.85), top product Arabica Coffee Beans 1kg, top customer Hilltop Market.

**What I noticed:**
- **The card showed the finished report each time.** On the demo data a report has one page and builds in seconds, so the card never showed the progress bar in either client.
- **ChatGPT's text ran behind the card.** Its first reply said "Current status: Reading sales orders" while the card beside it already showed the built report. The card checks the server itself, so it was the up-to-date view.
- **Claude made extra calls.** It called `get_report_status` twice and `get_sales_summary` once for the first request, even though the description says not to call it again only to watch progress.

## Practice questions

Practice: _your answers, e.g. 1 B, 2 D, …_

## Reflection

- **What I learned:** One ID does three jobs: the task ID is the report ID and the Workflow run ID, so `tasks/get`, `tasks/update` and `tasks/cancel` keep nothing in Worker memory; each call reads the report row in Neon and asks Cloudflare whether the run is still alive. That mapping gives the statuses (report state to `working`, `input_required`, `completed`, `cancelled` or `failed`), and the ownership rule: a colleague's task, another company's task and a made-up ID all get the same "Task not found", because the ID comes from the client and proves nothing.
- **What was hard, and how I got past it:** The SDK has no Tasks runtime and the client support matrix showed no Tasks support in Claude or ChatGPT, so the over-12-month confirmation form and `tasks/cancel` are proven only by automated tests. I wrote the `tasks/*` wire format myself and used `@modelcontextprotocol/ext-tasks` as a test-only dependency to check the replies. `generate_sales_report` has no `outputSchema` because a task reply carries no `structuredContent`. Both clients took the fallback (a run ID plus the TaskStatus widget). ChatGPT's text lagged behind the card and Claude polled more than the description asked; the card asks the server directly, so it showed the current state. I also moved steps 14 to 20 to a second Cloudflare account because the first had used all 10 free D1 databases.
- **What I will learn next on my own:** How a Tasks-supporting client handles `input_required` and sends `tasks/update`, from the MCP Tasks spec and the client support matrix, so I can test the confirmation and cancel paths in a real client once support ships.
