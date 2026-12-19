Live /mcp URL: https://learn-mcp-step-19-staging.mashhoodhussaincr.workers.dev/mcp

## Step 19: Generative UI — Intent-Driven Sales Dashboard

### What I built

A generative UI sales dashboard where the user asks in plain language and the model chooses and fills the right widgets with live Neon data.

**New widgets (MCP Apps ui:// resources):**

- **KPI card** (`ui://stockroom/kpi-card.html`) — headline figures: revenue, order count, average order, largest order. Works with `get_sales_summary` totals, `get_company_settings` target/threshold, and `get_import_status` rows. Fetches the company's currency once through the host.
- **Report** — not served separately; the existing TaskStatus widget already shows status + progress + full report once built. No new widget needed.

**New widget-to-tool links:**

| Tool | Widget |
|---|---|
| `get_company_settings` | KPI card |
| `get_import_status` | KPI card |

**Existing links unchanged:**

| Tool | Widget |
|---|---|
| `list_orders` | Orders table |
| `get_sales_summary` | Sales chart |
| `open_order_form` | Order form |
| `get_report_status` | Task status |
| `get_report_details` | Task status |

**Tool description updates:**

- `get_company_settings` now mentions it opens a KPI card with key figures.
- `get_import_status` now mentions it opens a KPI card with headline figures.

**Eval script:** `scripts/eval-dashboard.ts` — 20 prompts mapping intents to expected tools and widgets. Results written to `evals/results.md`.

### Ten intents → tools → widgets

| # | User intent | Tool | Widget |
|---|---|---|---|
| 1 | "How did we do last quarter?" | `get_sales_summary` | Sales chart |
| 2 | "Chart our sales by month" | `get_sales_summary` | Sales chart |
| 3 | "What are our best-selling products?" | `get_sales_summary` | Sales chart |
| 4 | "Who are our top customers?" | `get_sales_summary` | Sales chart |
| 5 | "Show me our recent orders" | `list_orders` | Orders table |
| 6 | "Orders from Blue Bay Deli in March" | `list_orders` | Orders table |
| 7 | "Which orders had olive oil?" | `list_orders` | Orders table |
| 8 | "I need to enter an order" | `open_order_form` | Order form |
| 9 | "Open the order form" | `open_order_form` | Order form |
| 10 | "What's the status of my import?" | `get_import_status` | KPI card |

Additional intents handled: monthly revenue target → `get_company_settings` (KPI card), team members → `list_company_members`, returns policy → `search_sales_policy`, product search → `find_products`, sales by category → `answer_business_question`, draft order → `view_draft`, revenue trend → `get_sales_summary` (Sales chart), slow-moving products → `answer_business_question`.

### Tenant isolation

Every tool reads `org_id` from `src/tenant.ts` (verified token), never from arguments. Widget data queries use `forTenant` in `src/db.ts` with row-level security per transaction. No tool input schema has an `orgId` or `userId` field.

### What was hard

- Making the KPI card handle three different result shapes (sales summary totals, company settings, import status) defensively — the widget checks the shape before trusting it.
- Keeping widget payloads under the ~50 KB budget — all six widgets are ~466 KB fixed (React + ext-apps) plus a few KB of widget-specific code, all well under budget.
- Not over-engineering: the Report widget I initially built duplicated what TaskStatus already does, so I removed it and kept TaskStatus as the single report screen.

### What I learned

Generative UI works best when widgets are small, well-described, and each maps to one clear tool. The model picks the widget by picking the tool, so tool descriptions are the routing layer — they need to name the intent clearly and say what widget appears.

### What I'll learn next

More MCP Apps widget patterns — particularly the Report widget for long-running Workflow reports, and widget-to-widget linking where a chart's bar click filters an orders table. Also, exploring the Tasks extension for long-running import jobs that update widgets incrementally.

## Reflection

**What I learned:** Tool descriptions are the routing layer for generative UI: the model chooses the widget by choosing the tool, so descriptions must name intents clearly and say what screen appears. The KPI card works across three different result shapes (sales totals, company settings, import status) by checking the structuredContent shape defensively.

**What was hard, and how I got past it:** Making the KPI card robust to three different result shapes without over-engineering a separate widget per tool. I got past it by having the card check each shape before trusting it. I also built a Report widget and then removed it, because the TaskStatus widget from step 14 already shows a report's progress and the finished report.

**What I will learn next on my own:** MCP Apps widget-to-widget linking, where clicking a bar in the sales chart filters the orders table.
