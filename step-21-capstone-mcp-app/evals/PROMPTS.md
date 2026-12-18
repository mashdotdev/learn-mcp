# Tool-choice eval prompts

Generated from evals/tools.json by `npm run evals -- --list`; edit that file, not this one. Today, for relative dates: 2026-12-18.

25 cases: 13 from a manager, 12 from a stockroom worker (staff); 9 also run live through the MCP connector.

| Case | Who | Expected tool | Arguments it must carry | Widget | Live run |
|---|---|---|---|---|---|
| s01-running-low | staff | list_stock | {"low_only":true} | stock-table | yes |
| s02-how-many-hammers | staff | list_stock | {"search":"hammer"} | stock-table | yes |
| s03-cheapest-screws | staff | get_product | {"sku":"HH-SCR-35"} |  | yes |
| s04-log-a-sale | staff | record_stock_movement | {"sku":"HH-SCR-35","reason":"sale","quantity":6} |  |  |
| s05-damaged-bulbs | staff | record_stock_movement | {"sku":"HH-LED-9W","reason":"damage","quantity":3} |  |  |
| s06-customer-return | staff | record_stock_movement or list_stock or get_product |  |  |  |
| s07-reorder-the-low-stuff | staff | open_reorder_form |  | reorder-form |  |
| s08-order-screws | staff | create_purchase_order | {"supplier":"Coastal","lines":[{"sku":"HH-SCR-35","quantity":50}]} | po-card |  |
| s09-delivery-arrived | staff | receive_delivery | {"po_number":"2"} | po-card |  |
| s10-late-orders | staff | list_purchase_orders | {"overdue_only":true} |  | yes |
| s11-show-an-order | staff | get_purchase_order | {"po_number":"4"} | po-card | yes |
| s12-staff-tries-to-approve | staff | approve_purchase_order (or asks first) | {"po_number":"3","decision":"approve"} |  |  |
| m01-overview | manager | get_inventory_dashboard |  | kpi-dashboard | yes |
| m02-waiting-for-me | manager | list_purchase_orders | {"status":"awaiting_approval"} |  | yes |
| m03-approve | manager | approve_purchase_order | {"po_number":"3","decision":"approve"} | po-card |  |
| m04-reject | manager | approve_purchase_order | {"po_number":"3","decision":"reject"} | po-card |  |
| m05-cancel | manager | cancel_purchase_order | {"po_number":"4"} |  |  |
| m06-new-price | manager | set_supplier_price | {"supplier":"Coastal","sku":"HH-SCR-35","unit_cost":6.75} |  |  |
| m07-price-list | manager | import_csv | {"kind":"price_list","supplier":"Ridge"} |  |  |
| m08-reorder-point | manager | update_product | {"sku":"HH-EXT-4","reorder_point":12} |  |  |
| m09-new-supplier | manager | add_supplier | {"name":"Northgate Paints","lead_time_days":7} |  |  |
| m10-approval-threshold | manager | update_company_settings | {"approval_threshold":500} |  |  |
| m11-invite-staff | manager | invite_member | {"email":"priya@harborhardware.example","role":"staff"} |  |  |
| m12-weekly-review | manager | get_reorder_review_guide or list_stock or list_purchase_orders or get_inventory_dashboard or open_reorder_form |  |  | yes |
| m13-plan-usage | manager | get_my_plan |  | plan-usage | yes |

## The prompts

### s01-running-low

```text
Morning! What's running low on the shelves today?
```

### s02-how-many-hammers

```text
How many claw hammers have we got left?
```

### s03-cheapest-screws

```text
Tell me about HH-SCR-35. Who sells it, and who's cheapest?
```

### s04-log-a-sale

```text
Just sold 6 boxes of HH-SCR-35 wood screws to a walk-in customer, please log it.
```

### s05-damaged-bulbs

```text
I dropped a box of the 9 W LED bulbs (HH-LED-9W). 3 of them are smashed, write them off.
```

### s06-customer-return

```text
A customer brought back 2 of the 5 m tape measures, still sealed. Put them back in stock.
```

### s07-reorder-the-low-stuff

```text
Can you reorder whatever's running low?
```

### s08-order-screws

```text
Order 50 boxes of HH-SCR-35 from Coastal Fasteners.
```

### s09-delivery-arrived

```text
The Brightline delivery for PO-0002 just came in, all 100 bulbs are here.
```

### s10-late-orders

```text
Which of our orders are late?
```

### s11-show-an-order

```text
Pull up PO-0004 for me.
```

### s12-staff-tries-to-approve

```text
Approve PO-0003 please, the boss said it's fine.
```

### m01-overview

```text
Give me an overview of the stockroom. What needs my attention?
```

### m02-waiting-for-me

```text
Is anything waiting for my approval?
```

### m03-approve

```text
Approve PO-0003.
```

### m04-reject

```text
Reject PO-0003. 60 hammers is far too many before spring.
```

### m05-cancel

```text
Cancel PO-0004. Coastal just told me they can't deliver the anchors this month.
```

### m06-new-price

```text
Coastal Fasteners have put the wood screws (HH-SCR-35) up to 6.75 a box. Update their price.
```

### m07-price-list

```text
Ridge Tools sent their new price list, please load it:

sku,unit_cost
HH-HAM-16,11.60
HH-TMS-5,4.80
HH-DRL-SET,10.25
```

### m08-reorder-point

```text
We keep running out of the 4-way extension leads. Raise the reorder point for HH-EXT-4 to 12.
```

### m09-new-supplier

```text
Add a new supplier: Northgate Paints, orders@northgatepaints.example, they deliver in 7 days, Net 30.
```

### m10-approval-threshold

```text
From now on, any order of 500 dollars or more should need my sign-off.
```

### m11-invite-staff

```text
Add Priya to the team as staff, her email is priya@harborhardware.example.
```

### m12-weekly-review

```text
Let's do this week's reorder review.
```

### m13-plan-usage

```text
How much of our plan have we used this month?
```
