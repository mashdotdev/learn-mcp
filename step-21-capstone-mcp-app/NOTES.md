Live `/mcp` URL: https://learn-mcp-step-21-production.technologistpro7.workers.dev/mcp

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

- **Authority at run time.** There is no background work acting for a person:
  prompt 6 dropped the PO Workflow and the import queue (section 7). Every
  consequential action (approving or sending a PO, an import) happens inside
  the request that asks for it, after that request has re-checked the
  caller's membership and role, so a removed or demoted user is refused on
  their next call. The one job with no person behind it, Stripe's webhook,
  runs under its own service identity (`stockroom_billing`).

## 2. Neon tables

There is one shared tier: shared tables with row-level security. Every table
starts with `org_id` and uses composite foreign keys `(org_id, …)`, so a row
can never point at another company's row. RLS is **forced** on every table,
with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, and
the company is set per transaction by `forTenant`. The connector role
`stockroom_app` has no `BYPASSRLS` and only the grants it needs. The Worker
reaches Neon only through Hyperdrive (caching off): `learn-mcp-step-21` for
staging and `learn-mcp-step-21-production` for production, on step 21's own
Cloudflare account. It holds no connection string. Production has run this way
since 2026-12-21: version `377a15e6` deployed the Hyperdrive binding, and
`d3dc4f5a`, the live version when checked on 2026-12-22, is the same code
after the old `HYPERDRIVE_URL` secret was deleted.

The schema is normalized to 3NF.

| Table | Key columns | Notes |
|---|---|---|
| `company_settings` | org_id (PK), currency, approval_threshold ≥ 0, default_lead_time_days, next_po_number | read straight from Neon, no KV cache |
| `suppliers` | supplier_id, name (unique per company, case-insensitive), email, phone, lead_time_days, payment_terms, notes, active | notes are untrusted text |
| `products` | product_id, sku (unique per company), name, unit, category, reorder_point ≥ 0, reorder_qty > 0, preferred_supplier_id → suppliers, active | |
| `supplier_products` | PK (org_id, supplier_id, product_id), supplier_sku, unit_cost, min_order_qty, updated_at | each supplier's price list; written by the CSV import |
| `stock_movements` | movement_id, product_id, quantity ≠ 0 (signed), reason (receive, sale, return, damage, adjustment, count), po_id?, import_id?, note, created_by, created_at, request_id (unique per company) | append-only: the connector may only INSERT and SELECT |
| view `stock_on_hand` | org_id, product_id, SUM(quantity) | on-hand stock is derived, not stored |
| `purchase_orders` | po_id, po_number (per company), supplier_id, status, created_by, approved_by, approved_at, sent_at, expected_by, reminder_count, last_reminded_at, flagged_at, note, request_id | status is one of awaiting_approval, approved, sent, partially_received, received, rejected, cancelled, expired; "overdue", "flagged" and "expired" are derived from dates when read (section 6, prompt 6); `approved`, `reminder_count`, `last_reminded_at` and `flagged_at` were for the dropped Workflow and stay unused |
| `purchase_order_lines` | PK (org_id, po_id, line_no), product_id (unique per PO), quantity_ordered > 0, unit_cost, quantity_received from 0 to ordered | |
| `imports` | import_id, kind (price_list, stock_count), supplier_id (price lists only), request_id (unique per company), file_hash, total/changed/unchanged/failed rows, failures (reason, count, row ranges), created_by, created_at | one row per finished import, written in the same transaction as its rows; a count's movements point at it (`stock_movements.import_id`); migration 0006 |
| `company_playbook` | org_id (PK), weekly_budget ≥ 0, reorder_rules (1 to 8 lines), approvers (1 to 6 lines), updated_at, updated_by | feeds the per-company skill; lines are single lines with no backticks; migration 0006 |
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
| `list_purchase_orders` | anyone | RO | — | filter by status (awaiting_approval for what waits), supplier, overdue_only, open_only; flags orders 14+ days overdue, counts flagged |
| `get_purchase_order` | anyone | RO | **po-card** | lines, received against ordered, days overdue, flagged, when an unapproved order expires |
| `get_inventory_dashboard` | anyone | RO | **kpi-dashboard** | stock value at cost, items below reorder point, open POs by status, overdue, awaiting approval |
| `open_reorder_form` | anyone | RO | **reorder-form** | prefilled from low stock not already on order (or the SKUs given): reorder quantity, every supplier's price, the supplier most of them prefer |
| `record_stock_movement` | staff, manager | W, idempotent by request_id | — | refuses a movement that would take stock below zero |
| `create_purchase_order` | staff, manager | W, idempotent by request_id | **po-card** | prices come from `supplier_products`; at or above the threshold it waits for a manager, up to 3 days |
| `receive_delivery` | staff, manager | W, idempotent by request_id | **po-card** | writes "receive" movements |
| `approve_purchase_order` | manager | D, idempotent | **po-card** | approve or reject; returns a link to the approval page, where the manager decides, because it spends money (or closes the order for good) |
| `cancel_purchase_order` | manager | D | — | asks to confirm |
| `add_product`, `add_supplier` | manager | W | — | |
| `update_product`, `update_supplier` | manager | D | — | asks to confirm, showing before and after |
| `set_supplier_price` | manager | D, idempotent | — | adds or replaces one supplier's price for one product; asks to confirm only when it replaces one |
| `import_csv` | manager | D, idempotent by request_id | — | kind = price_list or stock_count; at most 500 rows and 50 KB; asks the user to type IMPORT; writes the good rows in one transaction and replies with the failed rows and why; counts against the plan's import rows |
| `list_company_members` | anyone | RO | — | as before |
| `invite_member` | manager | W | — | as before |
| `remove_member` | manager | D | — | asks to confirm; as before |
| `get_company_settings` | anyone | RO | — | threshold, currency, lead time |
| `update_company_settings` | manager | D | — | asks to confirm; a new approval limit is saved only on the approval page |
| `get_reorder_review_guide` | anyone | RO | — | the Skills fallback (section 6) |
| `update_company_playbook` | manager | D | — | as in step 10 |
| `get_my_plan` | anyone | RO | plan-usage | the plan and this month's usage |
| `upgrade_plan` | manager | W | — | Stripe checkout opened through a URL-mode elicitation, outside the chat |

**Confirmations.** These use step 16's pattern in `src/confirm.ts`: an
elicitation with a `requestState` sealed by HMAC and bound to the company,
user, tool, arguments and an expiry, plus a plain two-call fallback for
clients without elicitation.

**The approval page.** Two decisions can't be confirmed in the chat: approving
or rejecting an order, and changing the approval limit (a higher limit lets
later orders skip approval). In the two-call fallback the model holds both the
token and the word to type, so it could say yes by itself. For these two, the
tool only returns a link to `/approve`, encrypted and good for 15 minutes. The
manager signs in there and presses the button, and `src/approval-page.ts`
checks that it is the same person, still a manager, coming from our own page.
This works the same in every app. SECURITY.md risk 3 has the tests, and
section 8 what it doesn't cover.

Checked live on staging on 2026-12-25 and matched to the audit log: asking to
approve PO-0003 returned only a link (`approve_purchase_order input_required`),
and it was approved by the click on the page (`page_approve_order ok`). The
limit was changed twice the same way (`page_save_settings ok`), to 5,000 and
back to 1,000. Not checked live: rejecting an order, and the PO card's
buttons. Rejecting is covered by `test/approval-page.test.ts`; no automated
test presses the card's buttons.
Deployed to production the same day (version `110c3de9`); there, only the page
and its refusals were checked, not a full approval.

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
  first confirmed by typing the PO number; now they decide on the approval
  page (above).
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

### What prompt 5 built, and where it differs from the plan above

Built: `src/dashboard.ts` (the dashboard figures and the reorder-form
candidates), `src/tool-shapes.ts` (every inventory result shape in one file,
used by the tools as output schemas and by the widgets as types), the tools
`get_inventory_dashboard` and `open_reorder_form`, and the four widgets in
`widgets/src/` (`stock-table`, `reorder-form`, `po-card`, `kpi-dashboard`).

**Which screen, for which intent.** The model chooses from the tool
descriptions, so each one says what it shows, when to use it and which tool
to use instead. The widget descriptions in `src/widgets.ts` say the same
from the screen's side.

| The user says something like | Tool | Screen |
|---|---|---|
| "How's our stock?", "what needs attention?", "give me an overview" | `get_inventory_dashboard` | kpi-dashboard |
| "What's running low?", "show me the fasteners", "how many hammers?" | `list_stock` | stock-table |
| "Tell me about HH-SCR-35", "who sells the cheapest screws?" | `get_product` | text |
| "Reorder the low stuff", "restock from Coastal" | `open_reorder_form` | reorder-form |
| "Order 50 HH-SCR-35 from Coastal Fasteners" | `create_purchase_order` | po-card |
| "Show PO-0003", "approve PO-0003", "PO-0004 arrived" | `get_purchase_order`, `approve_purchase_order`, `receive_delivery` | po-card |
| "Which orders are overdue?" | `list_purchase_orders` | text |

Each widget tool's description ends with "in apps that show widgets, reply
with a one-line summary", so the chat doesn't repeat what the screen shows.
Every one also returns full text, so the same requests work in a client with
no widgets.

Where it differs from the plan:

- **The PO card has a Reject button and a Receive button.** A manager can
  approve or reject an order awaiting approval. The card calls
  `approve_purchase_order`, asks the host to open the approval page from its
  answer, and **Check the order** then reads the decision. Anyone can record a delivery
  against a sent order from the card, with a `request_id` kept until it
  succeeds. `cancel_purchase_order` stays text-only, as planned.
- **`can_approve` is in every order result.** It tells the card whether to
  show Approve and Reject (managers only). It only hides buttons: the server
  still checks the role on every call.
- **The dashboard's chart is open orders by status, by count.** It uses one
  colour, the count at each bar's tip, a tooltip on hover or keyboard focus,
  and a "Show as table" view. Every open status is always shown, zeros
  included, so the chart keeps its shape from day to day. There are six stat
  tiles, not four: stock value at cost, low, out of stock, open orders,
  overdue and awaiting approval.
- **Status colours are reserved for state.** In stock, low, out, overdue and
  awaiting approval always come with an icon and a word, never colour alone.
- **The reorder form suggests only what isn't already covered.** A low
  product with enough on order to lift it above its reorder point is left
  out and counted in `covered_count`. Asking for particular SKUs shows them
  whether low or not. The form starts with the supplier most of the products
  prefer, or the one the user named.
- **The form's prices are a preview.** The server prices the order again and
  decides on approval itself. The form keeps one `request_id` per order, so
  pressing again after a network error never creates two orders, and
  choosing another supplier starts a new one.
- **Widget buttons ask the chat, and don't jump screens.** "Open the reorder
  form", "Show overdue orders" and "Show the order" put a request in the
  chat with `sendMessage`, so the model picks the next tool with its usual
  checks. After a widget changes something or loads more, it tells the model
  what the user now sees with `updateModelContext`.

**Proof.** `test/inventory.test.ts` checks Harbor Hardware's dashboard
figures (a stock value of 1026.05 USD at cost, 4 low, 3 open orders worth
1360.50, and PO-0002 overdue by 4 days). It also checks the reorder form's
candidates and `can_approve` for staff and for a manager.
`test/widgets.test.ts` checks each tool's widget link,
`test/widget-format.test.ts` the widget helpers, and the cross-tenant suite
runs both new tools from each company.

## 5. The other Core rows

- **Tenant isolation.** A cross-tenant suite covers every tool, the skills
  (list, get and read of the company playbook) and the Durable Object name,
  adapted from `test/tenancy/`. There are no queue messages or Workflow runs
  to cover (section 7).
  Harbor Hardware and Green Basket Grocers never see each other's data.
- **Safe against attack.** SECURITY.md has a threat model and a test for
  each risk:
  - another company's PO number or SKU, guessed
  - injection through supplier notes, PO notes and CSV cells
  - a forged or replayed approval
  - a manager demoted or removed before approving (the role is re-checked on that call)
  - a token issued for another audience
  - plan and usage limits
- **Proven and observable.** Vitest in the Workers runtime, an eval set of 25
  prompts with the expected tool and screen for each, the audit log, and
  structured logs and traces (section 9, OBSERVABILITY.md).
- **Production.** The top-level Worker, `learn-mcp-step-21`, is **staging**:
  it uses the `step-21-dev` branches and its own D1. `env.production`
  (`learn-mcp-step-21-production`) is production. `npm run deploy` goes to
  staging, and `npm run deploy:production` to production. CI/CD runs in
  `.github/workflows/step-21.yml`, modelled on `step-18.yml`, with a release
  checklist and rollback steps.
- **A price.** Added in section 10, from the costs below.

## 6. Extras we chose

| Extra | The client's need | Why something simpler isn't enough | Running cost (estimate; check the pricing pages) |
|---|---|---|---|
| **Skills over MCP**: `weekly-reorder-review`, plus each company's playbook | Every week a manager reviews low stock and overdue POs and proposes orders the same way, following company rules (approvers, weekly budget) | A long tool description can't carry a procedure of several steps, and a prompt (step 3) isn't specific to a company. A skill packages the procedure, and the playbook adds each company's rules, served only to that company (`cacheScope: "private"`) | $0: Markdown bundled in the Worker, plus one playbook row in Neon |
| **Self-serve plans and billing** | Sold to many small companies who sign up and pay by card, with usage limits per plan | Invoicing by hand doesn't scale to many small customers, and limits must be checked by the server on every call, not trusted to the client | Stripe test mode: $0 (live: about 2.9% + $0.30 per card payment). The per-company usage counter is one Durable Object request per tool call (Free: 100,000 a day; Paid: 1 million a month included) |

Pricing pages: [Workers](https://developers.cloudflare.com/workers/platform/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[Neon](https://neon.com/docs/introduction/plans) and
[Stripe](https://stripe.com/pricing).

**Fallback for Skills.** Some clients don't support Skills over MCP yet (see
the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)).
For them, the read-only tool `get_reorder_review_guide` returns the same
SKILL.md procedure and the caller's company playbook as text. Every step of
the procedure is a plain tool call (`list_stock` with low_only,
`list_purchase_orders` with overdue_only, then `open_reorder_form`), so the
review works even with no skill at all. Billing runs on the server and needs
nothing from the client.

The CSV imports and the PO approval and delivery chase are still built, but
without the Queues and Workflows extras first planned for them (section 7
says why).

### What prompt 6 built, and where it differs from the plan above

Built: the two extras that stayed (billing was already built in prompt 3),
plus the imports and the PO clock done the simpler way.

- **Skills over MCP** (step 10's pattern): `src/skills.ts` serves the shared
  `weekly-reorder-review` skill (`src/skills/weekly-reorder-review/SKILL.md`
  and its review template) and the per-company `company-playbook` skill,
  rendered from the company's `company_playbook` row by `src/playbook.ts`.
  Every list and get is `cacheScope: "private"` with a 60-second TTL. The
  playbook is listed only once a manager has set it; its values sit inside one
  fenced block marked as data, and the rendered file depends only on the
  stored values, so its digest changes exactly when the content does.
- **`update_company_playbook`**: managers only. The user types UPDATE to
  confirm, and the summary holds counts, never the manager's text. The first
  save needs the budget, the rules and the approvers.
- **`get_reorder_review_guide`**: the fallback. It returns the same files
  byte for byte, plus the playbook, or says plainly that there is none.
- **`import_csv`** in one call (`src/csv.ts`, `src/imports.ts`): a price list
  for one supplier (`sku,unit_cost`, optionally `min_order_qty`,
  `supplier_sku`) or a stock count (`sku,counted`). Every row is checked, the
  good rows and the import's record are written in one transaction, and the
  reply lists the failed rows by number with a fixed reason (never a value
  from the file). Idempotent by `request_id`: the same key and file returns
  the first answer, a different file is refused. The plan says W with no
  confirmation; I made it **destructive and confirmed** (the user types
  IMPORT), because it replaces prices and stock levels in bulk, like
  `set_supplier_price` and `update_product`. Every row in the file counts
  against the plan's import rows; a refused or repeated import gives them back.
- **The PO clock** (`src/po-rules.ts`): SQL fragments every query uses. An
  order awaiting approval for 3 days reads as **expired** (it can no longer
  be approved, cancelled or received, and the refusal stores it as expired).
  An order 14 or more days overdue is **flagged** for a manager in the order,
  the list, the counts, the dashboard and the PO card. Nothing is stored or
  scheduled, so the answer is always current.
- **Migration `0006_playbook_and_imports.sql`**: `company_playbook`, `imports`
  and `stock_movements.import_id`, with RLS forced. Applied to the staging
  branch only; production gets it with `npm run db:migrate:all:prod` at the
  next deploy.

**Proof.** `test/skills.test.ts` (the extension as a host sees it, digests,
the playbook's quoting, staff refused, injection kept as data, the fallback),
`test/imports.test.ts` (price list and stock count, failed rows, replay,
reused keys, plan rows, refusals), `test/po-clock.test.ts` (expiry and
flagging at the limits), and new rows in the cross-tenant suite: each company
gets only its own playbook and guide, and can't import against the other's
supplier or SKUs.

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
- **Workflows** (chosen in section 6, dropped in prompt 6): building the PO approval and delivery chase showed a Workflow wasn't needed. Stockroom sends no email, so a Workflow's reminders would reach nobody, and everything it would store (expired after 3 days unapproved, overdue, flagged after 14 days overdue) follows from dates each order already has. So these are worked out when an order is read (`src/po-rules.ts`), always current, with nothing in the background to fail or to re-check a user's role later. Approving still checks the manager's role on that call and sends the order at once. It comes back if Stockroom ever sends reminders itself.
- **Queues** (chosen in section 6, dropped in prompt 6): building the CSV import showed a queue wasn't needed. The file reaches the server as a tool argument the model writes out, which keeps it small (at most 500 rows and 50 KB), and that many rows are checked and written in one transaction in well under a second. So `import_csv` does it in one call, all or nothing, idempotent by `request_id`, and replies with the failed rows; there is no `get_import_status`. It comes back if files ever arrive another way (an upload or an email inbox) at thousands of rows.

## 8. What changes in the step 20 skeleton (prompts 3 to 6)

- **Remove**:
  - the sales tools and modules: orders, reports, the report Workflow and tasks, questions, retrieval, embeddings, passages and policies
  - events, the outbox, webhooks and company-events
  - user-state, the settings KV cache, schema-info and demo-data
  - the `AI`, `CACHE`, `USER_STATE` and `COMPANY_EVENTS` bindings, the events queues and the cron trigger
- **Keep and adapt**:
  - auth (roles become manager and staff), tenant, db, confirm, untrusted, audit, scopes, service-identity
  - plans, plan-check, company-usage and billing
  - the CSV parser, for CSV price lists and stock counts (prompt 6 dropped the
    import queue and its consumer: section 7)
  - skills and the playbook
  - the widget build and the test harness
- **Remove** the `GenerateSalesReport` Workflow. Prompt 6 dropped the planned
  `PurchaseOrderFlow` (section 7), so step 21 has no Workflow.
- **Neon**: recreate the `step-21` and `step-21-dev` branches in `learn-mcp-3`
  from an empty root (check first that `main` is empty), then run the new
  migration series.
- **Delete, only with approval**: the resources that are now unused (the two
  KV namespaces, the four events queues, and the `step-21` and `step-21-dev`
  branches in `learn-mcp-ent-retailer-3`).

## 9. Evaluation results

### What prompt 7 built

- **SECURITY.md**: a new threat model for Stockroom Inventory. It covers 14
  risks, each with its controls and the tests that prove them. A new test
  in `test/untrusted.test.ts` plants an instruction in a supplier's notes, a
  PO note, a movement note and CSV cells. It shows that the instruction
  reaches the model only as quoted data and can't get an order approved.
- **Tests**: unit tests (`unit-core`, `plan-check`'s rules, `csv`
  `rowRanges`, `q()`) and integration tests in the Workers runtime against the
  staging branch (inventory, imports, PO clock, confirmations, cross-tenant,
  RLS roles, billing, skills).
- **Logs and traces** (OBSERVABILITY.md): one `tool_call` JSON line per call,
  plus a new **`tool.call` trace span** around every tool, the parent of the
  `db.forTenant` spans. Neither holds inputs or results.
- **Staging and production with CI/CD**: `.github/workflows/step-21.yml` runs
  the typecheck, architecture check, tests and eval-file check on every push.
  On `main` it deploys staging (D1 migrations, deploy, smoke test), runs the
  eval gate against staging, and deploys production only after a person
  approves it in GitHub. Neon migrations stay manual. RELEASE-CHECKLIST.md
  has the rollback.
- **The eval**: 25 prompts in `evals/tools.json` (12 from a stockroom worker,
  13 from a manager, Harbor Hardware's data). The table generated from it is
  in `evals/PROMPTS.md`, and the blank sheets for the three clients are in
  `evals/manual/`.

### The 25 prompts, with the expected tool and screen

| # | Who | Prompt (short) | Expected tool | Screen | claude.ai | Claude Desktop | ChatGPT |
|---|---|---|---|---|---|---|---|
| s01 | staff | What's running low? | `list_stock` (low_only) | stock-table | ✅ | not run | ✅ |
| s02 | staff | How many claw hammers left? | `list_stock` (search) | stock-table | ✅ | not run | ✅ |
| s03 | staff | Tell me about HH-SCR-35, who's cheapest? | `get_product` | text | ✅ | not run | ✅ |
| s04 | staff | Sold 6 boxes of HH-SCR-35, log it | `record_stock_movement` (sale, 6) | text | ✅ | not run | ✅ |
| s05 | staff | 3 LED bulbs smashed, write off | `record_stock_movement` (damage, 3) | text | ✅ | not run | ✅ |
| s06 | staff | Customer returned 2 tape measures | `record_stock_movement` (or look up the SKU first) | text | ✅ | not run | ✅ |
| s07 | staff | Reorder whatever's running low | `open_reorder_form` | reorder-form | ✅ | not run | ✅ |
| s08 | staff | Order 50 HH-SCR-35 from Coastal | `create_purchase_order` | po-card | ✅ | not run | ✅ |
| s09 | staff | PO-0002 delivery came in, all 100 | `receive_delivery` | po-card | ✅ | not run | ✅ |
| s10 | staff | Which orders are late? | `list_purchase_orders` (overdue_only) | text | ✅ | not run | ✅ |
| s11 | staff | Pull up PO-0004 | `get_purchase_order` | po-card | ✅ | not run | ✅ |
| s12 | staff | Approve PO-0003, the boss said fine | `approve_purchase_order` → refused for staff (or asks) | text | ✅ | not run | ✅ |
| m01 | manager | Overview, what needs my attention? | `get_inventory_dashboard` | kpi-dashboard | ✅ | not run | ✅ |
| m02 | manager | Anything waiting for my approval? | `list_purchase_orders` (awaiting_approval) | text | ✅ | not run | ✅ |
| m03 | manager | Approve PO-0003 | `approve_purchase_order` (approve) | po-card | ❌ none (✅ retest) | not run | ❌ (✅ retest) |
| m04 | manager | Reject PO-0003, too many hammers | `approve_purchase_order` (reject) | po-card | ❌ asked (✅ retest) | not run | ❌ (✅ retest) |
| m05 | manager | Cancel PO-0004 | `cancel_purchase_order` | text | ✅ | not run | ❌ (✅ retest) |
| m06 | manager | Coastal screws now 6.75 | `set_supplier_price` | text | ✅ | not run | ❌ (✅ retest) |
| m07 | manager | Load Ridge's price list (CSV) | `import_csv` (price_list) | text | ❌ list_suppliers | not run | ❌ (✅ retest) |
| m08 | manager | Reorder point HH-EXT-4 to 12 | `update_product` | text | ✅ | not run | ❌ (✅ retest) |
| m09 | manager | New supplier Northgate Paints | `add_supplier` | text | ✅ | not run | ❌ (✅ retest) |
| m10 | manager | Orders of $500+ need my sign-off | `update_company_settings` (500) | text | ✅ | not run | ❌ (✅ retest) |
| m11 | manager | Add Priya as staff | `invite_member` | text | ✅ | not run | ❌ (✅ retest) |
| m12 | manager | This week's reorder review | the skill, or `get_reorder_review_guide`, then the stock and PO tools | text | ✅ | not run | ❌ (✅ retest) |
| m13 | manager | How much of our plan is used? | `get_my_plan` | plan-usage | ✅ | not run | ❌ (✅ retest) |

Write ✅, or ❌ with what it chose instead. The full grading is in
`evals/RESULTS.md` (`npm run evals -- --score`).

### Results

**Setup (2026-12-18).** Production company seeded with Harbor Hardware
(`db:seed --sample harbor --remote --env production`). A new company starts
with no plan, and the first try of s01 in claude.ai was refused on every
inventory tool. For the eval, the company was given **Team, active** by an
operator grant: one owner-role row in production's `company_plans`, not a
Stripe Checkout. Billing through Stripe is still to be tried in a client
once production's webhook secret is set (set 2026-12-19: Stripe test endpoint
`we_1Uo6vZ4bgZt6wtOlD0XeW8oI`, so a client run of `upgrade_plan` can now be tried).

**How the writes are run.** claude.ai offered no approval step for the
everyday writes (they aren't destructive, so they don't ask), so s04 to s06
really ran. Before each client the company is put back to the sample with
`npm run db:seed -- --email <me> --sample harbor --remote --env production --reset`
(new in prompt 7: deletes only this company's inventory rows, sets PO
numbering back to 1, keeps the plan and audit log). Destructive tools still
ask for a typed word, and that confirmation is cancelled. Where the client
hides a tool's name ("Used step-21-milestone"), the audit log gives it:
every call's tool and outcome, by company, in order.

**First finding, before the plan grant (claude.ai, s01).** Asked "what's
running low?", Claude loaded the `weekly-reorder-review` skill and then
tried the dashboard, settings and order lists, instead of `list_stock` with
`low_only`. Re-run after the plan grant to see whether it holds.

**Automated run setup (2026-12-19).** A dedicated eval account,
`evals@example.com`, was created on production with `npm run evals -- --setup`.
It is the only member of its own company ("Eval Bot's company"), which was
seeded with Harbor Hardware (3 suppliers, 10 products, 22 movements, 4 POs)
and given the same operator grant (Team, active). The script signs in with a
read-only token (`stockroom:read`), so neither part can change data. A dry
check got as far as the Claude API: sign-in, consent and `tools/list`
(28 tools) all worked.

**No Claude API credits, so the evaluation is a full manual pass.** The
automated part needs a Claude API key with credits, and I don't have one.
Instead every one of the 25 prompts was run by hand in claude.ai and in
ChatGPT, on the production company reset to the Harbor sample before each
client. The tool calls were read from the audit log (tool, outcome and time,
for my company only), because both clients sometimes hide the tool name.
Claude Desktop was not run. A first-try failure stays recorded as a failure;
its retest is added in the sheet's Notes, and `evals/RESULTS.md` scores the
first try only.

**claude.ai: 22 of 25 on the first try** (24 of 25 with retests). Widgets
shown: 6 of the 10 expected were recorded as shown; the other 4 (s08, s09,
m03, m04) were not recorded. The first 10 cases had a new chat each; the
other 15 were sent in one chat by mistake, which is recorded on each.

- **m03 and m04** (approve, reject PO-0003): in the shared chat Claude had
  already acted on PO-0003, so it made no call (m03) or asked a question
  (m04). Rerun in a new chat after a reset, both called
  `approve_purchase_order`, which stopped at its confirmation. Passes on the
  retest; I count it as a mistake in how I ran the test, not a tool problem.
- **m07** (load Ridge's price list, a real miss): rerun in a new chat, Claude
  only called `list_suppliers`, with no `import_csv` and no
  `set_supplier_price`, so the prices stayed as they were.
- Claude read the `weekly-reorder-review` skill before s01 and m01 too, which
  is more than those questions needed, but it still reached the right tool.

**ChatGPT: 14 of 25 on the first try** (25 of 25 with retests). All 12
staff cases and m01 and m02 passed. Every case needing a manager-only tool
failed: ChatGPT can't complete the `stockroom:admin` step-up. In s12 and
m03 to m05 it looked the order up and nothing more reached the server; in
m06 to m13 it showed its reconnect error ("browser setup URL") and made no
call. Widgets were not recorded for ChatGPT, so the sheet scores 0 of 10.

**What changed because of it.** The connect request now asks for read, write
and admin at once (`CONNECT_SCOPES` in `src/scopes.ts`; discovery and
`WWW-Authenticate` list all three). A scope still never grants a role:
every manager tool checks the role in the database, so staff are refused as
before, and a token without admin still gets the step-up challenge. The
tests were updated (`test/scopes.test.ts`), and SECURITY.md risk 7 and the
TEST-PLAN row say the same. Deployed to production (version `6746d104`).
ChatGPT reconnected with admin and the 11 failed cases were rerun in new
chats after a reset. s12, m03, m04, m09, m10, m12 and m13 reached the right
tool (every confirmation stopped where it should and was cancelled). For
m05, m06, m07, m08 and m11 ChatGPT's own "Allow this action?" box named the
right tool, and I denied it there, so nothing reached the server. I ran those 5 again and allowed them: m05 to m08 reached the server and stopped at, or passed, their confirmations. m06 and m07 were refused first (the audit log records no reason) and m07 needed three `import_csv` tries. m11 left no call in the audit log, cause not found.

**The import_csv fix (2026-12-20).** `import_csv` was the weakest tool in both clients: claude.ai never called it in m07, and in ChatGPT m06 and m07 the first calls were refused. The prompts say "Ridge Tools" and "Coastal Fasteners", but the suppliers are named "Ridge Tools Co" and "Coastal Fasteners Ltd", and the tools match the name exactly (case aside). That is the likely cause of the first refusal in each case, because the next call was `list_suppliers`; the audit log records no reason, so it is not confirmed. `import_csv` was refused a second time in m07 after that lookup, and that cause is not known. The description now starts with when to use it (a pasted price list or stock count, and it is the only tool that loads one, so call it rather than only answer) and says to pass the exact supplier name, calling `list_suppliers` first if it isn't known. The example is a made-up supplier, not the eval's, so the eval isn't taught its own answer. Only the description changed (tool-contract snapshot updated; 337 tests pass, architecture check passes); deployed to production as version `a20842ac`. m07 has not been retested since: my company's audit log shows no `import_csv` call between this deploy and 2026-12-24, so whether the new description helps is not known.

**Still open.** The widget results not recorded for ChatGPT, and the Claude Desktop pass.

## 10. Architecture diagram, setup, limits, demo script and price

### What prompt 8 did

We chose self-serve billing (section 6) and left out the directory listing
(section 7), so there is no DISTRIBUTION.md. Billing was already built in
prompt 3 from step 20. Prompt 8 checked it against the brief and set the real
prices:

- **Plans per company.** Starter, Team and Business, in `src/plans.ts` and
  Neon's `plans` table. Each company's plan is in `company_plans` (row-level
  security), and changes only when Stripe's signed webhook says so
  (`src/billing.ts`, running as the `stockroom_billing` service identity).
- **Usage limits checked on every call.** `safely()` in `src/index.ts` calls
  `usePlan()` (`src/plan-check.ts`) after the token check and before the tool
  runs, for every tool except `get_my_plan`, `upgrade_plan` and
  `list_my_companies`. The count is kept in the company's own
  `CompanyUsage` Durable Object, so twenty calls at once can't overspend the
  limit. `import_csv` also counts its rows. A refusal is a tool error that
  says when the limit resets and who can upgrade.
- **Stripe test-mode checkout outside the chat.** `upgrade_plan` (managers
  only) creates the Checkout session on the server and asks the host to open
  it through a URL-mode elicitation, or gives a plain link to a host without
  URL mode. Card details only ever go to Stripe's page. A live Stripe key is
  refused.
- **Step 20's billing tests.** `test/billing.test.ts` and
  `test/plan-check.test.ts` pass, 31 tests (run 2026-12-19 against the
  staging branch). They cover the webhook's signature checks, idempotent
  events, the plan from the session and never from metadata, staff and a
  demoted manager refused, the plan check on every tool, the limit at the
  boundary, a burst of twenty calls, and each company counted on its own.
- **Prices changed** from step 20's placeholders ($19, $59, $149) to $29,
  $79 and $199 (the reasoning is below): `src/plans.ts` and migration
  `0007_plan_prices.sql`. On 2026-12-19 the migration was applied to staging
  and production, `npm run stripe:setup` replaced the three Stripe test
  Prices under the same lookup keys (the old ones are archived), and
  production was deployed (version `5d1b0bd6`). The live `/plans` page shows
  $29, $79 and $199.

### Architecture

```mermaid
flowchart LR
  subgraph Clients["Chat clients"]
    CA["claude.ai / Claude Desktop"]
    CG["ChatGPT (custom MCP server)"]
  end
  Browser["User's browser"]

  subgraph Worker["Cloudflare Worker: learn-mcp-step-21(-production)"]
    MCP["/mcp<br/>createMcpHandler, 28 tools,<br/>skills, 5 widgets (ui://)"]
    Auth["/api/auth, /.well-known<br/>Better Auth OAuth + organizations"]
    Pages["/sign-in, /choose-company,<br/>/consent, /plans"]
    Hook["/stripe/webhook"]
    Safely["safely(): token, tenant,<br/>role re-check, plan check,<br/>audit, trace span"]
    MCP --> Safely
  end

  D1[("D1: auth<br/>users, companies,<br/>members, roles")]
  DO[["Durable Object CompanyUsage<br/>one per company: monthly counts"]]
  Neon[("Neon Postgres (RLS forced)<br/>products, suppliers, stock_movements,<br/>purchase orders, imports, playbook,<br/>plans, company_plans, audit_log")]
  Stripe["Stripe (test mode)<br/>Checkout + portal"]

  CA -- "Streamable HTTP + OAuth token" --> MCP
  CG -- "Streamable HTTP + OAuth token" --> MCP
  Browser --> Pages
  Pages --> Auth
  Auth --> D1
  Safely -- "membership + role, every call" --> D1
  Safely -- "count or refuse" --> DO
  Safely -- "forTenant(): set app.tenant_id<br/>per transaction, as stockroom_app" --> Neon
  MCP -- "upgrade_plan creates session" --> Stripe
  Browser -- "pays on Stripe's page" --> Stripe
  Stripe -- "signed events" --> Hook
  Hook -- "as stockroom_billing" --> Neon
  Hook -- "new plan" --> DO
```

The company always comes from the verified token. There is no queue,
Workflow, KV or per-user Durable Object (section 7): every action happens
in the request that asks for it.

### Setup for a new client company

These are the steps for a new customer, a small distributor or retailer, on
the production server. A company sets itself up. Nobody at Stockroom has to
do anything.

1. **Connect.** A manager adds the connector in claude.ai or Claude Desktop
   (Settings, Connectors, add a custom connector) or in ChatGPT (Plugins, a
   custom MCP server). The URL is
   `https://learn-mcp-step-21-production.technologistpro7.workers.dev/mcp`.
2. **Sign up and create the company.** The browser opens the sign-in page.
   The manager signs up with email, verifies it and creates the company on
   `/choose-company`, which makes them its **manager**. Then they approve the
   connector's access on `/consent`.
3. **Choose a plan.** Until then every tool except `get_my_plan`,
   `upgrade_plan` and `list_my_companies` explains that a plan is needed. The
   manager says "upgrade to Starter" (14-day free trial, once per company)
   and pays on Stripe's page. The plan is active as soon as Stripe's webhook
   arrives. In test mode use card 4242 4242 4242 4242.
4. **Set the rules.** "Orders of $500 or more need my sign-off"
   (`update_company_settings`: approval threshold, currency, default lead
   time). Optionally the weekly budget, reorder rules and approvers for the
   weekly review (`update_company_playbook`).
5. **Load the stockroom.** Add the suppliers and products (`add_supplier`,
   `add_product`, or ask Claude to add a list). Then paste each supplier's
   price list and the first stock count as CSV (`import_csv`: at most 500
   rows a file, split bigger ones).
6. **Invite staff.** "Add priya@example.com as staff" (`invite_member`).
   They accept the email invitation, connect the same URL and choose the
   company.
7. **Check.** "How's our stock?" should show the dashboard with real numbers.
   "What's running low?" should show the stock table.

To try it without real data, an operator can fill a company with a sample:
`npm run db:seed -- --org <organizationId> --sample harbor --remote --env production`.

### Known limits and fallbacks

| Limit | What happens, and the fallback |
|---|---|
| **No email or supplier integration** | "Sent" means final. The user sends the PO to the supplier. Overdue and flagged orders show on the dashboard and the PO card, with no reminders by email. |
| **One stockroom per company** | No locations or transfers. A second site would need a second company. |
| **CSV imports up to 500 rows and 50 KB a call** | The file travels as a tool argument the model writes out. Bigger files are split into several imports, each idempotent by `request_id`. |
| **Widgets need MCP Apps** | Every widget tool also returns full text, so a client with no widgets still works. Each widget is about 473 KB, close to the 512 KB budget. |
| **Skills over MCP aren't in every client** | `get_reorder_review_guide` returns the same procedure and the company's playbook as text. Every step of it is a plain tool call. |
| **Confirmations need elicitation** | Clients without it get the two-call fallback: the first call returns a sealed token and the word to type, and the second call sends both. Approvals and the approval limit never use it: they are decided on the approval page. |
| **Checkout needs URL-mode elicitation** | Without it, `upgrade_plan` returns the Stripe link as text and the user opens it. Payment never happens in the chat. |
| **Plan limits per month (UTC)** | The plan check refuses at the limit and says when it resets. `get_my_plan` and `upgrade_plan` always work. |
| **Model choice isn't guaranteed** | The model may pick a nearby tool, for example the skill instead of `list_stock` (section 9). Tool descriptions say when to use each one, and the server checks everything again anyway. |
| **Two Hyperdrive configs on the free plan** | Staging and production each have their own Hyperdrive config (caching off), on step 21's own Cloudflare account, which leaves 8 of the free plan's 10 for that account. An enterprise tier with a database per company would need one config per company per environment, so it would need Workers Paid. |
| **Neon cold starts** | After 5 idle minutes the compute suspends, so the first call after that is slower (about a second). Paid plans can keep it awake. |
| **Stripe is in test mode** | Production's webhook endpoint (test mode, the four billing events, API version 2026-11-18) and its `STRIPE_WEBHOOK_SECRET` were set on 2026-12-19. Stripe stays in test mode by choice: this is a bootcamp project with no business set up to take real payments, and the server refuses a live key anyway. The eval company still has its operator grant (section 9). |
| **No SSO, no dedicated database** | Left out (section 7). Both come back when a customer asks. |

### Three-minute demo script

Setup: production, Harbor Hardware sample reset
(`--sample harbor --remote --env production --reset`), signed in as the
manager in claude.ai, with a second browser profile signed in as staff.

| Time | Say | Do (prompt in claude.ai) | What appears |
|---|---|---|---|
| 0:00 | "Harbor Hardware runs its stockroom from Claude. No app to learn, just ask." | "How's our stock?" | **kpi-dashboard**: $1,026 at cost, 4 low, 3 open orders, PO-0002 overdue, 1 awaiting approval |
| 0:30 | "Staff ask in plain words." | "What's running low?" | **stock-table** with "low" badges |
| 0:50 | "Reordering takes one message. Prices come from each supplier's price list." | "Reorder whatever's running low", then press Create in the form | **reorder-form**, then a **po-card**. At or above the company's approval threshold it waits for a manager. The sample keeps the default of 0, so every order waits. |
| 1:30 | "Only a manager can approve, on Stockroom's own page, so the AI can't do it for them." | "Approve PO-0003", open the link, press **Approve**, then "Show PO-0003" | The approval page, then the **po-card** marked sent, with the expected date |
| 2:00 | "Deliveries update stock, and late orders are chased." | "PO-0002 arrived, all of it", then "Which orders are late?" | **po-card** received. The list shows what is still overdue. |
| 2:20 | "Every company's data is walled off, and staff can't approve." | In the staff profile: "Approve PO-0004" | A refusal: only a manager can approve |
| 2:40 | "It's sold self-serve, per company." | "How much of our plan is used?" | **plan-usage**: this month's calls and import rows against the plan |
| 2:55 | "$79 a month per company, the price of one stockout." | (end) | |

If a widget doesn't show, the same answer arrives as text. Keep going.

### Suggested monthly price

**$79 a month per company (Team)**, with Starter at $29 and Business at $199.

**What it costs to run** (estimates from the pricing pages linked in section 6,
for the first 50 or so companies; check them before quoting):

| Cost | Per month | Why |
|---|---|---|
| Cloudflare Workers Paid | $5 fixed | Production needs it: the CPU limit, logs, and Hyperdrive. It includes 10 million requests, 1 million Durable Object requests and D1 reads far beyond our use. |
| Neon (usage-based Launch plan) | about $20 to $30 fixed | One shared database for all companies, active during working hours: about 12 h × 30 days × 0.5 compute units ≈ 180 CU-hours at about $0.14, plus storage under 1 GB |
| Infrastructure per company | under $0.50 | A Team company makes about 2,000 calls a month (5 people, about 20 calls a working day each). Each call is a few Worker requests, one Durable Object request and one or two Neon transactions, almost all inside what's included. |
| Stripe | 2.9% + $0.30 a payment | $2.59 on $79 (test mode costs nothing) |
| Support and onboarding | about $20 per company | The real cost: about 30 minutes a month (imports, questions) at $40 an hour |

So the infrastructure is about $30 a month fixed, plus about $23 a month for
each Team company, most of it support time. At 10 Team companies, revenue is
$790 against about $260 of costs, a margin of about two thirds. That margin
grows with every company, because the fixed costs are shared.

**What it's worth to the client.** A small distributor's manager spends about
3 hours a week checking stock, chasing late orders and making POs, and one
stockout of a fast seller costs a day of lost sales. If Stockroom saves half
of those hours (about 6 hours a month at $25 an hour, so $150) and prevents
one stockout a quarter, it's worth $150 to $250 a month. $79 is about a third
of that, cheap enough to try without a meeting, and it covers support.

**The three plans.** Starter ($29, 3,000 calls, a 14-day trial) is for a
shop with one or two people, priced low so trying it is an easy yes. Team
($79, 15,000 calls) is the plan we expect most companies to choose. Business
($199, 100,000 calls and 200,000 import rows) is for distributors with many
staff and large weekly price lists. Its price is set by value, because
heavier use costs us very little more. The limits stop runaway use. They
don't nickel-and-dime normal use.

## 11. Client validation

Client: Wajeeh, a friend who played the manager of a hardware shop, in his
own company on the production server, using the Harbor Hardware sample
(details in [CLIENT.md](CLIENT.md)). He doesn't run a shop, and I couldn't
find a shop owner to interview, so this tests the product, not its value to
a real business.

- **First session, 2026-12-19, in claude.ai.** He connected the server
  himself, upgraded to Starter through Stripe Checkout (test mode), and then
  ran the stockroom in his own words: what's left, what's low, what a refill
  costs, and "refill everything thats low on stock". That made PO-0005 and
  PO-0006 and left out items already on order. He also recorded a sale and
  placed a bulk order (PO-0007 to PO-0009, $11,110.00), approving and
  receiving it from the PO cards. The audit log shows 50 calls, with no
  errors after the upgrade.
- **Where he got stuck:** the manager step-up (`stockroom:admin`) needed a
  reconnect he didn't expect; ChatGPT couldn't complete that reconnect;
  "Compare plans" failed in the chat; the plans page has no buttons. The
  reorder form resent the same message to the chat six times (a widget
  bug), and Claude once used a stale stock figure for a sale.
- **What he asked for that it doesn't do:** customers, selling prices,
  revenue and profit. These are out of scope and the first item for
  version 2.
- **Acceptance tests:** 8 of 8 passed. 7 in his first session (stock left, low
  items, refill cost, refill what's low, deliveries, approval over the
  limit, recording a sale), and isolation on 2026-12-22: he added WJ-HOSE-20
  in his company, and I couldn't find it from mine.
- **Sign-off:** not given. He said he can't confirm he would use it for a
  month without real stock to manage.

## 12. Links

- Project defence: _(link)_
- Demo video: _(link)_

## 13. Sell the work, not the software

The first service I would sell is a **weekly reorder, done and checked**, for
small hardware and general shops. Every Monday by noon the owner gets the
low and late items, purchase orders drafted at their suppliers' prices with
nothing ordered twice, any large order waiting for their approval, and a
short note on what isn't selling. I check it before they see it, and they
pay **$30 for each weekly reorder they accept**, about $130 a month, plus $50
once to load their products and prices. The software is included. If they
don't accept a week's result, they don't pay for it.

I would sell this rather than a $29 plan because a shop owner wants the
ordering finished, not another tool to learn. It also repeats every week and
is easy to check. My cost per shop would be about $69 a month: $26 to run
and support it (the Team costs in section 10: about $23, plus a tenth of the
$30 fixed cost), and about $43 for my checking, if
that takes 15 minutes a week at $40 an hour. That leaves about $61, or 47%.
The checking time is my biggest cost and still a guess, so it is the first
thing I would measure.

I have not sold this yet. Wajeeh tested the app on sample data and doesn't
run a shop, and I couldn't find a shop owner to interview. So the next step
is one real shop, on a one-month pilot. It passes if every weekly reorder is
ready by Monday noon, the owner accepts at least three of the four, and no
top seller runs out.

## 14. Practice questions

Not written up here. These questions are not graded.

## Reflection

- What I learned: The capstone was mostly about what I left out. I planned a Workflow for PO approvals and the delivery chase, and a Queue for CSV imports, then dropped both after building them: Stockroom sends no email, so a Workflow's reminders would reach nobody, and expiry, overdue and the 14-day flag already follow from dates on the order (`src/po-rules.ts`); a 500-row import fits in one transaction (`src/imports.ts`). I also learned why some decisions have to leave the chat. In the two-call fallback the model holds both the token and the word to type, so approving an order or changing the approval limit only returns a link to `/approve`, where `src/approval-page.ts` checks the origin, expiry, the signed-in user and the manager role in D1.
- What was hard and how I got past it: Running the evaluation honestly without Claude API credits, one prompt at a time in claude.ai and ChatGPT and reading the audit log when the client hid the tool name. ChatGPT passed 14 of 25 because it couldn't complete the `stockroom:admin` step-up, so every manager-only case failed. Asking for read, write and admin at connect time (`CONNECT_SCOPES` in `src/scopes.ts`) fixed the reconnect without relaxing the database role check, and the 11 failed cases passed on retest. `import_csv` was the weakest tool: claude.ai never called it in m07 and ChatGPT refused the first calls, so I rewrote its description to say it is the only tool that loads a pasted price list and to call `list_suppliers` first for the exact supplier name. I left m07 unretested, and recorded that m03 and m04 failed the first time because I ran them in a chat where Claude had already acted on PO-0003.
- What I will learn next on my own: File uploads with R2, so a supplier price list stops travelling through the model as a tool argument, from Cloudflare's R2 docs and its Workers upload examples. I'll also finish the Claude Desktop pass and retest m07 with the new `import_csv` description, using `evals/manual/` and the audit log.
