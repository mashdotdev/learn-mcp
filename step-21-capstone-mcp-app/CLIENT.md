# Client validation: Stockroom Inventory

Client: _(business name, or "a classmate playing [role] at [kind of business]")_
Contact: _(first name and role only, e.g. "Ayesha, owner")_
Kind of business: _(e.g. hardware shop, 2 staff, about 300 products)_
Real business or role-play: _(real / classmate)_
Consent: _(they agreed to these notes being in a public GitHub repo: yes / use a made-up name)_

| Session | Date | Length | Where |
|---|---|---|---|
| Discovery interview | _(YYYY-MM-DD)_ | 30 min | _(in person / call)_ |
| Live demo | _(YYYY-MM-DD)_ | _(min)_ | _(in person / call)_ |
| Acceptance tests | _(YYYY-MM-DD)_ | _(min)_ | _(their own sign-in, in Claude or ChatGPT)_ |

> Your fork is public. Write down only what the client agreed to share. Leave
> out phone numbers, emails, supplier contracts and real prices unless they
> said that's fine.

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

- **The business:** _(…)_
- **How they track stock today:** _(…)_
- **How they reorder:** _(…)_
- **Approvals:** _(who approves, and above what amount, if anyone)_
- **Deliveries and late orders:** _(…)_
- **Stock counts and price lists:** _(…)_
- **Biggest pain, in their words:** "_(quote)_"
- **What it costs them:** _(hours a week, last stockout and its cost)_
- **AI tools they already use:** _(Claude / ChatGPT / neither; phone or computer)_
- **Anything Stockroom Inventory does not do that they asked about:** _(this
  feeds "Out of scope" below)_

---

## 2. Proposal (one page)

**For:** _(client)_ · **From:** _(your name)_, FDE · **Date:** _(YYYY-MM-DD)_

**The problem.** _(One or two sentences in their terms, from the discovery
notes, e.g. "You find out something has run out when a customer asks for it,
and late deliveries are chased from memory.")_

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
   for a manager. The manager confirms by typing the PO number.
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
- _(anything else they asked about in the interview)_

**What we need from you.** Your product list and supplier price lists (a
spreadsheet is fine), the approval amount, your weekly review rules, and
_(n)_ people's emails to invite.

**Timeline.** Setup and import in _(n)_ days, a live demo, then a week of use
before the acceptance tests in section 5.

---

## 3. Price, with the costs behind it

**$79 a month (the Team plan)**, for up to 15,000 requests a month, which is
about 5 people using it every working day. A smaller shop with one or two
people can start on **Starter at $29** (3,000 requests, 14-day trial).
Business is $199 for distributors with many staff and large price lists.

> Billing runs in Stripe **test mode** for this project, so no card is
> charged. The price is what the product would cost once it's sold for real.

**What it costs to run** (from NOTES.md section 10, estimates from the
Cloudflare, Neon and Stripe pricing pages; check them before quoting):

| Cost | Per month | Shared or per client |
|---|---|---|
| Cloudflare Workers Paid | $5 | Shared by all companies |
| Neon Postgres (Launch plan) | about $20–30 | Shared by all companies |
| Servers and database for this client | under $0.50 | Per client (about 2,000 requests a month) |
| Stripe fees | $2.59 on $79 | Per client (2.9% + $0.30) |
| Support and onboarding | about $20 | Per client (about 30 minutes a month at $40/h) |

So this client costs about $23 a month to serve, plus a share of about $30 of
fixed costs. At 10 clients on Team the margin is about two thirds.

**Why it's worth it to this client:** _(from the discovery notes. Use their
hours and their stockout cost, e.g. "You said stock and orders take about 3
hours a week, and the last stockout cost about a day's sales. Saving half of
those hours is worth about $150 a month, so $79 pays for itself.")_

**Their reaction to the price:** _(accepted / too high / asked for … , and
what you agreed)_

### Business-value sheet

What the product is worth to this client. Use the client's own figures from
the discovery notes, and mark each one **measured** (you watched or timed
it), **from the client** (they told you) or **assumed** (your estimate).

| Line | Value | Source | Where it comes from |
|---|---|---|---|
| People who use it | _(n)_ | _(measured / from the client / assumed)_ | Who and how many, e.g. "owner and 1 staff" |
| Hours saved per person per week | _(h)_ | _(…)_ | Time on stock checks, counts, reordering and chasing deliveries today, minus the time with the app. Best timed during the demo or the acceptance tests |
| Cost of an hour of their time | $_(…)_ | _(…)_ | From the client |
| Value of time saved per month | $_(…)_ | calculated | People × hours × cost of an hour × 4.33 weeks |
| Running cost per month | about $26 | assumed | About $23 to serve this client (servers and database under $0.50, Stripe fees $2.59, about $20 of support time) plus about $3, a tenth of the $30 fixed cost shared by 10 clients (section 3) |
| Net value per month | $_(…)_ | calculated | Value minus running cost |

Other value, kept out of the sum: _(e.g. "the last stockout of [product]
cost about [amount] in lost sales", from the client)_

Two honest caveats:

- Time saved is not cash saved unless the client puts that time to other
  use.
- The running cost includes my own support time, which is the largest part
  of it. The client pays $79 a month; the gap between that and the running
  cost is my margin.

---

## 4. Live demo notes

### How to run it

Follow the three-minute demo script in NOTES.md section 10, with **their**
products loaded if you can (otherwise the Harbor Hardware sample). Then hand
them the keyboard and let them ask their own questions. Write down what
confused them, not just what they liked.

- **Date and client app used:** _(claude.ai / Claude Desktop / ChatGPT)_
- **Data used:** _(their products / Harbor sample)_
- **What they tried, in their words:** _(…)_
- **What worked well for them:** _(…)_
- **Where they got stuck or confused:** _(…)_
- **What they asked for that it doesn't do:** _(…)_
- **What I changed after the demo:** _(change, commit, or "nothing, because
  …")_
- **What I chose not to change, and why:** _(…)_

---

## 5. Acceptance tests

Agree on five tests **with the client** at the end of the discovery interview
or the demo, in their words ("I can tell what to order on Monday morning in
under a minute"), not in tool names. Write down how each will be checked
before they try it. Then let them run each test themselves, in their own
sign-in, and mark it **Passed** or **Failed**. A failed test stays recorded
as failed even after you fix it; add the retest as a new row with its date.

| # | The test, in their words | How we check it | Who tried it, and in which app | Result | Notes |
|---|---|---|---|---|---|
| 1 | "_(…)_" | _(e.g. asks "what's running low?", sees the stock table with their low items)_ | _(name, app)_ | _(Passed / Failed)_ | |
| 2 | "_(…)_" | | | | |
| 3 | "_(…)_" | | | | |
| 4 | "_(…)_" | | | | |
| 5 | "_(…)_" | | | | |

**Result:** _(n)_ of 5 passed on _(date)_. _(What failed and what happens next.)_

**Client sign-off:** _(their words, e.g. "Happy to use it for a month",
or what they still need first)_

---

## 6. Customer adoption plan

A product can pass every acceptance test and still go unused. This is how
this client starts using it, and how we'll know it's working.

| Line | Plan |
|---|---|
| First users | _(who uses it first and why them, e.g. "the owner, who does all the ordering today")_ |
| Onboarding | _(e.g. "a 15-minute walkthrough with their own products loaded, plus a one-page guide of the five questions they'll ask most")_ |
| Success measure | _(the number from the business-value sheet the client will watch, e.g. "hours a week on stock and orders, from [h] to [h]", or "no stockouts of top sellers in 30 days")_ |
| Support | _(who answers questions and fixes failures, how they reach you, and how fast, e.g. "me, on WhatsApp, a reply the same working day")_ |
| 30-day review | _(date, and what you'll look at: the success measure, plan usage from `get_my_plan`, what they stopped using and why)_ |
