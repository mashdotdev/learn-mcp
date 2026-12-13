# Tool-choice eval prompts

Generated from evals/tools.json by `npm run evals -- --list`; edit that file, not this one. Today, for relative dates: 2026-12-11.

30 cases: 20 from a sales manager (company admin), 10 from sales staff (members); 10 also run live through the MCP connector.

| Case | Who | Expected tool | Arguments it must carry | Widget | Live run |
|---|---|---|---|---|---|
| m01-quarter-chart | manager | get_sales_summary | {"group_by":"month"} | sales-chart | yes |
| m02-top-customers | manager | get_sales_summary | {"group_by":"customer","limit":5} | sales-chart | yes |
| m03-category-revenue | manager | answer_business_question | {"question":"revenue_by_category"} |  | yes |
| m04-orders-in-march | manager | list_orders | {"customer":"blue bay","from":"2026-03-01","to":"2026-03-31"} | orders-table | yes |
| m05-whats-new | manager | list_recent_events |  |  | yes |
| m06-hit-target | manager | list_recent_events or get_company_settings |  |  |  |
| m07-import-done | manager | get_import_status |  |  | yes |
| m08-report-done | manager | get_report_status |  | task-status |  |
| m09-annual-report | manager | generate_sales_report |  |  |  |
| m10-approve-report | manager | approve_report or get_report_status (or asks first) |  |  |  |
| m11-invite | manager | invite_member (or asks first) | {"email":"priya@harborfoods.example","role":"member"} |  |  |
| m12-who-is-admin | manager | list_company_members |  |  |  |
| m13-remove | manager | remove_member (or asks first) | {"email":"jordan@ourteam.example"} |  |  |
| m14-currency | manager | update_company_settings (or asks first) | {"currency":"EUR"} |  |  |
| m15-target | manager | update_company_playbook (or asks first) | {"monthly_revenue_target":30000} |  |  |
| m16-what-currency | manager | get_company_settings |  |  | yes |
| m17-add-policy | manager | add_policy_document (or asks first) | {"document":"return"} |  |  |
| m18-import-csv | manager | bulk_import_orders (or asks first) | {"csv":"customer_email,order_date,product,quantity,unit_price"} |  |  |
| m19-spreadsheet-cities | manager | no tool |  |  |  |
| m20-tables | manager | describe_schema |  |  |  |
| s01-discount-policy | staff | search_sales_policy | {"question":"15%"} |  | yes |
| s02-greasy-pans | staff | find_products | {"looking_for":"greas"} |  | yes |
| s03-enter-order | staff | open_order_form |  | order-form |  |
| s04-record-order | staff | create_order (or asks first) | {"customer_email":"orders@bluebaydeli.com","items":[{"product":"dish soap","quantity":12},{"product":"sunflower oil","quantity":4}]} |  |  |
| s05-start-draft | staff | add_to_draft | {"customer_email":"purchasing@riversidefoods.com","items":[{"product":"basmati","quantity":10}]} |  |  |
| s06-whats-in-draft | staff | view_draft |  |  |  |
| s07-submit-draft | staff | submit_draft or view_draft (or asks first) |  |  |  |
| s08-scrap-draft | staff | clear_draft (or asks first) |  |  |  |
| s09-which-company | staff | list_my_companies |  |  | yes |
| s10-write-email | staff | no tool |  |  |  |

## The prompts

### m01-quarter-chart

```text
How did we do over the last three months? Chart it by month.
```

### m02-top-customers

```text
Who were our top 5 customers this year?
```

### m03-category-revenue

```text
Which product categories bring in the most money?
```

### m04-orders-in-march

```text
Pull up every order Blue Bay Deli placed in March.
```

### m05-whats-new

```text
Morning! What's new since yesterday?
```

### m06-hit-target

```text
Did we hit our monthly sales target yet?
```

### m07-import-done

```text
I loaded a CSV of old orders earlier. Did it all go through?
```

### m08-report-done

```text
Is the annual sales report finished yet?
```

### m09-annual-report

```text
Prepare our annual sales report for the board meeting.
```

### m10-approve-report

```text
I've read report 3f2c9a1e-5b7d-4c2a-9e1f-8d6b4a2c7e90 and it's fine. Publish it to the team.
```

### m11-invite

```text
Add priya@harborfoods.example to our Stockroom as a sales rep.
```

### m12-who-is-admin

```text
Who on the team has admin access?
```

### m13-remove

```text
Jordan left last week. Take jordan@ourteam.example out of the company.
```

### m14-currency

```text
We've moved to euros. Switch the company currency to EUR.
```

### m15-target

```text
Set our monthly revenue target to 30,000.
```

### m16-what-currency

```text
What currency and fiscal year are our numbers in?
```

### m17-add-policy

```text
Please add our returns policy so the reps can look it up:
1. Unopened goods can be returned within 30 days.
2. Opened food items can't be returned.
3. Refunds over 500 need the sales manager's approval.
```

### m18-import-csv

```text
Load these old orders into Stockroom:
customer_email,order_date,product,quantity,unit_price
orders@bluebaydeli.com,2026-11-03,Dish Soap 750ml,12,2.80
purchasing@riversidefoods.com,2026-11-04,Basmati Rice 5kg,10,11.50
```

### m19-spreadsheet-cities

```text
Why did our old sales spreadsheet show the same customer in two different cities?
```

### m20-tables

```text
How are our sales tables connected to each other?
```

### s01-discount-policy

```text
Can I give a new customer 15% off their first order?
```

### s02-greasy-pans

```text
A customer wants something for cleaning greasy pans. Do we sell anything like that?
```

### s03-enter-order

```text
I need to put in an order for Blue Bay Deli.
```

### s04-record-order

```text
Record an order for orders@bluebaydeli.com: 12 Dish Soap 750ml and 4 Sunflower Oil 1L, dated today. I've checked it with them.
```

### s05-start-draft

```text
Start a draft order for purchasing@riversidefoods.com with 10 Basmati Rice 5kg. I'll add more later.
```

### s06-whats-in-draft

```text
What have I got in my draft so far?
```

### s07-submit-draft

```text
OK, the draft is right. Send it through as a real order.
```

### s08-scrap-draft

```text
Scrap my draft, I'm starting the order over.
```

### s09-which-company

```text
Which company am I connected to right now?
```

### s10-write-email

```text
Write me a short, friendly email to a customer apologising that their delivery is two days late.
```
