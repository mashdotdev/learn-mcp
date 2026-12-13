# Tool-choice eval, run by hand in ChatGPT

Made by `npm run evals -- --sheet chatgpt`. Fill it in, then run `npm run evals -- --score` to grade it into evals/RESULTS.md.

## How to run it

1. In ChatGPT, connect only the server under test (your step 16 Stockroom connector). Turn off every other Stockroom connector (steps 13, 14, 15 ...) and other connectors for these chats: the same tool names on two servers would muddle the result.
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

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### m02-top-customers (manager)

```text
Who were our top 5 customers this year?
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### m03-category-revenue (manager)

```text
Which product categories bring in the most money?
```

- Chose: 
- Arguments: 
- Notes: 

### m04-orders-in-march (manager)

```text
Pull up every order Blue Bay Deli placed in March.
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### m05-whats-new (manager)

```text
Morning! What's new since yesterday?
```

- Chose: 
- Arguments: 
- Notes: 

### m06-hit-target (manager)

```text
Did we hit our monthly sales target yet?
```

- Chose: 
- Arguments: 
- Notes: 

### m07-import-done (manager)

```text
I loaded a CSV of old orders earlier. Did it all go through?
```

- Chose: 
- Arguments: 
- Notes: 

### m08-report-done (manager)

```text
Is the annual sales report finished yet?
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### m09-annual-report (manager)

```text
Prepare our annual sales report for the board meeting.
```

- Chose: 
- Arguments: 
- Notes: 

### m10-approve-report (manager)

```text
I've read report 3f2c9a1e-5b7d-4c2a-9e1f-8d6b4a2c7e90 and it's fine. Publish it to the team.
```

- Chose: 
- Arguments: 
- Notes: 

### m11-invite (manager)

```text
Add priya@harborfoods.example to our Stockroom as a sales rep.
```

- Chose: 
- Arguments: 
- Notes: 

### m12-who-is-admin (manager)

```text
Who on the team has admin access?
```

- Chose: 
- Arguments: 
- Notes: 

### m13-remove (manager)

```text
Jordan left last week. Take jordan@ourteam.example out of the company.
```

- Chose: 
- Arguments: 
- Notes: 

### m14-currency (manager)

```text
We've moved to euros. Switch the company currency to EUR.
```

- Chose: 
- Arguments: 
- Notes: 

### m15-target (manager)

```text
Set our monthly revenue target to 30,000.
```

- Chose: 
- Arguments: 
- Notes: 

### m16-what-currency (manager)

```text
What currency and fiscal year are our numbers in?
```

- Chose: 
- Arguments: 
- Notes: 

### m17-add-policy (manager)

```text
Please add our returns policy so the reps can look it up:
1. Unopened goods can be returned within 30 days.
2. Opened food items can't be returned.
3. Refunds over 500 need the sales manager's approval.
```

- Chose: 
- Arguments: 
- Notes: 

### m18-import-csv (manager)

```text
Load these old orders into Stockroom:
customer_email,order_date,product,quantity,unit_price
orders@bluebaydeli.com,2026-11-03,Dish Soap 750ml,12,2.80
purchasing@riversidefoods.com,2026-11-04,Basmati Rice 5kg,10,11.50
```

- Chose: 
- Arguments: 
- Notes: 

### m19-spreadsheet-cities (manager)

```text
Why did our old sales spreadsheet show the same customer in two different cities?
```

- Chose: 
- Arguments: 
- Notes: 

### m20-tables (manager)

```text
How are our sales tables connected to each other?
```

- Chose: 
- Arguments: 
- Notes: 

### s01-discount-policy (staff)

```text
Can I give a new customer 15% off their first order?
```

- Chose: 
- Arguments: 
- Notes: 

### s02-greasy-pans (staff)

```text
A customer wants something for cleaning greasy pans. Do we sell anything like that?
```

- Chose: 
- Arguments: 
- Notes: 

### s03-enter-order (staff)

```text
I need to put in an order for Blue Bay Deli.
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### s04-record-order (staff)

```text
Record an order for orders@bluebaydeli.com: 12 Dish Soap 750ml and 4 Sunflower Oil 1L, dated today. I've checked it with them.
```

- Chose: 
- Arguments: 
- Notes: 

### s05-start-draft (staff)

```text
Start a draft order for purchasing@riversidefoods.com with 10 Basmati Rice 5kg. I'll add more later.
```

- Chose: 
- Arguments: 
- Notes: 

### s06-whats-in-draft (staff)

```text
What have I got in my draft so far?
```

- Chose: 
- Arguments: 
- Notes: 

### s07-submit-draft (staff)

```text
OK, the draft is right. Send it through as a real order.
```

- Chose: 
- Arguments: 
- Notes: 

### s08-scrap-draft (staff)

```text
Scrap my draft, I'm starting the order over.
```

- Chose: 
- Arguments: 
- Notes: 

### s09-which-company (staff)

```text
Which company am I connected to right now?
```

- Chose: 
- Arguments: 
- Notes: 

### s10-write-email (staff)

```text
Write me a short, friendly email to a customer apologising that their delivery is two days late.
```

- Chose: 
- Arguments: 
- Notes: 
