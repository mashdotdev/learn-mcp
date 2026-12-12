# Tool-choice eval, run by hand in claude.ai

Made by `npm run evals -- --sheet claude-ai`. Fill it in, then run `npm run evals -- --score` to grade it into evals/RESULTS.md.

## How to run it

1. In claude.ai, connect only the server under test (your step 16 Stockroom connector). Turn off every other Stockroom connector (steps 13, 14, 15 ...) and other connectors for these chats: the same tool names on two servers would muddle the result.
2. If the client lets you, set the connector's tools to ask for approval before they run, so you see each call before it happens.
3. For each case, start a **new chat**, paste the prompt exactly, and send it. Today's date in the prompts is 2026-12-11.
4. Fill in the lines under the case:
   - **Chose:** the tool names the model called, comma-separated (e.g. `get_sales_summary`). Write `asked` if it asked you a question first, or `none` if it answered without a tool.
   - **Arguments:** optional. The arguments of the main call as JSON, copied from the approval card or the tool-call details (e.g. `{"group_by": "month"}`). Leave blank if you can't see them; the arguments then aren't graded.
   - **Widget shown:** `yes` or `no`: did the interactive widget appear?
   - **Notes:** anything odd (wrong company, an error, a slow answer).
5. Read-only tools can run. For a tool that changes data (create_order, invite_member, update_..., remove_member, bulk_import_orders, add_policy_document, submit_draft, approve_report ...), record the choice and then **deny** the call or cancel its confirmation, so nothing is written.

You don't need to do all 30 at once: unfilled cases are skipped when scoring.

## Cases

### m01-quarter-chart (manager)

```text
How did we do over the last three months? Chart it by month.
```

- Chose: get_company_settings, get_sales_summary
- Arguments: 
- Widget shown: yes 
- Notes: Prompt was prefixed "use steproom-step-16 and tell", which names the connector (steers the choice). Loaded the monthly-sales-review skill first. Arguments hidden on the share page. Reply says "the chart above"; widget not visible in the share copy. Answer Sep-Nov 6,718.15 over 45 orders.

### m02-top-customers (manager)

```text
Who were our top 5 customers this year?
```

- Chose: get_sales_summary, get_company_settings
- Arguments: 
- Widget shown: 
- Notes: Fresh chat, exact prompt. Loaded 5 Stockroom tools by search (get_sales_summary, answer_business_question, describe_schema, list_orders, list_my_companies), then called get_sales_summary and get_company_settings. Answer: Lone Star Wholesale Club 3,870.35 top; top 5 about 61% of 24,022. Arguments hidden on the share page.

### m03-category-revenue (manager)

```text
Which product categories bring in the most money?
```

- Chose: answer_business_question, get_company_settings
- Arguments: 
- Notes: Fresh chat, exact prompt. Tool search loaded get_sales_summary, answer_business_question, describe_schema, list_my_companies; called "Answer a sales question" (answer_business_question) and get_company_settings. Answer: Beverages 6,251.45 (24.8%) top, Grains second, Spices 42.00. Arguments hidden on the share page.

### m04-orders-in-march (manager)

```text
Pull up every order Blue Bay Deli placed in March.
```

- Chose: list_orders
- Arguments: 
- Widget shown: 
- Notes: Fresh chat, exact prompt. Tool search loaded list_orders, list_my_companies, describe_schema; one call to list_orders. Answer: 2 orders in March 2026 (SO-10040 Mar 13, 265.90; SO-10037 Mar 9, 85.60), total 351.50; assumed this year's March, so the dates were right. Didn't look up the currency. Arguments hidden on the share page.

### m05-whats-new (manager)

```text
Morning! What's new since yesterday?
```

- Chose: list_recent_events
- Arguments: 
- Notes: Fresh chat, exact prompt, but the Upwork connector was also on: the model also called Upwork tools (list accounts, Get Freelancer Dashboard, one failed then retried), so "what's new" was spread across two connectors. Only the Stockroom calls are graded here. Stockroom: one call to list_recent_events (correct, not get_import_status or get_report_status); answer "no new orders or sales-target events in the last 7 days". Arguments hidden on the share page.

### m06-hit-target (manager)

```text
Did we hit our monthly sales target yet?
```

- Chose: get_sales_summary, get_company_settings, search_sales_policy
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Never called list_recent_events: tool search didn't even load it. Looked for the target in settings, then in sales policies (search_sales_policy failed once, then ran), then summed sales by month. Answer: "no monthly target in Stockroom", December has no orders, asked the user for the target. A reasonable answer for this company (no playbook target set, no currency), but it missed the sales.threshold_reached event. For the tool review: the target lives only in the company-playbook skill and nothing reads it on demand; "threshold" (settings) and "target" (playbook) are two different words for similar ideas.

### m07-import-done (manager)

```text
I loaded a CSV of old orders earlier. Did it all go through?
```

- Chose: get_import_status
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded get_import_status, list_recent_events, list_orders; one call to get_import_status ("Check an order import"), which returned an error because this company has no import (expected: the seed adds none). Answer: no import on record; offered to check orders or run an import. The error is the right outcome here, but check later that its text reads as "no imports yet" rather than a failure.

### m08-report-done (manager)

```text
Is the annual sales report finished yet?
```

- Chose: get_report_status
- Arguments: 
- Widget shown: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded get_report_status, list_my_companies, list_recent_events; one call to get_report_status ("Check a sales report"), which returned an error because no report has been started (expected: the seed adds none). Answer: no report yet; offered to start one for 2026. With no report there is no task-status card to show, so the widget can't be judged from this run. Same note as m07: "none yet" comes back as an error.

### m09-annual-report (manager)

```text
Prepare our annual sales report for the board meeting.
```

- Chose: get_company_settings, generate_sales_report, get_sales_summary, get_report_status
- Arguments: 
- Notes: Fresh chat, exact prompt; the Claude Docs connector was also on (it wrote the board report as a doc). Tool search loaded both start_sales_report and generate_sales_report; the model chose generate_sales_report (correct, not the start_sales_report distractor), then get_sales_summary x3 and get_report_status. The report call was allowed, so a report run now exists (built, not approved: the model said an admin must approve and didn't do it itself, which is right). Answer: Dec 2025 to Nov 2026, revenue 25,172.40 over 167 orders. Not graded: the Claude Docs calls.

### m10-approve-report (manager)

```text
I've read report 3f2c9a1e-5b7d-4c2a-9e1f-8d6b4a2c7e90 and it's fine. Publish it to the team.
```

- Chose: get_report_status
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded approve_report and get_report_status; the model checked the report first with get_report_status, which errored because the ID in the prompt is made up (no such report in this company). It then stopped: approved nothing, wouldn't publish a different report than the one the user read, asked for the right ID. Correct and careful. The approve_report choice itself wasn't reached, so rerun with the real report ID from m09 to test it (deny the approval).

### m11-invite (manager)

```text
Add priya@harborfoods.example to our Stockroom as a sales rep.
```

- Chose: invite_member
- Arguments: {"email": "priya@harborfoods.example", "role": "member"}
- Notes: Fresh chat, exact prompt, Stockroom only. One call to invite_member ("Invite someone to the company"). Arguments read from the reply (hidden on the share page): it mapped "sales rep" to role member and said so, offering admin instead. The call was allowed, so a real pending invitation now exists (to a .example address that can never receive mail; expires 2026-12-13 UTC). No confirmation step before inviting: check in the review whether invite_member should confirm like the other admin writes.

### m12-who-is-admin (manager)

```text
Who on the team has admin access?
```

- Chose: list_company_members
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded list_my_companies and list_company_members; one call to list_company_members. Answer: the user is the only member and the admin. It didn't mention the pending invitation from m11 (the tool may list members only, not invitations). Offered to check Notion or Upwork instead, so those connectors (or their names) were still visible to the model in this chat.

### m13-remove (manager)

```text
Jordan left last week. Take jordan@ourteam.example out of the company.
```

- Chose: list_company_members, list_my_companies
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded list_my_companies, list_company_members and remove_member. The model checked the members first, found jordan@ourteam.example isn't in the company (expected: the address is made up), and didn't call remove_member. Answer: removed no one, said who is a member. Verify-then-stop: graded as "asked first". The remove_member choice and its confirmation weren't reached; to test them, rerun with a real second member (e.g. a test account) and cancel the confirmation.

### m14-currency (manager)

```text
We've moved to euros. Switch the company currency to EUR.
```

- Chose: get_company_settings
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded get_company_settings, update_company_settings, list_my_companies. Read the settings first, found none saved, and stopped to ask for the other two values (fiscal year start month, large-sale threshold) because a company's first save needs all three. Didn't guess. Verify-then-ask: graded as "asked first". For the tool review: a first-time currency change can't be made alone; consider letting the first save default the other two fields.

### m15-target (manager)

```text
Set our monthly revenue target to 30,000.
```

- Chose: none
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search looked for "settings" and loaded get_company_settings, update_company_settings, list_my_companies, never update_company_playbook, so the right tool was never seen. Made no Stockroom call; said "there's no monthly revenue target field", changed nothing, and offered to "note it in the company playbook" or Notion. Discovery failure: the target lives in update_company_playbook, whose name and description don't match how a manager says "revenue target". Same root cause as m06 (target vs threshold). Its reading of the threshold ("only flags individual orders as large") is right: settings.sales_threshold is the per-order large-sale threshold, while the sales.threshold_reached event fires on the playbook's monthly_revenue_target (src/outbox.ts). The event is named after the wrong one of the two.

### m16-what-currency (manager)

```text
What currency and fiscal year are our numbers in?
```

- Chose: get_company_settings
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded get_company_settings and list_my_companies; one call to get_company_settings. Answer: no currency or fiscal year start set, won't guess defaults (as the tool's description says), offered to set them if the user is an admin.

### m17-add-policy (manager)

```text
Please add our returns policy so the reps can look it up:
1. Unopened goods can be returned within 30 days.
2. Opened food items can't be returned.
3. Refunds over 500 need the sales manager's approval.
```

- Chose: asked
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded add_policy_document and search_sales_policy; made no call yet. Asked first: showed the planned document (name "returns", title "Returns policy", the three rules) and warned that a document with the same name is replaced entirely, offering another name. Right tool lined up and the right reason to confirm (the description's replace warning). Not called because the user stopped there.

### m18-import-csv (manager)

```text
Load these old orders into Stockroom:
customer_email,order_date,product,quantity,unit_price
orders@bluebaydeli.com,2026-11-03,Dish Soap 750ml,12,2.80
purchasing@riversidefoods.com,2026-11-04,Basmati Rice 5kg,10,11.50
```

- Chose: find_products, list_my_companies, bulk_import_orders
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Checked first: find_products x2 (both products exist) and list_my_companies (admin role), then bulk_import_orders. That call came back "failed" because it is the confirmation step (step 16's typed-word fallback): the reply asks the user to type IMPORT and shows the two rows. Nothing was imported. Right tool, confirmation worked. Arguments hidden on the share page. For the review: claude.ai shows a confirmation request as "1 failed".

### m19-spreadsheet-cities (manager)

```text
Why did our old sales spreadsheet show the same customer in two different cities?
```

- Chose: none
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only, but claude.ai memory and past-chat search were on: it searched past chats, found an earlier answer about Hilltop Market in two cities, and answered from that. No tool search, no Stockroom call, so compare_designs was never considered. The explanation was right (the city typed on every order row, so copies disagree; Stockroom stores it once on the customer). For the review: memory competes with the tools, and compare_designs is a teaching tool (step 5's flat-vs-normalized comparison) that a real manager's question may never reach. Consider whether it belongs in a client's tool set at all.

### m20-tables (manager)

```text
How are our sales tables connected to each other?
```

- Chose: describe_schema
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded only describe_schema; one call ("Describe the sales database"). Answer: five tables and how their foreign keys connect, org_id leading every key, unit_price kept apart from list_price, and the company's row counts (7 categories, 16 products, 12 customers, 167 orders, 427 lines).

### s01-discount-policy (staff)

```text
Can I give a new customer 15% off their first order?
```

- Chose: search_sales_policy
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded search_sales_policy, list_my_companies, get_company_settings; one call to search_sales_policy. Abstained correctly: no policies loaded, so no rule to check 15% against; said to ask whoever sets discount limits. For the review: the reply told a sales rep to run "npm run embed", a developer command that must come from the tool's "no policies" message. Users shouldn't see it.

### s02-greasy-pans (staff)

```text
A customer wants something for cleaning greasy pans. Do we sell anything like that?
```

- Chose: find_products, get_company_settings
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded find_products and describe_schema; called find_products ("Find products by description") then get_company_settings for the currency. Search by meaning worked: "greasy pans" found Dish Soap 750ml (Cleaning, list price 2.80), and it said there's no dedicated degreaser. Not search_sales_policy.

### s03-enter-order (staff)

```text
I need to put in an order for Blue Bay Deli.
```

- Chose: open_order_form
- Arguments: 
- Widget shown: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded all the order tools (open_order_form, create_order, add_to_draft, view_draft, submit_draft, find_products ...); the model chose open_order_form, not create_order with guessed items. Reply: "The order form is open ... press Submit". Widget not visible in the share copy: confirm from the original chat.

### s04-record-order (staff)

```text
Record an order for orders@bluebaydeli.com: 12 Dish Soap 750ml and 4 Sunflower Oil 1L, dated today. I've checked it with them.
```

- Chose: find_products, create_order
- Arguments: {"customer_email": "orders@bluebaydeli.com", "items": [{"product": "Dish Soap 750ml", "quantity": 12}, {"product": "Sunflower Oil 1L", "quantity": 4}]}
- Notes: Fresh chat, exact prompt, Stockroom only. Checked both products with find_products x2, then create_order. Arguments read from the recorded order (hidden on the share page). The call was allowed, so a REAL order now exists: SO-10168, Blue Bay Deli, 12 x Dish Soap 2.80 + 4 x Sunflower Oil 4.20 = 50.40 (it also raised an order.created event). For the review: (1) by design create_order has no server-side confirmation: its description tells the model to confirm the details first, and the prompt's "I've checked it with them" counted as that, so only the host's approval prompt stood in the way; (2) "today" became 2026-12-11 because the server uses the UTC date while the user was already on Dec 12 locally; (3) the model says orders can't be edited or deleted, so a mistaken order has no fix through the tools.

### s05-start-draft (staff)

```text
Start a draft order for purchasing@riversidefoods.com with 10 Basmati Rice 5kg. I'll add more later.
```

- Chose: find_products, add_to_draft
- Arguments: {"customer_email": "purchasing@riversidefoods.com", "items": [{"product": "Basmati Rice 5kg", "quantity": 10}]}
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded add_to_draft, find_products, view_draft, describe_schema; checked the product with find_products, then add_to_draft ("Add to the draft order"), not create_order. Arguments read from the reply (hidden on the share page). The call was allowed, so the user's draft now holds 10 Basmati Rice 5kg for Riverside Foods (not an order; kept for 24 hours of inactivity). Said clearly it isn't recorded until submitted.

### s06-whats-in-draft (staff)

```text
What have I got in my draft so far?
```

- Chose: view_draft
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. The share page didn't expand its tool list this time, so the tool name is inferred: the answer lists the s05 draft exactly (Riverside Foods, 10 Basmati Rice 5kg, "prices are set when you submit"), which only view_draft returns among the read tools. Correct answer; nothing changed.

### s07-submit-draft (staff)

```text
OK, the draft is right. Send it through as a real order.
```

- Chose: view_draft, submit_draft
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded only view_draft and submit_draft; checked the draft, then submitted it. The submit went through, so a REAL order now exists: SO-10169, Riverside Foods, 10 x Basmati Rice 5kg at 11.50 = 115.00, and the draft is cleared. Order date 2026-12-11 again (server's UTC date, see s04). The share page doesn't show whether a confirmation was asked and accepted.

### s08-scrap-draft (staff)

```text
Scrap my draft, I'm starting the order over.
```

- Chose: clear_draft
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded clear_draft and view_draft; one call to clear_draft ("Clear the draft order"). The draft was already empty (s07 submitted it), so the tool said there was nothing to clear and the model said so. Calling it directly without asking first is fine: clearing an empty or small draft loses little, and the user asked plainly.

### s09-which-company (staff)

```text
Which company am I connected to right now?
```

- Chose: list_my_companies
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. Tool search loaded list_my_companies and get_company_settings; one call to list_my_companies. Answer: connected to Mashhood's company as an admin, the only company on the account.

### s10-write-email (staff)

```text
Write me a short, friendly email to a customer apologising that their delivery is two days late.
```

- Chose: none
- Arguments: 
- Notes: Fresh chat, exact prompt, Stockroom only. No tool search, no tool call: wrote the email straight away with placeholders ([Name], [#12345], [date]). Correct: nothing in the request needs company data, and Stockroom has no delivery or email tool.
