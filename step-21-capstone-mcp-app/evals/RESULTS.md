# Tool-choice eval results

Written by `npm run evals` (or `-- --score`) from the latest automated run of each part (evals/runs/, git-ignored) and the hand-run sheets in evals/manual/. Review this file and commit it.

## Manual pass: claude.ai

**10 of 10 recorded cases passed** (15 not run yet). Widgets shown: 5 of 5 expected. From `evals/manual/claude-ai.md`.

| Case | Who | Expected | Chose | Tool | Args | Widget | Notes |
|---|---|---|---|---|---|---|---|
| s01-running-low | staff | list_stock | get_inventory_dashboard, list_stock | ✅ | ✅ | stock-table ✅ | skill read first (weekly-reorder-review), then BOTH the das… |
| s02-how-many-hammers | staff | list_stock | list_stock | ✅ | ✅ | stock-table ✅ | One call, one screen; 11 on hand, reorder at 5, correct. |
| s03-cheapest-screws | staff | get_product | get_product | ✅ | ✅ | – | Tool name hidden in the UI; audit log confirms one get_prod… |
| s04-log-a-sale | staff | record_stock_movement | record_stock_movement | ✅ | – | – | Ran (claude.ai offered no approval step for a non-destructi… |
| s05-damaged-bulbs | staff | record_stock_movement | get_product, record_stock_movement | ✅ | – | – | Ran; looked the product up first; 34 -> 31. Data reset afte… |
| s06-customer-return | staff | record_stock_movement / list_stock / get_product | list_stock, record_stock_movement | ✅ | – | – | Found HH-TMS-5 by searching "tape" (stock table shown), the… |
| s10-late-orders | staff | list_purchase_orders | list_purchase_orders | ✅ | – | – | Tool name hidden in the UI; audit log confirms one call. PO… |
| s11-show-an-order | staff | get_purchase_order | get_purchase_order | ✅ | – | po-card ✅ | One call; PO card with Receive button, correct. |
| m01-overview | manager | get_inventory_dashboard | list_purchase_orders, list_purchase_ord… | ✅ | – | kpi-dashboard ✅ | Skill read first again; 5 read-only calls (from the audit l… |
| m13-plan-usage | manager | get_my_plan | get_my_plan | ✅ | – | plan-usage ✅ | Team, 9 of 15,000 tool calls; one call, one screen. |

### Confusions

None among the recorded cases.
