# Manual Test Plan: Stockroom MCP Server on claude.ai, Claude Desktop and ChatGPT

Run this checklist against your **deployed production** Worker (`learn-mcp-step-18-production`)
in each target client: **claude.ai** (primary), **Claude Desktop** (primary), and **ChatGPT**
(custom MCP server). Copy this file once per client, tick each box as you go, and record
results in `NOTES.md` (see the submission checklist).

> A tick means: the tool/widget behaved as expected in that client. A cross means: it
> failed, behaved differently, or the client never offered it. Record differences between
> clients — that is the point of cross-client testing.

---

## 0. Before you start (all clients)

- [ ] You are logged into your own Cloudflare account and have the production `/mcp` URL
- [ ] The production Worker is deployed (`npm run deploy:production` or the GitHub production gate)
- [ ] You have connected the Stockroom MCP connector in the client using the production URL
- [ ] The connection token was issued for the production URL (not a `workers.dev` staging URL)
- [ ] Your test company has demo sales data (run `npm run db:seed` against the production branch if not)
- [ ] You know which role your test user has (admin or member) — admin-only tools are marked below

---

## 1. Connection and authentication (all clients)

- [ ] The connector appears in the client's connector list as "Stockroom" (`learn-mcp-step-18`)
- [ ] The OAuth flow completes: you are redirected to Better Auth, sign in, and authorize
- [ ] The token is bound to the production URL — reconnecting with a staging URL fails
- [ ] `tools/list` returns 27 tools the model can call (see section 2), none missing or renamed. The server registers 28: `get_report_details` is for the task-status widget only (`visibility: ["app"]`), so the model never sees it
- [ ] `resources/list` returns the expected resources (skills, policies, etc.)

---

## 2. Tools (28 registered, 27 visible to the model — test each in every client)

### Company and people (read-only)

| # | Tool | Role | What to verify |
|---|------|------|----------------|
| 2.1 | `list_my_companies` | any | Returns all companies you belong to, marks the current one, role shown per company |
| 2.2 | `list_company_members` | admin | Lists members of your company with name, email, role, joined date |
| 2.2b | `list_company_members` | member | Returns a 403 permission error (not a crash) |
| 2.3 | `get_company_settings` | any | Returns company settings including currency name |

### Company administration (admin only)

| # | Tool | What to verify |
|---|------|----------------|
| 2.4 | `update_company_settings` | Updates a setting; read it back with `get_company_settings` to confirm |
| 2.5 | `update_company_playbook` | Updates the playbook; confirm via `search_sales_policy` afterwards |
| 2.6 | `invite_member` | Creates an invite; the invited email cannot sign in until they accept |
| 2.6b | `invite_member` | member → returns 403 |
| 2.7 | `remove_member` | Removes a member; they no longer appear in `list_company_members` |
| 2.7b | `remove_member` | member → returns 403 |

### Schema and introspection

| # | Tool | What to verify |
|---|------|----------------|
| 2.8 | `describe_schema` | Returns the normalized sales schema (tables, columns, relationships) |

### Sales data (read)

| # | Tool | What to verify |
|---|------|----------------|
| 2.9 | `answer_business_question` | Ask a question like "what were total sales in March?"; returns an answer with data |
| 2.10 | `find_products` | Returns products with name, price, currency |
| 2.11 | `search_sales_policy` | Searches policy documents; returns matching passages with citations |
| 2.12 | `list_recent_events` | Returns recent company events (order created, report generated, etc.) |
| 2.12b | `list_orders` | Lists individual orders, newest first, one page at a time; shows the **orders-table** widget |
| 2.12c | `get_sales_summary` | Totals and revenue per month, product or customer for a period; shows the **sales-chart** widget |

### Orders (create = destructive)

| # | Tool | What to verify |
|---|------|----------------|
| 2.13 | `create_order` | Creates an order; appears in subsequent `find_products`/`list_recent_events` |
| 2.13b | `create_order` | Confirmation elicited first (form mode or URL mode) — the model asks before creating |
| 2.13c | `open_order_form` | Shows the **order-form** widget; the user picks a customer, adds lines and records the order with the form button |

### Drafts (per-user Durable Object state)

| # | Tool | What to verify |
|---|------|----------------|
| 2.14 | `add_to_draft` | Adds an item to your draft order |
| 2.15 | `view_draft` | Shows the draft with the item you just added |
| 2.16 | `clear_draft` | Empties the draft; `view_draft` shows nothing |
| 2.17 | `submit_draft` | Submits the draft as an order; draft is cleared afterwards |

### Bulk import

| # | Tool | What to verify |
|---|------|----------------|
| 2.18 | `bulk_import_orders` | Accepts a CSV; returns an import ID and status |
| 2.19 | `get_import_status` | Returns the import's progress and any failed rows |

### Sales reports (Durable Object + Workflow)

| # | Tool | What to verify |
|---|------|----------------|
| 2.20 | `start_sales_report` | Starts a 12-month report (Workflow run); returns a run ID; for clients without MCP Tasks |
| 2.21 | `generate_sales_report` | The same report for 1 to 24 months, as an MCP Task where the client supports Tasks |
| 2.21b | `get_report_status` | Status, current step and, once built, a short summary; shows the **task-status** widget |
| 2.21c | `get_report_details` | App-only (not visible to the model): the task-status widget calls it for progress and the full report |
| 2.22 | `approve_report` | Admin only: publishes a finished report to the company; the model shows the summary and asks first |

### Policy documents

| # | Tool | What to verify |
|---|------|----------------|
| 2.23 | `add_policy_document` | Adds a policy; confirm via `search_sales_policy` |

---

## 3. Widgets (4 total — test each in every client)

Widgets are `ui://` resources returned as part of tool results. The client decides whether to render them inline or as a link.

| # | Widget | Tool that returns it | What to verify |
|---|--------|---------------------|----------------|
| 3.1 | `order-form` | `open_order_form` | Shows an order form you can fill in; submitting it creates an order |
| 3.2 | `orders-table` | `list_orders` | Shows orders in a table; sortable/filterable if the client supports it |
| 3.3 | `sales-chart` | `get_sales_summary` | Shows a chart (bar/line) of sales data; axes and labels legible |
| 3.4 | `task-status` | `get_report_status` (it calls `get_report_details` itself) | Shows report generation status (pending, complete, failed) |

**Widget checks per client:**
- [ ] claude.ai: widget renders inline in the conversation
- [ ] Claude Desktop: widget renders inline or opens in a webview
- [ ] ChatGPT: widget renders as a card or opens in an iframe

---

## 4. Client-specific checks

### claude.ai

- [ ] The connector appears in Settings → Connections
- [ ] Tool descriptions are shown when the model considers calling a tool
- [ ] Widgets render inline below the model's message
- [ ] Elicitation (confirmation) appears as a form dialog you can accept/decline
- [ ] Reconnecting with a new token (e.g. after a custom domain is added) works

### Claude Desktop

- [ ] The connector appears in Settings → Connectors
- [ ] Tool results appear in the conversation
- [ ] Widgets render inline or as a clickable card
- [ ] Elicitation appears as a confirmation dialog

### ChatGPT (custom MCP server)

- [ ] You added the server via Settings → Connected MCP servers → "Add new"
- [ ] The server URL is `https://learn-mcp-step-18-production.mashhoodhussaincr.workers.dev/mcp`
- [ ] Tools appear in the model's tool picker
- [ ] Widgets render as cards or iframes (ChatGPT may not render all widget types)
- [ ] Tools the client never chooses are noted (this is expected — ChatGPT's tool selection differs from Claude)

---

## 5. Cross-client comparison

After testing in all three clients, record:

- [ ] Any tool that works in Claude but is never chosen in ChatGPT (and vice versa)
- [ ] Any widget that renders in one client but not another
- [ ] Any elicitation flow that differs between clients
- [ ] Any error message that differs between clients

---

## 6. Pass / fail criteria

A tool passes when:
- It is offered by the client's model for an appropriate prompt
- It returns the expected structured result (not an opaque error)
- Read-only tools do not modify data
- Destructive tools elicit confirmation before acting
- Admin-only tools return 403 for non-admin users

A widget passes when:
- It is returned by its parent tool
- The client displays it (inline, card, or iframe) without breaking the conversation

**The step passes when every tool and widget passes in claude.ai or Claude Desktop, and every difference in ChatGPT is recorded and understood.**

---

## 7. How to run it (walkthrough)

1. **Deploy production.** Run `npm run deploy:production` (or approve the GitHub production deployment). Note the `/mcp` URL.
2. **Connect in each client.** In claude.ai: Settings → Connections → Add connector → paste the `/mcp` URL → OAuth sign in. Repeat in Claude Desktop and ChatGPT.
3. **Work through section 1** (connection/auth) in each client.
4. **Work through section 2** (tools) in each client. For each tool, craft a natural-language prompt that should cause the model to choose it, then verify the result matches the "What to verify" column. Mark the box.
5. **Work through section 3** (widgets) in each client. Trigger the parent tool, then check the widget renders.
6. **Work through section 4** (client-specific checks) — note anything that only happens in one client.
7. **Work through section 5** — write down cross-client differences.
8. **Record results.** Save a copy of this checklist per client as `claude.md`, `claude-desktop.md`, `chatgpt.md` in this step's folder (or paste the ticked boxes into `NOTES.md`). Take screenshots as `claude.png` and `chatgpt.png` for the submission checklist.

---

## 8. Sign-off

| Client | Tester | Date | All tools pass? | All widgets pass? | Notes |
|--------|--------|------|-----------------|-------------------|-------|
| claude.ai | | | ☐ | ☐ | |
| Claude Desktop | | | ☐ | ☐ | |
| ChatGPT | | | ☐ | ☐ | |
