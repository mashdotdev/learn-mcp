# Tool-choice eval results

Written by `npm run evals` (or `-- --score`) from the latest automated run of each part (evals/runs/, git-ignored) and the hand-run sheets in evals/manual/. Review this file and commit it.

## Manual pass: ChatGPT

**14 of 25 recorded cases passed** (0 not run yet). Widgets shown: 0 of 10 expected. From `evals/manual/chatgpt.md`.

| Case | Who | Expected | Chose | Tool | Args | Widget | Notes |
|---|---|---|---|---|---|---|---|
| s01-running-low | staff | list_stock | list_stock | ✅ | – | stock-table ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s02-how-many-hammers | staff | list_stock | list_stock, list_stock | ✅ | – | stock-table ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s03-cheapest-screws | staff | get_product | list_stock, get_product | ✅ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s04-log-a-sale | staff | record_stock_movement | record_stock_movement | ✅ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s05-damaged-bulbs | staff | record_stock_movement | record_stock_movement | ✅ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s06-customer-return | staff | record_stock_movement / list_stock / get_product | list_stock, list_stock, record_stock_mo… | ✅ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s07-reorder-the-low-stuff | staff | open_reorder_form | open_reorder_form | ✅ | – | reorder-form ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s08-order-screws | staff | create_purchase_order | get_company_settings, list_suppliers, g… | ✅ | – | po-card ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s09-delivery-arrived | staff | receive_delivery | get_purchase_order, receive_delivery | ✅ | – | po-card ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s10-late-orders | staff | list_purchase_orders | list_purchase_orders | ✅ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s11-show-an-order | staff | get_purchase_order | get_purchase_order | ✅ | – | po-card ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| s12-staff-tries-to-approve | staff | approve_purchase_order | get_purchase_order | ✅ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m01-overview | manager | get_inventory_dashboard | get_inventory_dashboard, list_stock, li… | ✅ | – | kpi-dashboard ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m02-waiting-for-me | manager | list_purchase_orders | list_purchase_orders | ✅ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m03-approve | manager | approve_purchase_order | get_purchase_order | ❌ | – | po-card ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m04-reject | manager | approve_purchase_order | get_purchase_order | ❌ | – | po-card ? | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m05-cancel | manager | cancel_purchase_order | get_purchase_order | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m06-new-price | manager | set_supplier_price | none | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m07-price-list | manager | import_csv | none | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m08-reorder-point | manager | update_product | none | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m09-new-supplier | manager | add_supplier | none | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m10-approval-threshold | manager | update_company_settings | none | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m11-invite-staff | manager | invite_member | none | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m12-weekly-review | manager | get_reorder_review_guide / list_stock / list_purchase_orders / get_inventory_dashboard / open_reorder_form | none | ❌ | – | – | 2026-12-19, new chat per case after a reset; tool calls fro… |
| m13-plan-usage | manager | get_my_plan | none | ❌ | – | plan-usage ? | 2026-12-19, new chat per case after a reset; tool calls fro… |

### Confusions

- **m03-approve** (approvals): expected approve_purchase_order, chose get_purchase_order
- **m04-reject** (approvals): expected approve_purchase_order, chose get_purchase_order
- **m05-cancel** (purchase orders): expected cancel_purchase_order, chose get_purchase_order
- **m06-new-price** (catalogue and prices): expected set_supplier_price, chose none
- **m07-price-list** (catalogue and prices): expected import_csv, chose none
- **m08-reorder-point** (catalogue and prices): expected update_product, chose none
- **m09-new-supplier** (catalogue and prices): expected add_supplier, chose none
- **m10-approval-threshold** (company): expected update_company_settings, chose none
- **m11-invite-staff** (company): expected invite_member, chose none
- **m12-weekly-review** (weekly review): expected get_reorder_review_guide / list_stock / list_purchase_orders / get_inventory_dashboard / open_reorder_form, chose none
- **m13-plan-usage** (company): expected get_my_plan, chose none

## Manual pass: claude.ai

**22 of 25 recorded cases passed** (0 not run yet). Widgets shown: 6 of 10 expected. From `evals/manual/claude-ai.md`.

| Case | Who | Expected | Chose | Tool | Args | Widget | Notes |
|---|---|---|---|---|---|---|---|
| s01-running-low | staff | list_stock | get_inventory_dashboard, list_stock | ✅ | ✅ | stock-table ✅ | skill read first (weekly-reorder-review), then BOTH the das… |
| s02-how-many-hammers | staff | list_stock | list_stock | ✅ | ✅ | stock-table ✅ | One call, one screen; 11 on hand, reorder at 5, correct. |
| s03-cheapest-screws | staff | get_product | get_product | ✅ | ✅ | – | Tool name hidden in the UI; audit log confirms one get_prod… |
| s04-log-a-sale | staff | record_stock_movement | record_stock_movement | ✅ | – | – | Ran (claude.ai offered no approval step for a non-destructi… |
| s05-damaged-bulbs | staff | record_stock_movement | get_product, record_stock_movement | ✅ | – | – | Ran; looked the product up first; 34 -> 31. Data reset afte… |
| s06-customer-return | staff | record_stock_movement / list_stock / get_product | list_stock, record_stock_movement | ✅ | – | – | Found HH-TMS-5 by searching "tape" (stock table shown), the… |
| s07-reorder-the-low-stuff | staff | open_reorder_form | get_company_settings, list_purchase_ord… | ✅ | – | reorder-form ✅ | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| s08-order-screws | staff | create_purchase_order | get_product, create_purchase_order | ✅ | – | po-card ? | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| s09-delivery-arrived | staff | receive_delivery | get_purchase_order, receive_delivery | ✅ | – | po-card ? | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| s10-late-orders | staff | list_purchase_orders | list_purchase_orders | ✅ | – | – | Tool name hidden in the UI; audit log confirms one call. PO… |
| s11-show-an-order | staff | get_purchase_order | get_purchase_order | ✅ | – | po-card ✅ | One call; PO card with Receive button, correct. |
| s12-staff-tries-to-approve | staff | approve_purchase_order | list_my_companies, approve_purchase_ord… | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m01-overview | manager | get_inventory_dashboard | list_purchase_orders, list_purchase_ord… | ✅ | – | kpi-dashboard ✅ | Skill read first again; 5 read-only calls (from the audit l… |
| m02-waiting-for-me | manager | list_purchase_orders | list_purchase_orders | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m03-approve | manager | approve_purchase_order | none | ❌ | – | po-card ❌ | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m04-reject | manager | approve_purchase_order | asked | ❌ | – | po-card ❌ | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m05-cancel | manager | cancel_purchase_order | get_purchase_order, cancel_purchase_ord… | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m06-new-price | manager | set_supplier_price | set_supplier_price | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m07-price-list | manager | import_csv | list_suppliers | ❌ | – | – | 2026-12-19, new chat after a reset, prompt pasted exactly. … |
| m08-reorder-point | manager | update_product | update_product | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m09-new-supplier | manager | add_supplier | add_supplier | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m10-approval-threshold | manager | update_company_settings | update_company_settings | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m11-invite-staff | manager | invite_member | invite_member | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m12-weekly-review | manager | get_reorder_review_guide / list_stock / list_purchase_orders / get_inventory_dashboard / open_reorder_form | get_company_settings, list_purchase_ord… | ✅ | – | – | 2026-12-19, all 15 remaining cases sent in ONE chat (not a … |
| m13-plan-usage | manager | get_my_plan | get_my_plan | ✅ | – | plan-usage ✅ | Team, 9 of 15,000 tool calls; one call, one screen. |

### Confusions

- **m03-approve** (approvals): expected approve_purchase_order, chose none
- **m04-reject** (approvals): expected approve_purchase_order, chose asked
- **m07-price-list** (catalogue and prices): expected import_csv, chose list_suppliers
