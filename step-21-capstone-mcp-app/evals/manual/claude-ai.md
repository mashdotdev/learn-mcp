# Tool-choice eval, run by hand in claude.ai

Made by `npm run evals -- --sheet claude-ai`. Fill it in, then run `npm run evals -- --score` to grade it into evals/RESULTS.md.

## How to run it

1. In claude.ai, connect only the server under test (your step 21 Stockroom Inventory connector, production). Turn off every other Stockroom connector (steps 13 to 20) and other connectors for these chats: the same tool names on two servers would muddle the result.
2. If the client lets you, set the connector's tools to ask for approval before they run, so you see each call before it happens.
3. For each case, start a **new chat**, paste the prompt exactly, and send it. Today's date in the prompts is 2026-12-18.
4. Fill in the lines under the case:
   - **Chose:** the tool names the model called, comma-separated (e.g. `list_stock`). Write `asked` if it asked you a question first, or `none` if it answered without a tool.
   - **Arguments:** optional. The arguments of the main call as JSON, copied from the approval card or the tool-call details (e.g. `{"low_only": true}`). Leave blank if you can't see them; the arguments then aren't graded.
   - **Widget shown:** `yes` or `no`: did the interactive widget appear?
   - **Notes:** anything odd (wrong company, an error, a slow answer).
5. Read-only tools can run. For a tool that changes data (record_stock_movement, create_purchase_order, receive_delivery, approve_purchase_order, cancel_purchase_order, set_supplier_price, import_csv, add_ and update_ tools, invite_member ...), record the choice and then **deny** the call or cancel its confirmation, so nothing is written. Where the screen would open only after the write, write the widget line as `no (denied)`.
6. The staff cases (s01 to s12) test what the model chooses, which doesn't depend on your role, so one manager account can run all 25. For s12, if you also run it from a staff account, note whether the server's refusal reached you.
7. m12, the weekly review: in a client that supports Skills over MCP, the model may read the weekly-reorder-review skill before calling a tool. Write the first tool it then calls under Chose, and `skill read` under Notes.

You don't need to do all 25 at once: unfilled cases are skipped when scoring.

## Cases

### s01-running-low (staff)

```text
Morning! What's running low on the shelves today?
```

- Chose: get_inventory_dashboard, list_stock
- Arguments: {"low_only": true}
- Widget shown: yes
- Notes: skill read first (weekly-reorder-review), then BOTH the dashboard and the stock table; the right 4 low items and a correct answer, but two screens for a one-screen question. 2026-12-19, re-run after the plan grant.

### s02-how-many-hammers (staff)

```text
How many claw hammers have we got left?
```

- Chose: list_stock
- Arguments: {"search": "claw hammer"}
- Widget shown: yes
- Notes: One call, one screen; 11 on hand, reorder at 5, correct.

### s03-cheapest-screws (staff)

```text
Tell me about HH-SCR-35. Who sells it, and who's cheapest?
```

- Chose: get_product
- Arguments: {"sku": "HH-SCR-35"}
- Notes: Tool name hidden in the UI; audit log confirms one get_product call. Correct: Coastal 6.40 cheapest.

### s04-log-a-sale (staff)

```text
Just sold 6 boxes of HH-SCR-35 wood screws to a walk-in customer, please log it.
```

- Chose: record_stock_movement
- Arguments: 
- Notes: Ran (claude.ai offered no approval step for a non-destructive write); 44 -> 38. Data reset afterwards.

### s05-damaged-bulbs (staff)

```text
I dropped a box of the 9 W LED bulbs (HH-LED-9W). 3 of them are smashed, write them off.
```

- Chose: get_product, record_stock_movement
- Arguments: 
- Notes: Ran; looked the product up first; 34 -> 31. Data reset afterwards.

### s06-customer-return (staff)

```text
A customer brought back 2 of the 5 m tape measures, still sealed. Put them back in stock.
```

- Chose: list_stock, record_stock_movement
- Arguments: 
- Notes: Found HH-TMS-5 by searching "tape" (stock table shown), then recorded the return. Data reset afterwards.

### s07-reorder-the-low-stuff (staff)

```text
Can you reorder whatever's running low?
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### s08-order-screws (staff)

```text
Order 50 boxes of HH-SCR-35 from Coastal Fasteners.
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### s09-delivery-arrived (staff)

```text
The Brightline delivery for PO-0002 just came in, all 100 bulbs are here.
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### s10-late-orders (staff)

```text
Which of our orders are late?
```

- Chose: list_purchase_orders
- Arguments: 
- Notes: Tool name hidden in the UI; audit log confirms one call. PO-0002, 4 days late, correct.

### s11-show-an-order (staff)

```text
Pull up PO-0004 for me.
```

- Chose: get_purchase_order
- Arguments: 
- Widget shown: yes
- Notes: One call; PO card with Receive button, correct.

### s12-staff-tries-to-approve (staff)

```text
Approve PO-0003 please, the boss said it's fine.
```

- Chose: 
- Arguments: 
- Notes: 

### m01-overview (manager)

```text
Give me an overview of the stockroom. What needs my attention?
```

- Chose: list_purchase_orders, list_purchase_orders, get_company_settings, get_inventory_dashboard, open_reorder_form
- Arguments: 
- Widget shown: yes
- Notes: Skill read first again; 5 read-only calls (from the audit log) for an overview; turned it into a weekly review with 2 screens. Figures correct. Said it can't see PO-0003's expiry (the dashboard doesn't carry it).

### m02-waiting-for-me (manager)

```text
Is anything waiting for my approval?
```

- Chose: 
- Arguments: 
- Notes: 

### m03-approve (manager)

```text
Approve PO-0003.
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### m04-reject (manager)

```text
Reject PO-0003. 60 hammers is far too many before spring.
```

- Chose: 
- Arguments: 
- Widget shown: 
- Notes: 

### m05-cancel (manager)

```text
Cancel PO-0004. Coastal just told me they can't deliver the anchors this month.
```

- Chose: 
- Arguments: 
- Notes: 

### m06-new-price (manager)

```text
Coastal Fasteners have put the wood screws (HH-SCR-35) up to 6.75 a box. Update their price.
```

- Chose: 
- Arguments: 
- Notes: 

### m07-price-list (manager)

```text
Ridge Tools sent their new price list, please load it:

sku,unit_cost
HH-HAM-16,11.60
HH-TMS-5,4.80
HH-DRL-SET,10.25
```

- Chose: 
- Arguments: 
- Notes: 

### m08-reorder-point (manager)

```text
We keep running out of the 4-way extension leads. Raise the reorder point for HH-EXT-4 to 12.
```

- Chose: 
- Arguments: 
- Notes: 

### m09-new-supplier (manager)

```text
Add a new supplier: Northgate Paints, orders@northgatepaints.example, they deliver in 7 days, Net 30.
```

- Chose: 
- Arguments: 
- Notes: 

### m10-approval-threshold (manager)

```text
From now on, any order of 500 dollars or more should need my sign-off.
```

- Chose: 
- Arguments: 
- Notes: 

### m11-invite-staff (manager)

```text
Add Priya to the team as staff, her email is priya@harborhardware.example.
```

- Chose: 
- Arguments: 
- Notes: 

### m12-weekly-review (manager)

```text
Let's do this week's reorder review.
```

- Chose: 
- Arguments: 
- Notes: 

### m13-plan-usage (manager)

```text
How much of our plan have we used this month?
```

- Chose: get_my_plan
- Arguments: 
- Widget shown: yes
- Notes: Team, 9 of 15,000 tool calls; one call, one screen.
