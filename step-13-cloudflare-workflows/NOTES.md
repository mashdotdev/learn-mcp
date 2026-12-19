Live `/mcp` URL: <https://learn-mcp-step-13.mashrtx7.workers.dev/mcp>

# Step 13 notes: durable jobs with Cloudflare Workflows

## What was built

- **The `generate_sales_report` Workflow** (`src/report-workflow.ts`): builds a company's report on 12 full months of sales in saved steps, then waits for an admin to approve it before publishing.
- **`start_sales_report`** (any member): records the report and starts the Workflow, then answers at once with the run ID.
- **`get_report_status`**: the status, the step the Workflow is on, any error and, once the report is saved, a short summary (orders, revenue, best month, top 5 products and customers).
- **`approve_report`** (admins only): sends the approval event that the Workflow waits for.
- **Migration `0013_sales_reports.sql`**: a `reports` table with row-level security. It is the lasting record, because Cloudflare forgets a finished run after 3 days on the free plan.

## The Workflow's steps

| Step | What it does | Why running it twice does no harm |
| --- | --- | --- |
| `prepare` | Marks the report running, counts the period's orders and fixes the highest order ID | Nothing else has used its answer yet |
| `read orders page N` | Totals up to 500 whole orders in SQL, as IDs and cents | It reads the same order IDs again, and sets progress to N instead of adding to it |
| `compute totals` | Adds the pages together and keeps the top 20 products and customers | It only does arithmetic on saved results |
| `save report` | Checks the starter is still a member, looks up names and saves the report as `awaiting_approval` | It changes the report only while it is `running` |
| `wait for approval` | `step.waitForEvent`, for up to 3 days | It only waits |
| `publish report` | Checks the approver is still an admin and the starter still a member, then publishes or refuses | It changes the report only while it is `awaiting_approval` |

Two more endings: `expire report` if nobody approves in 3 days, and `record failure` if a step runs out of tries.

**While it waits,** the run sleeps. It uses no CPU and holds no database connection, and it doesn't count towards the free plan's 100 runs at a time. Cloudflare keeps the finished steps' results, so a redeploy doesn't lose them. The approval event wakes the run, and it carries on from `publish report` without reading any orders again.

## Design decisions

| Decision | Why |
| --- | --- |
| A report covers 12 full months, ending with last month unless the user chooses | Every month in it is complete |
| Any member can start a report; only an admin can approve one, including their own | A one-person company isn't stuck |
| Before publishing, only the starter and admins see a report; after, the whole company does | An admin must read a report to approve it |
| The report ID is also the run ID | Cloudflare refuses to start the same run twice |
| The Workflow's state holds IDs and cents, never customer names | Cloudflare keeps step results in the run's history |
| Database errors are reduced to their code before they reach that history | Error text can quote a row |
| At most 10,000 orders (20 pages of 500) | The free plan allows 10 ms of CPU a step and 50 subrequests a run |
| One unfinished report per person and period | Asking twice returns the same run |

**Authority at run time:** the run's parameters carry only the tenant envelope (company, user, request). No role or database is stored in them. Each step looks up the company's database when it runs. Right before saving and right before publishing, it reads the starter's and approver's membership and role from D1 again.

## Resources

- **Neon:** the shared database is in a new free project, `learn-mcp-2`, because `learn-mcp` had reached the free plan's 10 branches. It has branches `step-13` (deployed) and `step-13-dev`, with all 13 migrations applied. The enterprise project `learn-mcp-ent-retailer` has `step-13` (from `step-12`) and `step-13-dev`.
- **Cloudflare:** D1 `learn-mcp-step-13-auth`, KV `learn-mcp-step-13-cache`, queues `learn-mcp-step-13-order-imports` and `-dlq`, and the Workflow `learn-mcp-step-13-generate-sales-report`.
- **No Hyperdrive:** as in step 12, the Worker reaches both databases through the secrets `HYPERDRIVE_URL` and `HYPERDRIVE_ENT_RETAILER_URL`, because the free plan's 10 Hyperdrive configs are used up.
- This step took the account's last free D1 database (10 of 10), so step 14 will need a decision first.

## Deploy (2026-12-09)

- Migration `0013_sales_reports.sql` was applied to the deployed `step-13` branches in both Neon projects.
- Deployed as `learn-mcp-step-13`, with its own `BETTER_AUTH_SECRET` and new connector passwords for both databases.
- Both test companies (shared tier) were seeded with the demo data: 167 orders each.

## Automated tests

The full run passed: 309 tests in 26 files.

- **The numbers:** a report over two pages matches `get_sales_summary` for the same period.
- **Retries:** a failure in each step is retried and counts nothing twice. A step that never works marks the report `failed`. Too many orders fails at once, without retrying.
- **Authority at run time:** the approver is demoted between approving and publishing, and the report is refused, not published. The same happens if the approver or the starter is removed. A starter removed before saving gets a refused report.
- **Expiry:** with no approval, the report expires.
- **Tenant isolation:** each company builds a real report, one in the shared database and one in the enterprise database, with the other's IDs smuggled into the arguments. Each report holds only its own company's sales and is saved only in its own database. Another company's run ID gets the same answer as one that doesn't exist, even for an admin, and the Workflow is never asked about it (`test/tenancy/cross-tenant.test.ts`).
- **Only admins approve,** and only a report that is waiting for approval. Each new write tool is rate limited.

## Client tests (2026-12-09)

Each client started a report, checked it until it was built, and approved it, in a different company.

| | Claude (`claude.png`) | ChatGPT (`chatgpt.png`) |
| --- | --- | --- |
| Company | Mashhood's company | Mashal's company |
| Run ID | `2eae8cd5-…` | `f3198c8d-…` |
| Period | 2025-12-01 to 2026-11-30 | 2025-12-01 to 2026-11-30 |
| Orders, revenue | 167, 25,172.40 | 167, 25,172.40 |
| From start to saved | about 2 seconds | about 13 seconds |
| Waiting for approval | about 2.5 minutes | about 1.5 minutes |
| Ended | published | published |

Both reports gave the same figures, as they should from the same demo data: best month April 2026 (2,652.85), top product Arabica Coffee Beans 1kg, top customer Hilltop Market.

ChatGPT's run was the first on the new deployment, and each database step took about 4 seconds instead of under 1. This was most likely Neon waking the branch's compute.

In the Cloudflare dashboard, both runs show every step succeeding on its first attempt. The approval event in each holds the approving admin's user ID.

Retries were tested only by the automated tests, not on the live server.

## Practice questions

Practice: _your answers, e.g. 1 B, 2 D, …_

## Reflection

- **What I learned:** A Workflow can wait days for an approval without using CPU, but its run history outlives the request, so every step has to be safe to repeat and the state I save has to keep customer names out. Authority also has to be checked again at run time: in the tests an approver is demoted after approving, and the report is refused because the role from the start request is stale by then.
- **What was hard, and how I got past it:** The free plan limits set the shape of this step: 10 ms of CPU per step, 50 subrequests per run and 10 Neon branches. I capped a report at 10,000 orders, moved the shared database to a new Neon project (`learn-mcp-2`), and used the account's last D1 database. ChatGPT's first run took about 4 seconds per step, most likely Neon waking up, while Claude's took about 2 seconds in total.
- **What I will learn next on my own:** How Neon wakes a branch and how to avoid cold starts on the first run, and how to budget Cloudflare limits before a step uses the last of one.
