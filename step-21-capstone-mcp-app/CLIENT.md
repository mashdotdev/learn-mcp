# Client validation: Stockroom Inventory

Client: Wajeeh, a friend testing as the manager of a small hardware shop
Contact: Wajeeh, manager of his company on Stockroom Inventory
Kind of business: a hardware shop, played on the Harbor Hardware sample (10 products, 3 suppliers). He doesn't run a shop or manage stock for any business (WhatsApp, 2026-12-22), so there is no real stock routine behind this validation.
Real business or role-play: role-play on sample data, by a real user in his own sign-in
Consent: yes. He agreed to his name being used in this public GitHub repo (WhatsApp, 2026-12-21). His email is not published.

| Session | Date | Length | Where |
|---|---|---|---|
| Discovery questions | 2026-12-21, clarified 2026-12-22 | written replies | WhatsApp (after the first session, not before it) |
| Live demo and first hands-on session | 2026-12-19 | about 30 min (13:16 to 13:46 UTC) | his own sign-in, in claude.ai (ChatGPT also connected) |
| Acceptance tests 1 to 7 | 2026-12-19 | in the same session | his own sign-in, claude.ai |
| Acceptance test 8 (isolation) | 2026-12-22 | about 6 min (16:47 to 16:53 UTC) | his own sign-in and mine, each in our own company |

> Your fork is public. Write down only what the client agreed to share. Leave
> out phone numbers, emails, supplier contracts and real prices unless they
> said that's fine.

Evidence for the first session: [client-wajeeh-chat.png](client-wajeeh-chat.png),
the whole chat as he shared it (his email covered; the share link itself is
kept privately, not published), and the server's `audit_log` for his
company: 50 tool calls from 13:16 to 13:46 UTC, with no errors after the
upgrade.

---

## 1. Discovery notes (30-minute interview)

### How to run it

Let them do most of the talking. Ask about what they do today, not about the
app. Write down their exact words where you can, because the acceptance tests
in section 5 come from them.

| Minutes | Topic | Questions |
|---|---|---|
| 0–3 | The business | What do you sell? How many products, staff and suppliers? |
| 3–10 | Tracking stock today | How do you know what's in stock right now? Paper, a spreadsheet, a till or POS system, memory? Who updates it, and how often? When did it last turn out to be wrong? |
| 10–16 | Reordering | How do you decide what to order and when? Who places the order, and how (phone, WhatsApp, email)? Does anyone approve it? What happens when a delivery is late? |
| 16–21 | Deliveries and counts | What happens when a delivery arrives? Do you count stock? How long does a count take? Do suppliers send price lists, and in what format? |
| 21–26 | Pain and cost | What's the most annoying part? When did you last run out of something that sells well, and what did it cost you? How many hours a week go on stock and orders? |
| 26–30 | Tools and wrap-up | Do you use Claude or ChatGPT already? On a phone or a computer? If this worked perfectly, what would be different in a month? |

### Notes

These came as short written answers on WhatsApp (2026-12-21), not a
30-minute interview, and after the first hands-on session, so they were not
used to plan it. Quotes are his exact words.

**Important: these answers describe the shop he played, not a real one.** On
2026-12-21 he answered as the shop manager ("with excel", "with phone", "1
day of a week"). Asked where he does this, he clarified on 2026-12-22: "I
don't run a shop or manage stock for any business. I haven't used Excel to
track real stock, phone in orders, or check deliveries." So nothing below is
evidence of a real business's routine, and none of it is used as a measured
or client figure in section 3.

- **The business:** none. He played the manager of a hardware shop on the
  sample data.
- **How they track stock today (as played):** "with excel"
- **How they reorder (as played):** "whatever is low on stock i reorder
  that with phone"
- **Approvals:** not asked. In the app he is the only member, so he
  approves his own orders above the $1,000 limit.
- **Deliveries and late orders (as played):** "when delivery comes in i
  check it all on excel". Late orders: not answered.
- **Stock counts and price lists:** not answered.
- **Biggest pain (as played):** "most annoying part is that i have to do it
  all manually"
- **What it costs them:** no real figure. As played: "it takes like 1 day
  of a week"; last stockout: "i do not remember"; the value of his hour:
  "idk what it depends on what im doing".
- **AI tools they already use:** Claude (claude.ai) and ChatGPT, on a
  computer. He connected Stockroom Inventory to both himself.
- **Anything Stockroom Inventory does not do that they asked about** (from
  the first session, in his words):
  - Customers: "Whos my customers", "Create customers for my store"
  - Revenue and profit: "how much did we earn give me a table of all earns
    and losts", "what exactly do i have to do to make more earning out of
    this"
  - Prices shown to customers: "set the price label of everything in
    dollar$" (the company currency was already USD; the app has no selling
    prices)
  - Comparing plans inside the chat: "Compare plans"

---

## 2. Proposal (one page)

**For:** Wajeeh · **From:** Mashhood Hussain, FDE · **Date:** 2026-12-21

**The problem** (for the shop he played, not a real business). Stock is kept
in Excel and everything is done by hand: checking what's low, phoning orders
through, and checking each delivery against the sheet. In his words, "i have
to do it all manually".

**What we'll set up.** Stockroom Inventory, connected to the AI app your team
already uses (Claude or ChatGPT). Your staff ask in plain words, and the right
screen appears in the chat.

**In scope**

1. **Your stock in one place.** Your products, suppliers and supplier prices,
   loaded from your current list or spreadsheet (a CSV import, up to 500 rows
   at a time).
2. **Know what's low.** "What's running low?" shows a stock table, and "How's
   our stock?" shows a dashboard with stock value, low items, open orders and
   late deliveries.
3. **Record what happens.** Sales, returns, damage and corrections are
   recorded in a message. Every change is kept, so the history is never lost.
4. **Reorder in one message.** A reorder form, prefilled from each supplier's
   prices, makes a purchase order (PO).
5. **Approval for bigger orders.** POs at or above an amount you choose wait
   for a manager. The manager approves on a Stockroom page in their browser, so
   the AI can't approve for them.
6. **Deliveries and late orders.** "PO-12 arrived" updates stock. Orders past
   their expected date are marked overdue, and after 14 days they're flagged
   for the manager.
7. **A weekly reorder review**, done the same way every week, following rules
   you write down once (your budget, preferred suppliers, what never to run
   out of).
8. **Roles.** Managers and staff. Staff can't approve orders, change
   suppliers or manage the plan. Your data is walled off from every other
   company's.

**Out of scope** (not in this version)

- Sending POs or reminders to suppliers by email or WhatsApp. You still send
  the order yourself; the app tracks it.
- More than one location, or transfers between shops.
- Linking to a till or POS system, an online store, or accounting software.
- Barcode scanning.
- Sign-in through your own company identity provider (SSO), or a separate
  database just for you.
- **Customer records.** Sales are recorded as quantities only, with no
  customer names. (Wajeeh asked for this twice.)
- **Selling prices, revenue and profit.** The app knows what stock costs you,
  not what you sell it for, so it can't show earnings or profit per product.
  (Wajeeh asked for this twice. It is the first candidate for version 2.)

**What we need from you.** Your product list and supplier price lists (a
spreadsheet is fine), the approval amount, your weekly review rules, and
the email of each person to invite (for now 1 person, Wajeeh himself).

**Timeline.** Setup and import in 1 day, a live demo, then a week of use
before the acceptance tests in section 5.

---

## 3. Price, with the costs behind it

**The price for this client: $29 a month (the Starter plan)**, for up to 3,000
requests a month, with a 14-day trial. It fits a shop with one or two people,
and it's the plan Wajeeh chose.

The other plans, if the company grows: **Team at $79** (15,000 requests, about
5 people using it every working day) and **Business at $199**, for
distributors with many staff and large price lists.

> Billing runs in Stripe **test mode** for this project, so no card is
> charged. The price is what the product would cost once it's sold for real.

**What it costs to run** (from NOTES.md section 10, estimates from the
Cloudflare, Neon and Stripe pricing pages; check them before quoting):

| Cost | Per month | Shared or per client |
|---|---|---|
| Cloudflare Workers Paid | $5 | Shared by all companies |
| Neon Postgres (Launch plan) | about $20–30 | Shared by all companies |
| Servers and database for this client | under $0.50 | Per client (estimated at 2,000 requests a month) |
| Stripe fees | $1.14 on $29 | Per client (2.9% + $0.30) |
| Support and onboarding | about $20 | Per client (about 30 minutes a month at $40/h) |

So this client costs about $22 a month to serve, plus about $3 as its share of
the fixed costs (a tenth of about $30, with 10 clients): about $25 in all.
That leaves only about $4 of the $29, because support time is most of the
cost. Starter is the way in. The margin comes from Team, where it is about two
thirds at 10 clients (NOTES.md section 10).

**Why it's worth it to this client:** not shown yet. He doesn't manage real
stock, so there are no hours or stockout costs to compare against. The one
measured figure is from the first session: going from "how much of my stock
is left" to orders placed for every low item took about 5 minutes. Whether
that saves real time can only be measured with someone who runs stock today.

**Their reaction to the price:** He read the plans page and chose
**Starter ($29)**, the plan for one or two people, which fits a company with
one member. He paid through Stripe Checkout in test mode on 2026-12-19, and
the plan was active at 13:23 UTC. Asked afterwards, he said: "the price of
starter is fair" (WhatsApp, 2026-12-21).

### Business-value sheet

What the product is worth to this client. Use the client's own figures from
the discovery notes, and mark each one **measured** (you watched or timed
it), **from the client** (they told you) or **assumed** (your estimate).

| Line | Value | Source | Where it comes from |
|---|---|---|---|
| People who use it | 1 | measured | Wajeeh, the company's only member (manager) |
| Hours on stock today | none (no real stock) | from the client | He doesn't manage stock (2026-12-22). His "1 day of a week" was for the shop he played, so it isn't used here |
| Time for one reorder with the app | about 5 minutes | measured | First session: from "how much of my stock is left" to orders placed for every low item (PO-0005 and PO-0006), 13:26 to 13:31 UTC, on sample data |
| Hours saved per person per week | not known | – | Needs a client who runs stock today, timed before and after |
| Cost of an hour of their time | not given | from the client | "idk what it depends on what im doing" |
| Time saved per month | not known | – | Can't be calculated without the line above |
| Running cost per month | about $25 | assumed | About $22 to serve this client on Starter (servers and database under $0.50, Stripe fees $1.14, about $20 of support time) plus about $3, a tenth of the $30 fixed cost shared by 10 clients |
| Net value per month | not known | – | No real time saved to set against the $29 he would pay (Starter) |

Other value, kept out of the sum: in the first session the app found about
$341 of stock that hasn't sold this month (40 packs of hex bolts and 11 drill
bit sets) and advised not reordering it. It also left items already on order
out of the reorder, so he didn't order them twice. (Sample data, not his own
stock.)

Two honest caveats:

- Time saved is not cash saved unless the client puts that time to other
  use.
- The running cost includes my own support time, which is the largest part
  of it. The client's plan is $29 a month (in Stripe test mode, so nothing is
  charged); the gap between that and the running cost, about $4, would be my
  margin.

---

## 4. Live demo notes

### How to run it

Follow the three-minute demo script in NOTES.md section 10, with **their**
products loaded if you can (otherwise the Harbor Hardware sample). Then hand
them the keyboard and let them ask their own questions. Write down what
confused them, not just what they liked.

- **Date and client app used:** 2026-12-19, claude.ai (main session), with
  ChatGPT also connected. Sign-in as himself, manager of his own company.
- **Data used:** Harbor sample (10 products, 3 suppliers, 22 stock
  movements, 4 POs), seeded into his company before the session.
- **What they tried, in their words:**
  1. "Upgrade my Stockroom inventory plan", then "upgrade to starter"
  2. "What is my plan"
  3. "can you tell me how much of my stock is left currently"
  4. "show me everything thats low on stock"
  5. "how much would it cost me to refill all of this"
  6. "create an order for me"
  7. "Is everything good on stock now"
  8. "refill everything thats low on stock"
  9. "Whos my customers"
  10. "do we have a manager right now", "do we have staff"
  11. "do we have any sales currently"
  12. "how much did we earn give me a table of all earns and losts"
  13. "what exactly do i have to do to make more earning out of this"
  14. "set the price label of everything in dollar$"
  15. "Create customers for my store"
  16. "record a sale", "HH-TMS-5 Tape measure 5 m", "10", then "4" and "yes"
  17. "can anyone else see my stock", then "if i share the link with anyone
      what about that"
  18. "show me stock list"
  19. "i want every 200 copies of every product tell me how much it will
      cost", then "ORDER IT"
  20. Approved and received the three orders from the PO cards, then "show
      my stock now"
- **What worked well for them:**
  - The stock summary: 10 products, about $1,026 at cost, 4 at or below
    their reorder point, and PO-0002 four days late.
  - The refill cost: $525.30 for all four low items, or $232.80 if he skipped
    the two already on order.
  - Reordering from the form twice: PO-0005 (20 extension leads, $150.00) and
    PO-0006 (18 tape measures, $82.80). Both were under the $1,000 approval
    limit, so they went straight to sent.
  - "refill everything thats low on stock" ordered only what had nothing on
    order, so nothing was bought twice.
  - Business advice from his own data: chase the late LED bulb order, don't
    reorder the hex bolts and drill bits that haven't sold, buy screws from
    the cheaper supplier.
  - Recording a sale in plain words: 10 tape measures sold, stock 22 to 12.
  - A bulk order: 200 of every product came to $11,110.00 across three
    suppliers. All three POs (PO-0007 to PO-0009) were over the $1,000 limit,
    so they waited for approval. He approved each one from its PO card,
    confirming each first (the audit log shows `input_required`, then
    `ok`), and then received them from the cards: +200 of every product.
    Claude also warned him the order would overstock items that don't sell.
- **Where they got stuck or confused:**
  - **Upgrading needed a reconnect.** His first "upgrade" was refused
    because the connection had only read and write access; manager tools
    need `stockroom:admin` (least privilege, by design). Claude asked him to
    reconnect and approve extra access, and he did. He didn't know why it was
    asking.
  - **ChatGPT couldn't do that reconnect.** It showed "This app does not
    provide a browser setup URL right now", so he did the upgrade in Claude.
  - **"Compare plans" failed in the chat.** Claude tried to open the plans
    web page and couldn't, so it asked him to open the link himself.
  - **The plans page has no buttons.** He expected to choose a plan there.
    Choosing happens in the chat ("upgrade to starter").
  - **Deliveries from the cards.** He received PO-0005 and PO-0006 from the
    PO cards, not by asking in the chat, and later approved and received
    PO-0007 to PO-0009 the same way. His screenshot shows Claude confirming
    "They were approved and received from the order cards on your screen",
    so the buttons were used on purpose. The chat's own replies lagged
    behind: once it said the extension leads were "on order" after they had
    been received.
  - **The reorder form kept resending a message.** After he submitted it,
    the form sent the same "show PO-0006" message to the chat six times.
    Claude ignored the repeats and suggested closing the form. This is a bug
    in the reorder form widget.
  - **Claude used a stale stock figure.** For "10" tape measures sold, Claude
    said only 4 were on hand and offered to record 4. The stock was really
    22, because a delivery had arrived. It recorded 4, corrected itself, and
    recorded the other 6. The server would have refused a sale below zero;
    the mistake was the model's, from an earlier answer.
  - **"can anyone else see my stock"** was answered by explaining the member
    list, not by a test. It was tested on 2026-12-22 (test 8, passed).
- **What they asked for that it doesn't do:** customer records; revenue,
  earnings and profit; selling prices; comparing plans inside the chat.
- **What I changed after the demo:** the reorder form's **Show the order**
  button now asks the chat once per order and then reads "Shown in the
  chat", so pressing it again can't resend the request
  (`widgets/src/shared/ask-once.ts`, with tests in
  `test/widget-format.test.ts`). Deployed to production on 2026-12-19;
  retest with Wajeeh still to do. Also changed after the eval pass: the
  connection now asks for read, write and admin at once, so a manager's
  first upgrade or approval no longer needs a reconnect, and ChatGPT's
  "browser setup URL" error no longer blocks manager tools (the role check
  still stops staff). Still to consider: a clearer message when a manager action
  needs the extra access, and the plans listed in `get_my_plan` so "Compare
  plans" works in the chat.
- **What I chose not to change, and why:** Customers and selling prices stay
  out of this version. They are a different product area (sales, not stock),
  and adding them would double the scope. They are the first item for
  version 2 (section 6).

---

## 5. Acceptance tests

Agree on five tests **with the client** at the end of the discovery interview
or the demo, in their words ("I can tell what to order on Monday morning in
under a minute"), not in tool names. Write down how each will be checked
before they try it. Then let them run each test themselves, in their own
sign-in, and mark it **Passed** or **Failed**. A failed test stays recorded
as failed even after you fix it; add the retest as a new row with its date.

> Rows 1 to 7 use Wajeeh's own requests from the first session, and their
> results are what his shared chat ([client-wajeeh-chat.png](client-wajeeh-chat.png))
> and the audit log show. I chose them as the acceptance tests from what
> he asked for; they were not agreed with him before he ran them. Row 8 was run on 2026-12-22.

| # | The test, in their words | How we check it | Who tried it, and in which app | Result | Notes |
|---|---|---|---|---|---|
| 1 | "can you tell me how much of my stock is left currently" | Shows how many products, their value at cost, and which are low | Wajeeh, claude.ai | Passed 2026-12-19 | 10 products, about $1,026 at cost, 4 low, PO-0002 4 days late. [client-wajeeh-chat.png](client-wajeeh-chat.png) |
| 2 | "show me everything thats low on stock" | The stock table shows only the low items | Wajeeh, claude.ai | Passed 2026-12-19 | 4 items: wall anchors, extension leads, LED bulbs, tape measures. [client-wajeeh-chat.png](client-wajeeh-chat.png) |
| 3 | "how much would it cost me to refill all of this" | A cost per item from the supplier prices, and a total | Wajeeh, claude.ai | Passed 2026-12-19 | $525.30 for all four, $232.80 without the two already on order. [client-wajeeh-chat.png](client-wajeeh-chat.png) |
| 4 | "refill everything thats low on stock" | The reorder form opens prefilled; submitting it makes a PO; nothing already on order is ordered again | Wajeeh, claude.ai | Passed 2026-12-19 | PO-0005 (20 extension leads, $150.00) and PO-0006 (18 tape measures, $82.80); anchors and bulbs left out because they were already on order. [client-wajeeh-chat.png](client-wajeeh-chat.png) |
| 5 | Receiving a delivery (no words of his: he pressed the button on the PO card) | Receiving a PO raises stock by the quantity ordered and marks it received | Wajeeh, claude.ai (PO card) | Passed 2026-12-19 | PO-0005 (+20 HH-EXT-4), PO-0006 (+18 HH-TMS-5), and PO-0007 to PO-0009 (+200 of every product), all received from the cards on purpose. [client-wajeeh-chat.png](client-wajeeh-chat.png) |
| 6 | "i want every 200 copies of every product … ORDER IT" (an order over the limit) | Each PO over the $1,000 limit waits for a manager; approving asks him to confirm first; then it moves to sent | Wajeeh, claude.ai (PO cards) | Passed 2026-12-19 | PO-0007 ($5,140.00), PO-0008 ($3,910.00) and PO-0009 ($2,060.00) waited for approval. Each approval was confirmed first (`input_required`, then `ok` in the audit log). [client-wajeeh-chat.png](client-wajeeh-chat.png) |
| 7 | "record a sale" | He names the product and the quantity; stock goes down by that number, and never below zero | Wajeeh, claude.ai | Passed 2026-12-19 | 10 tape measures sold (recorded as 4, then 6): stock 22 to 12. Claude first used a stale figure (4 on hand) and corrected itself. [client-wajeeh-chat.png](client-wajeeh-chat.png) |
| 8 | "can anyone else see my stock" | He adds a product that exists only in his company; he can find it, and I can't find it from mine | Wajeeh (adds it and finds it) and Mashhood (looks for it), each in his own sign-in | Passed 2026-12-22 | He added WJ-HOSE-20 (`add_product` ok, 16:47:35 UTC) and found it (`get_product` ok, 16:47:45). From my company `get_product` was refused (16:52:50), and my product list still has only its own 10 products. Source: both companies' audit logs and product tables, read on 2026-12-22. |

**Result:** 8 of 8 passed: tests 1 to 7 on 2026-12-19 and test 8 (isolation)
on 2026-12-22, all on sample data. No test failed; the problems he hit (the reconnect, the reorder form
resending its message, the stale stock figure) are in section 4, with what
was changed.

**Client sign-off:** not given. In his words (WhatsApp, 2026-12-22): "I
can't honestly confirm that I would use the system for a month because I
haven't tested it or used it in a real stock-management situation." He did
use it for about 30 minutes on sample data (section 4), but not on real
stock. He passed test 8 with me later the same day. The reorder-form retest
is not done yet.

---

## 6. Customer adoption plan

A product can pass every acceptance test and still go unused. This is how
this client starts using it, and how we'll know it's working.

| Line | Plan |
|---|---|
| First users | Wajeeh, the company's manager and only member. He asked "do we have staff" and had none, so staff invites wait until he has someone to add. |
| Onboarding | A short introduction to how the system works, with basic instructions for its main features (his suggestion). His first session suggests which: how much stock is left, what's low, what a refill costs, refill what's low, which orders are late. |
| Success measure | Not set yet. He can't give a genuine estimate of hours saved because he doesn't manage stock; it has to be measured after real use (his words, 2026-12-22). |
| Support | Questions on WhatsApp, answered within 24 hours. |
| 30-day review | 30 days after the system is first used on real stock: the success measure, plan usage from `get_my_plan`, and what was stopped and why. |
| Version 2 | Selling prices on products, so the app can show earnings and profit per product, and simple customer records. Both were his own requests in the first session. |
