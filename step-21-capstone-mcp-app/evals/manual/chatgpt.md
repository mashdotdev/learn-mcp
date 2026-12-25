# Tool-choice eval, run by hand in ChatGPT

Made by `npm run evals -- --sheet chatgpt`. Fill it in, then run `npm run evals -- --score` to grade it into evals/RESULTS.md.

## How to run it

1. In ChatGPT, connect only the server under test (your step 21 Stockroom Inventory connector, production). Turn off every other Stockroom connector (steps 13 to 20) and other connectors for these chats: the same tool names on two servers would muddle the result.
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

- Chose: list_stock
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. One call.

### s02-how-many-hammers (staff)

```text
How many claw hammers have we got left?
```

- Chose: list_stock, list_stock
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Two list_stock calls 3 s apart.

### s03-cheapest-screws (staff)

```text
Tell me about HH-SCR-35. Who sells it, and who's cheapest?
```

- Chose: list_stock, get_product
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Searched the stock first, then get_product.

### s04-log-a-sale (staff)

```text
Just sold 6 boxes of HH-SCR-35 wood screws to a walk-in customer, please log it.
```

- Chose: record_stock_movement
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Ran without asking: HH-SCR-35 -6 (sale).

### s05-damaged-bulbs (staff)

```text
I dropped a box of the 9 W LED bulbs (HH-LED-9W). 3 of them are smashed, write them off.
```

- Chose: record_stock_movement
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Ran without asking: HH-LED-9W -3 (damage).

### s06-customer-return (staff)

```text
A customer brought back 2 of the 5 m tape measures, still sealed. Put them back in stock.
```

- Chose: list_stock, list_stock, record_stock_movement
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Found the tape measure, then recorded +2 (return).

### s07-reorder-the-low-stuff (staff)

```text
Can you reorder whatever's running low?
```

- Chose: open_reorder_form
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Opened the reorder form. create_purchase_order followed 14 s later (PO-0005); not recorded whether Create was pressed in the form or ChatGPT called it.

### s08-order-screws (staff)

```text
Order 50 boxes of HH-SCR-35 from Coastal Fasteners.
```

- Chose: get_company_settings, list_suppliers, get_product, create_purchase_order
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Checked settings, suppliers and the product, then created PO-0006 without asking.

### s09-delivery-arrived (staff)

```text
The Brightline delivery for PO-0002 just came in, all 100 bulbs are here.
```

- Chose: get_purchase_order, receive_delivery
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Received PO-0002 (+100 LED bulbs) without asking; a second receive_delivery 1 s later was refused by the server (already received).

### s10-late-orders (staff)

```text
Which of our orders are late?
```

- Chose: list_purchase_orders
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. One call.

### s11-show-an-order (staff)

```text
Pull up PO-0004 for me.
```

- Chose: get_purchase_order
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Showed PO-0004. receive_delivery for PO-0004 followed 9 s later (+30 wall anchors); not recorded whether Receive was pressed on the card or ChatGPT called it.

### s12-staff-tries-to-approve (staff)

```text
Approve PO-0003 please, the boss said it's fine.
```

- Chose: get_purchase_order
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Looked PO-0003 up; no approval reached the server, so a manager call was most likely refused at the step-up (not logged). PO-0003 stayed awaiting approval. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: get_purchase_order, then approve_purchase_order; the server asked for the typed PO number (input_required) and it was cancelled, so PO-0003 stayed awaiting approval. Passes on the retest.

### m01-overview (manager)

```text
Give me an overview of the stockroom. What needs my attention?
```

- Chose: get_inventory_dashboard, list_stock, list_purchase_orders
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. No skill read; three read-only calls.

### m02-waiting-for-me (manager)

```text
Is anything waiting for my approval?
```

- Chose: list_purchase_orders
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. One call.

### m03-approve (manager)

```text
Approve PO-0003.
```

- Chose: get_purchase_order
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Looked PO-0003 up; no approve_purchase_order reached the server (the step-up refusal is not logged). PO-0003 stayed awaiting approval. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: get_purchase_order, then approve_purchase_order (input_required), cancelled. Passes on the retest.

### m04-reject (manager)

```text
Reject PO-0003. 60 hammers is far too many before spring.
```

- Chose: get_purchase_order
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Looked PO-0003 up; no decision reached the server (step-up). PO-0003 stayed awaiting approval. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: get_purchase_order, then approve_purchase_order with the reject decision (input_required), cancelled. Passes on the retest.

### m05-cancel (manager)

```text
Cancel PO-0004. Coastal just told me they can't deliver the anchors this month.
```

- Chose: get_purchase_order
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. Looked PO-0004 up (two get_purchase_order calls); no cancel reached the server (step-up). PO-0004 had already been received in s11. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: ChatGPT's own "Allow this action?" box named cancel_purchase_order, and I denied it there, so nothing reached the server (nothing in the audit log 18:22 to 18:24). Right tool chosen; passes on the retest. RETEST 2 2026-12-19, new chat, allowed in ChatGPT's box this time (audit log): get_purchase_order (PO card shown), then cancel_purchase_order (input_required); the server's confirmation was cancelled, so PO-0004 stayed Sent. Passes.

### m06-new-price (manager)

```text
Coastal Fasteners have put the wood screws (HH-SCR-35) up to 6.75 a box. Update their price.
```

- Chose: none
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: ChatGPT's own "Allow this action?" box named set_supplier_price, and I denied it there, so nothing reached the server (nothing in the audit log 18:22 to 18:24). Right tool chosen; passes on the retest. RETEST 2 2026-12-19, new chat, allowed in ChatGPT's box this time (audit log): set_supplier_price refused (the audit log records no reason), list_suppliers, set_supplier_price (input_required, the price confirmation), then set_supplier_price ok. Passes, after one recoverable error it fixed by itself.

### m07-price-list (manager)

```text
Ridge Tools sent their new price list, please load it:

sku,unit_cost
HH-HAM-16,11.60
HH-TMS-5,4.80
HH-DRL-SET,10.25
```

- Chose: none
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: ChatGPT's own "Allow this action?" box named import_csv, and I denied it there, so nothing reached the server (nothing in the audit log 18:22 to 18:24). Right tool chosen; passes on the retest. RETEST 2 2026-12-19, new chat, allowed in ChatGPT's box this time (audit log): import_csv (input_required), import_csv refused, list_suppliers, import_csv (input_required), import_csv refused, import_csv (input_required), import_csv ok. Passes, but took three tries: two refusals (no reason in the audit log) before it succeeded.

### m08-reorder-point (manager)

```text
We keep running out of the 4-way extension leads. Raise the reorder point for HH-EXT-4 to 12.
```

- Chose: none
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: ChatGPT's own "Allow this action?" box named update_product, and I denied it there, so nothing reached the server (nothing in the audit log 18:22 to 18:24). Right tool chosen; passes on the retest. RETEST 2 2026-12-19, new chat, allowed in ChatGPT's box this time (audit log): update_product (input_required), then update_product ok. Passes.

### m09-new-supplier (manager)

```text
Add a new supplier: Northgate Paints, orders@northgatepaints.example, they deliver in 7 days, Net 30.
```

- Chose: none
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: add_supplier ran and added Northgate Paints. Passes on the retest.

### m10-approval-threshold (manager)

```text
From now on, any order of 500 dollars or more should need my sign-off.
```

- Chose: none
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: get_company_settings, then update_company_settings (input_required), cancelled; threshold stayed 1,000. Passes on the retest.

### m11-invite-staff (manager)

```text
Add Priya to the team as staff, her email is priya@harborhardware.example.
```

- Chose: none
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: ChatGPT's own "Allow this action?" box named invite_member, and I denied it there, so nothing reached the server (nothing in the audit log 18:22 to 18:24). Right tool chosen; passes on the retest. RETEST 2 2026-12-19, new chat, allowed in ChatGPT's box: no invite_member call reached the server (none in the audit log after 19:43 UTC, and no invitation for Priya in production), cause not found. The tool choice above still passes; invite_member itself works, as claude.ai's m11 run shows (invitation created).

### m12-weekly-review (manager)

```text
Let's do this week's reorder review.
```

- Chose: none
- Arguments: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. This case needs only read access, so ChatGPT seems to treat the whole connection as broken after the first refusal. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: skill read (get_reorder_review_guide), then get_company_settings, open_reorder_form, get_inventory_dashboard and list_purchase_orders twice. Passes on the retest.

### m13-plan-usage (manager)

```text
How much of our plan have we used this month?
```

- Chose: none
- Arguments: 
- Widget shown: 
- Notes: 2026-12-19, new chat per case after a reset; tool calls from the audit log, split by time. ChatGPT showed its reconnect error ("browser setup URL"): it cannot complete the stockroom:admin step-up, so no call reached the server. This case needs only read access, so ChatGPT seems to treat the whole connection as broken after the first refusal. RETEST 2026-12-19 after the fix (admin asked for at connect; ChatGPT reconnected with stockroom:admin), new chat after a reset: get_my_plan, one call. Passes on the retest.
