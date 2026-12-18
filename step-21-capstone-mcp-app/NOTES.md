Live `/mcp` URL: _(added after the first production deploy)_

# Step 21 notes: Stockroom Inventory

**Stockroom Inventory** is Stockroom's next product: an AI-native inventory and
purchasing app for the same small distributors and retailers that use the
sales assistant. Their staff run the stockroom by asking Claude or ChatGPT:
"what's running low?", "order more from Harbor Supply", "the delivery for
PO 12 just arrived". The right screen appears in the chat. Managers approve
larger purchase orders, and the app chases late deliveries for them.

What the client needs (from the design interview):

- **Purchasing with approval.** A purchase order (PO) at or above a
  per-company amount waits for a manager. Smaller POs go straight to the
  supplier. A threshold of 0 means every PO needs approval.
- **Delivery chase.** Once a PO is sent, the app waits until the expected
  delivery date. If nothing has arrived by then, it marks the PO overdue and
  reminds every 2 days. After 14 days it stops and flags the PO for the
  manager. An approval request that waits more than 3 days expires.
- **Spreadsheet imports.** Suppliers send price lists, and staff do stock
  counts, as CSV files of hundreds to thousands of rows. Only managers import.
- **A weekly reorder review**, done the same way every week, following each
  company's own rules.
- **Self-serve sales.** Many small companies sign up and pay by card, with
  usage limits per plan.
- **One stockroom per company.** There are no multiple locations or transfers.

## 1. Tenants and roles

- A **tenant** is a company: a Better Auth organization. The company comes
  only from the verified token, chosen when the user connects. No tool takes
  a company or user ID.
- The tenant module is reused unchanged: `resolveTenant`, `tenantKey`,
  `tenantObjectName` and `tenantEnvelope` in `src/tenant.ts`, and `forTenant`
  in `src/db.ts`. Membership and role are re-checked against D1 on every
  request, so removing or demoting someone takes effect on their next call.
- **Two roles: manager and staff.** The person who creates a company is its
  manager (`creatorRole: "manager"`). These replace step 20's admin and member
  in the organization plugin config in `src/auth.ts`.

| Action | staff | manager |
|---|---|---|
| View stock, products, suppliers, POs and the dashboard | ✓ | ✓ |
| Record a stock movement (sale, return, damage, adjustment) | ✓ | ✓ |
| Create a PO (reorder form) | ✓ | ✓ |
| Receive a delivery | ✓ | ✓ |
| Approve or reject a PO; cancel a PO | — | ✓ |
| Add or edit products and suppliers; CSV imports | — | ✓ |
| Members, settings, playbook, plan and upgrade | — | ✓ |

- **Authority at run time.** Background work can run long after the request
  that started it. The PO Workflow re-checks the approver's current
  membership and role right before it sends a PO. If the approver has been
  removed or demoted, it stops and records the reason. The import consumer
  re-checks the importer in the same way before writing.

## 2. Neon tables

There is one shared tier: shared tables with row-level security. Every table
starts with `org_id` and uses composite foreign keys `(org_id, …)`, so a row
can never point at another company's row. RLS is **forced** on every table,
with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, and
the company is set per transaction by `forTenant`. The connector role
`stockroom_app` has no `BYPASSRLS` and only the grants it needs. The Worker
reaches Neon through the same secrets as step 20 (`HYPERDRIVE_URL`).

The schema is normalized to 3NF.

| Table | Key columns | Notes |
|---|---|---|
| `company_settings` | org_id (PK), currency, approval_threshold ≥ 0, default_lead_time_days, next_po_number | read straight from Neon, no KV cache |
| `suppliers` | supplier_id, name (unique per company, case-insensitive), email, phone, lead_time_days, payment_terms, notes, active | notes are untrusted text |
| `products` | product_id, sku (unique per company), name, unit, category, reorder_point ≥ 0, reorder_qty > 0, preferred_supplier_id → suppliers, active | |
| `supplier_products` | PK (org_id, supplier_id, product_id), supplier_sku, unit_cost, min_order_qty, updated_at | each supplier's price list; written by the CSV import |
| `stock_movements` | movement_id, product_id, quantity ≠ 0 (signed), reason (receive, sale, return, damage, adjustment, count), po_id?, import_id?, note, created_by, created_at, request_id (unique per company) | append-only: the connector may only INSERT and SELECT |
| view `stock_on_hand` | org_id, product_id, SUM(quantity) | on-hand stock is derived, not stored |
| `purchase_orders` | po_id, po_number (per company), supplier_id, status, created_by, approved_by, approved_at, sent_at, expected_by, reminder_count, last_reminded_at, flagged_at, note, request_id | status is one of awaiting_approval, approved, sent, partially_received, received, rejected, cancelled, expired; "overdue" is derived (`expected_by` has passed and the PO isn't received) |
| `purchase_order_lines` | PK (org_id, po_id, line_no), product_id (unique per PO), quantity_ordered > 0, unit_cost, quantity_received from 0 to ordered | |
| `imports`, `import_row_errors` | import_id, kind (price_list, stock_count), supplier_id?, created_by, status, row counts; row_no, error | step 12's pattern |
| `company_playbook` | org_id (PK), rules (reorder rules, approvers, weekly budget) | feeds the per-company skill |
| `audit_log`, billing tables | as in steps 16 and 20 | |

Why on-hand stock is a view: storing it beside the movements would keep the
same fact twice, and the two could disagree. To stop two movements written at
the same moment from taking stock below zero, the transaction that writes a
movement first locks the product's row (`SELECT … FOR UPDATE`).

The migrations start a new series in `db/migrations/`, replacing the sales
series. Two sample companies are seeded: **Harbor Hardware** and **Green
Basket Grocers**.

## 3. Tools

Every input and output is a Zod 4 `z.object` schema with required fields,
enums and length limits. Every tool returns structured content and a short
text summary, and its errors say how to recover. Every lookup by PO number,
SKU or name happens inside the caller's company only, and a row from another
company is reported as "not found".

Annotations: **RO** = `readOnlyHint: true, idempotentHint: true`.
**W** = a write with `destructiveHint: false`. **D** = `destructiveHint: true`.
Every tool is `openWorldHint: false`.

| Tool | Who | Hints | Widget | What it does |
|---|---|---|---|---|
| `list_my_companies` | anyone | RO | — | the company and my role in it |
| `list_stock` | anyone | RO | **stock-table** | search, category, low_only, cursor and limit (1 to 50) |
| `get_product` | anyone | RO | — | on hand, reorder point, supplier costs, last 10 movements |
| `list_suppliers` | anyone | RO | — | paginated |
| `list_purchase_orders` | anyone | RO | — | filter by status (awaiting_approval for what waits), supplier, overdue_only, open_only |
| `get_purchase_order` | anyone | RO | **po-card** | lines, received against ordered, chase status |
| `get_inventory_dashboard` | anyone | RO | **kpi-dashboard** | stock value at cost, items below reorder point, open POs by status, overdue, awaiting approval |
| `open_reorder_form` | anyone | RO | **reorder-form** | prefilled from low stock: preferred supplier, reorder quantity, cost |
| `record_stock_movement` | staff, manager | W, idempotent by request_id | — | refuses a movement that would take stock below zero |
| `create_purchase_order` | staff, manager | W, idempotent by request_id | po-card | prices come from `supplier_products`; starts the PO Workflow |
| `receive_delivery` | staff, manager | W, idempotent by request_id | po-card | writes "receive" movements and tells the Workflow |
| `approve_purchase_order` | manager | D, idempotent | po-card | approve or reject; asks the user to type the PO number, because it spends money (or closes the order for good) |
| `cancel_purchase_order` | manager | D | — | asks to confirm; ends the Workflow |
| `add_product`, `add_supplier` | manager | W | — | |
| `update_product`, `update_supplier` | manager | D | — | asks to confirm, showing before and after |
| `set_supplier_price` | manager | D, idempotent | — | adds or replaces one supplier's price for one product; asks to confirm only when it replaces one |
| `import_csv` | manager | W | — | kind = price_list or stock_count; queues the work; size-limited |
| `get_import_status` | anyone | RO | — | progress, and the failed rows with reasons |
| `list_company_members` | anyone | RO | — | as before |
| `invite_member` | manager | W | — | as before |
| `remove_member` | manager | D | — | asks to confirm; as before |
| `get_company_settings` | anyone | RO | — | threshold, currency, lead time |
| `update_company_settings` | manager | D | — | |
| `get_reorder_review_guide` | anyone | RO | — | the Skills fallback (section 6) |
| `update_company_playbook` | manager | D | — | as in step 10 |
| `get_my_plan` | anyone | RO | plan-usage | the plan and this month's usage |
| `upgrade_plan` | manager | W | — | Stripe checkout opened through a URL-mode elicitation, outside the chat |

**Confirmations.** These use step 16's pattern in `src/confirm.ts`: an
elicitation with a `requestState` sealed by HMAC and bound to the company,
user, tool, arguments and an expiry, plus a plain two-call fallback for
clients without elicitation.

**Untrusted text.** Supplier notes, PO notes, product names and CSV cells are
quoted and marked as data with `src/untrusted.ts`, and an injection test
covers them.

### What prompt 4 built, and where it differs from the plan above

Built: migration `0005_inventory.sql` (the six tables and the
`stock_on_hand` view), `src/inventory.ts`, `src/purchase-orders.ts`,
`src/cursor.ts`, and the 15 tools from `list_stock` to `set_supplier_price`.
The dashboard, the reorder form and the widgets come in prompt 5, and the
imports, Workflow and skill in prompt 6.

- **`set_supplier_price` is new.** Purchase orders are priced from
  `supplier_products`, and the CSV price-list import waits for prompt 6, so a
  manager needs a way to set one price now. It is also the fix for one wrong
  price, where an import would be too much.
- **`approve_purchase_order` is marked destructive.** Approving spends money
  and rejecting closes the order for good, so hosts should ask too. The user
  confirms by typing the PO number.
- **Purchase-order statuses before the Workflow.** An order below the
  threshold is marked `sent` when it is created, and approving an order
  marks it `sent` at once, with `expected_by` = today + the supplier's lead
  time (or the company default). `approved` and `expired` are in the schema
  for prompt 6's Workflow and aren't used yet. Overdue is worked out, not
  stored: sent, past `expected_by`, not fully received.
- **Stockroom sends no email.** "Sent" means final and with the supplier; the
  reply tells the user to send it themselves (the Workflow's reminders come
  in prompt 6).
- **Every everyday write takes a `request_id`.** A retry with the same key
  returns the first result (`replayed: true`) instead of selling, ordering or
  receiving twice. The same key for a different action is refused.
- **Stock rules.** Sale and damage take stock out, return puts it back, an
  adjustment is a signed correction, and a count sets the level (the
  movement stored is the difference). Nothing may take stock below zero, and
  a delivery can't be more than what is still outstanding on the order.
- **PO numbers are per company and accepted loosely** ("PO-0012", "po 12",
  "12"). They come from `company_settings.next_po_number` under a row lock,
  so two orders made at once never share a number.
- **Confirmations never show stored text.** Their summaries use the SKU, the
  PO number, counts and amounts, and the new values the user just gave,
  never a stored name or note that could carry an injected instruction.
- **Sample data.** `npm run db:seed -- --email you@example.com --sample harbor
  --local` (or `--sample green`, `--remote`, `--env production`) fills your own
  company with Harbor Hardware's or Green Basket Grocers' inventory: three
  suppliers, ten products (some low), prices, sales, and four orders
  (received, overdue, awaiting approval, on time). The tests seed the same
  data into their test companies.
- **Search by meaning** was left out (section 7), so there is no pgvector
  table or retrieval question set.

**Proof.** `test/inventory.test.ts` covers each tool's behaviour.
`test/tenancy/cross-tenant.test.ts` seeds company A with Harbor Hardware and
B with Green Basket Grocers. It runs every tool both ways with the other
company's IDs smuggled into the arguments, and tries the other company's
SKUs, supplier names and PO numbers (both have a PO-0001). It replays a
confirmation for a PO number both companies have, reuses a list cursor, runs
queries with no WHERE over every table and the view, and forges writes. A
hash of the other company's inventory rows must not change.

## 4. Widgets (the "Screens in the chat" row)

All four are React MCP Apps widgets, bundled into self-contained
`ui://stockroom/…` resources. They follow the host's theme and keep their
payloads small.

- **stock-table**, adapted from `orders-table`: sortable and pageable, with a
  "low" badge on items below their reorder point.
- **reorder-form**, adapted from `order-form`: suggested lines with editable
  quantities and a supplier picker. It submits through `create_purchase_order`.
- **po-card** (new): the PO header, its lines with received against ordered,
  a status timeline (approved, sent, overdue or reminded, received), and an
  approve button for managers.
- **kpi-dashboard**, adapted from `kpi-card` and `sales-chart`: four KPIs and
  a chart of open POs by status.

`plan-usage` stays for billing. `sales-chart`, `report` and `task-status` are
removed.

## 5. The other Core rows

- **Tenant isolation.** A cross-tenant suite covers every tool, queue
  message, Workflow run and Durable Object name, adapted from `test/tenancy/`.
  Harbor Hardware and Green Basket Grocers never see each other's data.
- **Safe against attack.** SECURITY.md has a threat model and a test for
  each risk:
  - another company's PO number or SKU, guessed
  - injection through supplier notes, PO notes and CSV cells
  - a forged or replayed approval
  - an approver demoted before the PO is sent
  - a token issued for another audience
  - plan and usage limits
- **Proven and observable.** Vitest in the Workers runtime, an eval set of 25
  prompts with the expected tool and screen for each, the audit log, and
  structured logs and traces.
- **Production.** The top-level Worker, `learn-mcp-step-21`, is **staging**:
  it uses the `step-21-dev` branches and its own D1 and queues. `env.production`
  (`learn-mcp-step-21-production`) is production. `npm run deploy` goes to
  staging, and `npm run deploy:production` to production. CI/CD runs in
  `.github/workflows/step-21.yml`, modelled on `step-18.yml`, with a release
  checklist and rollback steps.
- **A price.** Added in section 10, from the costs below.

## 6. Extras we chose

| Extra | The client's need | Why something simpler isn't enough | Running cost (estimate; check the pricing pages) |
|---|---|---|---|
| **Workflows**: PO approval and delivery chase | POs at or above the threshold wait up to 3 days for a manager. Once sent, the app waits for the expected date, reminds every 2 days and flags the PO after 14 days | A status column could handle the approval, but the chase needs a timer per PO that lasts days. A cron job would have to scan every company's POs, and rebuild its own retries and its own record of where each PO is. A Workflow gives each PO `step.waitForEvent` (approval, delivery), `step.sleep` (reminders), retries per step and a status the model can read | Free plan: included within its limits. Workers Paid ($5 a month base): steps are billed as Worker requests and CPU time, and time spent sleeping or waiting isn't billed. About $0 extra at tens of companies |
| **Queues**: CSV price lists and stock counts | Suppliers send price lists of hundreds to thousands of rows, and stock counts are done in spreadsheets | One tool call can't safely parse and write thousands of rows within a request's limits, and a failure halfway leaves the work half done. Batched messages, idempotent writes, a dead-letter queue and a report of failed rows make the import resumable | Free: 10,000 operations a day. Paid: 1 million a month included, then about $0.40 per million. A 2,000-row file in 100-row messages is about 60 operations, so about $0 |
| **Skills over MCP**: `weekly-reorder-review`, plus each company's playbook | Every week a manager reviews low stock and overdue POs and proposes orders the same way, following company rules (approvers, weekly budget) | A long tool description can't carry a procedure of several steps, and a prompt (step 3) isn't specific to a company. A skill packages the procedure, and the playbook adds each company's rules, served only to that company (`cacheScope: "private"`) | $0: Markdown bundled in the Worker, plus one playbook row in Neon |
| **Self-serve plans and billing** | Sold to many small companies who sign up and pay by card, with usage limits per plan | Invoicing by hand doesn't scale to many small customers, and limits must be checked by the server on every call, not trusted to the client | Stripe test mode: $0 (live: about 2.9% + $0.30 per card payment). The per-company usage counter is one Durable Object request per tool call (Free: 100,000 a day; Paid: 1 million a month included) |

Pricing pages: [Workers](https://developers.cloudflare.com/workers/platform/pricing/),
[Queues](https://developers.cloudflare.com/queues/platform/pricing/),
[Workflows](https://developers.cloudflare.com/workflows/reference/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[Neon](https://neon.com/docs/introduction/plans) and
[Stripe](https://stripe.com/pricing).

**Fallback for Skills.** Some clients don't support Skills over MCP yet (see
the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)).
For them, the read-only tool `get_reorder_review_guide` returns the same
SKILL.md procedure and the caller's company playbook as text. Every step of
the procedure is a plain tool call (`list_stock` with low_only,
`list_purchase_orders` with overdue_only, then `open_reorder_form`), so the
review works even with no skill at all. Workflows, Queues and billing run on
the server and need nothing from the client.

## 7. Extras we left out

- **Reference data and prompts**: the catalog and supplier terms change through tools and imports, and the skill already covers the "weekly stock check" starting point.
- **Company sign-in (SSO)**: I planned it in step 4, but the customers are small companies using email sign-in, and none asked for SSO. It comes back when a customer does.
- **Enterprise tier**: no customer requires a dedicated database, so shared tables with row-level security are enough.
- **Search by meaning**: nobody asks questions that are answered from supplier documents, and payment terms are a column.
- **Fast, slightly stale data (KV)**: settings are one Neon row read in the same transaction, so a cache would add staleness for no gain.
- **Consistent per-user state (Durable Objects)**: a PO is built in the reorder form in one call, so there are no drafts across messages. The only Durable Object is billing's usage counter.
- **Tasks**: there is no long-running report, and the month-end valuation isn't needed.
- **Events**: nobody asked for push alerts. Overdue POs and POs awaiting approval show on the dashboard and the PO card.
- **Directory listing**: sold directly for now; the submission pack can follow the first paying customers.

## 8. What changes in the step 20 skeleton (prompts 3 to 6)

- **Remove**:
  - the sales tools and modules: orders, reports, the report Workflow and tasks, questions, retrieval, embeddings, passages and policies
  - events, the outbox, webhooks and company-events
  - user-state, the settings KV cache, schema-info and demo-data
  - the `AI`, `CACHE`, `USER_STATE` and `COMPANY_EVENTS` bindings, the events queues and the cron trigger
- **Keep and adapt**:
  - auth (roles become manager and staff), tenant, db, confirm, untrusted, audit, scopes, service-identity
  - plans, plan-check, company-usage and billing
  - imports and the import consumer, which become CSV price lists and stock counts
  - skills and the playbook
  - the widget build and the test harness
- **Replace** the `GenerateSalesReport` Workflow with `PurchaseOrderFlow`,
  named `learn-mcp-step-21-purchase-order` (and `-production-` in production).
- **Neon**: recreate the `step-21` and `step-21-dev` branches in `learn-mcp-3`
  from an empty root (check first that `main` is empty), then run the new
  migration series.
- **Delete, only with approval**: the resources that are now unused (the two
  KV namespaces, the four events queues, and the `step-21` and `step-21-dev`
  branches in `learn-mcp-ent-retailer-3`).

## 9. Evaluation results

_(prompt 7: 25 prompts, the expected tool and screen for each, and the result in claude.ai, Claude Desktop and ChatGPT)_

## 10. Architecture diagram, setup, limits, demo script and price

_(prompt 8)_

## 11. Client validation

_(prompt 9: summary of CLIENT.md)_

## 12. Links

- Project defence: _(link)_
- Demo video: _(link)_

## 13. Sell the work, not the software

_(a short paragraph: which service I would sell first, to whom, and at what price per result)_

## 14. Practice questions

Practice: _(my answers)_

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
