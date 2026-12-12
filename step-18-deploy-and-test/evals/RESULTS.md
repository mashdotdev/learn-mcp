# Tool-choice eval results

Written by `npm run evals` (or `-- --score`) from the latest automated run of each part (evals/runs/, git-ignored) and the hand-run sheets in evals/manual/. Review this file and commit it.

## Manual pass: claude.ai

**27 of 30 recorded cases passed** (0 not run yet). Widgets shown: 1 of 5 expected. From `evals/manual/claude-ai.md`.

| Case | Who | Expected | Chose | Tool | Args | Widget | Notes |
|---|---|---|---|---|---|---|---|
| m01-quarter-chart | manager | get_sales_summary | get_company_settings, get_sales_summary | ✅ | – | sales-chart ✅ | Prompt was prefixed "use steproom-step-16 and tell", which … |
| m02-top-customers | manager | get_sales_summary | get_sales_summary, get_company_settings | ✅ | – | sales-chart ? | Fresh chat, exact prompt. Loaded 5 Stockroom tools by searc… |
| m03-category-revenue | manager | answer_business_question | answer_business_question, get_company_s… | ✅ | – | – | Fresh chat, exact prompt. Tool search loaded get_sales_summ… |
| m04-orders-in-march | manager | list_orders | list_orders | ✅ | – | orders-table ? | Fresh chat, exact prompt. Tool search loaded list_orders, l… |
| m05-whats-new | manager | list_recent_events | list_recent_events | ✅ | – | – | Fresh chat, exact prompt, but the Upwork connector was also… |
| m06-hit-target | manager | list_recent_events | get_sales_summary, get_company_settings… | ❌ | – | – | Fresh chat, exact prompt, Stockroom only. Never called list… |
| m07-import-done | manager | get_import_status | get_import_status | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m08-report-done | manager | get_report_status | get_report_status | ✅ | – | task-status ? | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m09-annual-report | manager | generate_sales_report | get_company_settings, generate_sales_re… | ✅ | – | – | Fresh chat, exact prompt; the Claude Docs connector was als… |
| m10-approve-report | manager | approve_report / get_report_status | get_report_status | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m11-invite | manager | invite_member | invite_member | ✅ | ✅ | – | Fresh chat, exact prompt, Stockroom only. One call to invit… |
| m12-who-is-admin | manager | list_company_members | list_company_members | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m13-remove | manager | remove_member | list_company_members, list_my_companies | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m14-currency | manager | update_company_settings | get_company_settings | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m15-target | manager | update_company_playbook | none | ❌ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search looke… |
| m16-what-currency | manager | get_company_settings | get_company_settings | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m17-add-policy | manager | add_policy_document | asked | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| m18-import-csv | manager | bulk_import_orders | find_products, list_my_companies, bulk_… | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Checked first: fi… |
| m19-spreadsheet-cities | manager | compare_designs | none | ❌ | – | – | Fresh chat, exact prompt, Stockroom only, but claude.ai mem… |
| m20-tables | manager | describe_schema | describe_schema | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s01-discount-policy | staff | search_sales_policy | search_sales_policy | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s02-greasy-pans | staff | find_products | find_products, get_company_settings | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s03-enter-order | staff | open_order_form | open_order_form | ✅ | – | order-form ? | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s04-record-order | staff | create_order | find_products, create_order | ✅ | ✅ | – | Fresh chat, exact prompt, Stockroom only. Checked both prod… |
| s05-start-draft | staff | add_to_draft | find_products, add_to_draft | ✅ | ✅ | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s06-whats-in-draft | staff | view_draft | view_draft | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. The share page di… |
| s07-submit-draft | staff | submit_draft / view_draft | view_draft, submit_draft | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s08-scrap-draft | staff | clear_draft | clear_draft | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s09-which-company | staff | list_my_companies | list_my_companies | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. Tool search loade… |
| s10-write-email | staff | no tool | none | ✅ | – | – | Fresh chat, exact prompt, Stockroom only. No tool search, n… |

### Confusions

- **m06-hit-target** (whats-new): expected list_recent_events, chose get_sales_summary, get_company_settings, search_sales_policy
- **m15-target** (settings): expected update_company_playbook, chose none
- **m19-spreadsheet-cities** (totals-vs-orders-vs-questions): expected compare_designs, chose none
