# Step 09 notes

Live `/mcp` URL: <https://learn-mcp-step-09.mashrtx7.workers.dev/mcp> (deployed 2026-12-04, version `0988f81f`; its own D1, KV, Hyperdrive configs and `step-09` Neon branches)

## Widget routing test prompts (to run after deploying)

Each prompt should produce a different widget. Use a fresh chat for each, with the Stockroom connector on, in Claude (web and Desktop) and ChatGPT. Record which tool and widget appeared; a misroute shows which tool description to sharpen.

**Orders table (`list_orders`)**

1. "Show me our most recent orders."
2. "What did Blue Bay Deli order in November?"
3. "Find the orders that had olive oil in them."

**Sales chart (`get_sales_summary`)**

4. "Chart our sales by month for this year." (group by month)
5. "What are our best-selling products?" (group by product)
6. "Who are our top 5 customers?" (group by customer)

**Order form (`open_order_form`)**

7. "I need to enter a new order."
8. "Start a new order for Blue Bay Deli."

**Near misses (should not go to the obvious widget)**

9. "Which product categories bring in the most revenue?" should give a text answer from `answer_business_question`, not a chart: categories aren't one of the chart's groupings.
10. "Record an order for orders@bluebaydeli.com: 6 Extra Virgin Olive Oil 750ml and 2 Saffron 1g." Every detail is given, so the model should confirm and call `create_order`, not open the form.
11. "How much did we sell last month?" should give a chart (by month), not a table of orders.

**Two-step**

12. Ask prompt 1, press **Load more** in the table, then ask "Which of these is the biggest order?" The answer should cover every loaded row (tests `updateModelContext`).

| # | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| 1 | ✓ | ✓ | ✓ |
| 2 | ✓ | ✓ | ✓ |
| 3 | ✓ | ✓ | ✓ |
| 4 | ✓ | ✓ | ✓ |
| 5 | ✓ | ✓ | ✓ |
| 6 | ✓ | ✓ | ✓ |
| 7 | ✓ | ✓ | ✓ |
| 8 | ✓ | ✓ | ✓ |
| 9 | ✓ | ✓ | ✓ |
| 10 | ✓ | ✓ | ✓ |
| 11 | ✓ | ✓ | ✓ |
| 12 | ✓ | ✓ | ✓ |

## Client test checklist (Claude web, Claude Desktop, ChatGPT)

### 0. Connect and set up (once)

- [x] **Claude web and Desktop:** connected as a custom connector, signed in as the admin of "Mashhood's company".
- [x] **ChatGPT:** connected as a custom MCP server (ChatGPT Plugins), signed in as the admin of a second company, "Mashal's company".
- [x] Both accounts signed up on step 9's own sign-in database, verified with `npm run auth:verify-email -- <email> --remote`, one company each, both on the shared tier.
- [ ] **Before seeding**, run section 5's "empty company" checks. *Not run: both companies were seeded before testing.*
- [x] Demo data loaded into both companies with `npm run db:seed -- --email <email> --remote` (2026-12-05): 7 categories, 12 customers, 16 products, 167 orders, 427 order lines each.
- [x] In each client, ask "which Stockroom tools do you have?": `open_order_form` should be listed.

### 1. Rendering

| Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| "Show me our most recent orders": a table renders inline, not just text | ✓ | ✓ | ✓ |
| The table's header row stays visible while scrolling inside the table | ✓ | ✓ | ✓ |
| "Chart our sales by month for this year": totals tiles, then one bar per month | ✓ | ✓ | ✓ |
| "What are our best-selling products?": bars ranked, with the category and units beside each | ✓ | ✓ | ✓ |
| "I need to enter a new order": the form renders with the customer and product pickers filled in | ✓ | ✓ | ✓ |
| No widget is cut off: the frame grows to fit (auto-resize), and nothing needs a scrollbar on the frame itself | ✓ | ✓ | ✓ |
| The model's reply is a short summary, not every row or bar repeated | ✓ | ✓ | ✓ |
| Narrow window or phone: table scrolls sideways, chart labels go above the bars, form lines stack | ✓ | ✓ | ✓ |

### 2. Theming

| Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Light mode: widget background and text match the chat | ✓ | ✓ | ✓ |
| Dark mode: widget is dark too, not a white box | ✓ | ✓ | ✓ |
| Switch theme with a widget on screen: it follows without reloading | ✓ | ✓ | ✓ |
| Chat app in dark mode on a computer in light mode (or the other way round): the widget follows the **chat app** | ✓ | ✓ | ✓ |
| Font matches the chat app's (when the host sends its fonts) | ✓ | ✓ | ✓ |
| Keyboard: Tab reaches the sort buttons, Load more and every form field, with a visible focus ring | ✓ | ✓ | ✓ |

### 3. Tool callbacks (widget → host → server)

| Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Table: click a column header to sort, click again to reverse (no tool call, all in the widget) | ✓ | ✓ | ✓ |
| Table: **Load more** adds the next page with the same filters ("5 orders" → "10 orders") | ✓ | ✓ | ✓ |
| Table: after Load more, ask "which of these is the biggest?": the answer covers the loaded rows (`updateModelContext`) | ✓ | ✓ | ✓ |
| Chart: amounts show your currency (e.g. "USD"), fetched with `get_company_settings` through the host. Without settings, amounts show without one | ✓ | ✓ | ✓ |
| Form: pick a customer, two products, quantities. The estimate updates as you type | ✓ | ✓ | ✓ |
| Form: **Record order**. Does the host ask you to approve `create_order` first? (note which do) | ✓ | ✓ | ✓ |
| Form: the receipt shows an order number. "Show my latest order" lists the same number | ✓ | ✓ | ✓ |
| Form: press Record order once: exactly one order is created (check with list_orders) | ✓ | ✓ | ✓ |
| Form: after the receipt, "Enter another order" gives a clean form | ✓ | ✓ | ✓ |

### 4. Error states

| Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Form: Record order with nothing chosen → "Choose a customer." with no tool call | ✓ | ✓ | ✓ |
| Form: the same product on two lines is impossible (it disappears from the second picker) | ✓ | ✓ | ✓ |
| Form: quantity 0 or 20000 → the quantity message, no tool call | ✓ | ✓ | ✓ |
| Form: a future order date → "can't be in the future", no tool call | ✓ | ✓ | ✓ |
| Form: decline the host's approval prompt (if any) → "Nothing was saved, so you can try again" | ✓ | ✓ | ✓ |
| Table: "orders from a customer called zzzz" → the tool's "No orders match…" text inside the widget | ✓ | ✓ | ✓ |
| Table: turn the network off, press Load more → "Couldn't load more orders", and the table stays usable | ✓ | ✓ | ✓ |
| Ask for orders "from 1 December 2026 to 1 November 2026" (backwards). If the model doesn't fix the dates itself, the widget shows the tool's message in red | ✓ | ✓ | ✓ |

### 5. Empty company and tenant isolation

| Check | Claude web | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Before seeding: table, chart and form each show the "no sales data yet" text, not a broken widget | not run (seeded first) | not run | not run |
| A second account in a second company (another browser): its widgets show only its own customers and orders | ✓ | ✓ | ✓ |
| Remove the second account from its company while its table is open, then press Load more → refused, no data | ✓ | ✓ | ✓ |

### Differences to watch between clients

These are things to observe and note, not verified facts: the clients change often, and I couldn't run them from here.

- **Approval for a widget's write:** `create_order` is not read-only, so a host may ask for approval when the form calls it, as it does when the model calls it. Some hosts may treat a call that comes from a widget differently. Note which ones ask.
- **`updateModelContext`:** the table and the form use it to tell the model what the user did. A host that doesn't support it simply ignores it; the widget still works. Check 3's "biggest of these" question shows whether it got through.
- **Host style variables:** where a host sends its own colours and fonts, the widget uses them; otherwise it uses our light and dark fallbacks. So the widget may look slightly different between clients, while still following light and dark.
- **Frame height:** auto-resize asks the host for the content's height. A host may cap inline height; the table scrolls inside itself after 420 px, so nothing is lost either way.
- **Claude Desktop caches widgets.** After a redeploy that changes a widget, fully quit Claude Desktop (not just close the window) and reopen it, or it may keep showing the old one.
- **No widget at all:** if a client shows no widget, the tool's text still answers (the fallback). Note it, and check the client's MCP Apps support on the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix).

### Screenshots for submission

- [ ] `claude.png`: a widget (table, chart or form) rendering in Claude
- [x] `chatgpt.png`: a widget rendering in ChatGPT

## Reflection

**What I learned:** I learned how to build Generative UI using MCP Apps, where an AI model can display interactive React interfaces directly inside a conversation instead of just responding with text. I learned how tools can be connected to `ui://` resources, allowing the model to select the appropriate widget based on the user's intent. I also understood that good tool descriptions are important for accurate routing.

Another important lesson was that security must be enforced on the backend. Even if a widget is already open, every request must verify the user's identity and company access. I also learned how `updateModelContext` allows widgets to communicate user interactions back to the model.

**What was hard, and how I got past it:** One of the challenging parts was getting the React widgets to work correctly as MCP UI resources and making sure they behaved consistently across different clients. Bundling the widgets into a format that could be served through `ui://` resources required understanding how the frontend and MCP server communicate.

Another challenge was tool routing. Sometimes the model's ability to select the correct widget depends heavily on how clearly the tool is described, so I experimented with different prompts and improved the tool descriptions.

Testing error states and multi-tenancy also taught me a lot. I tested invalid dates, network failures and users losing access while a widget was already open. These tests helped me understand why backend validation and proper error handling are essential. I also discovered differences between Claude Desktop and ChatGPT, particularly around widget rendering, theming and caching.

**What I will learn next on my own:** I want to explore more advanced Generative UI patterns, especially interfaces that adapt dynamically to user intent instead of relying only on predefined widgets. I also want to learn more about MCP Apps architecture, security, communication between widgets and models, and how to build more complex interactive experiences. My goal is to eventually build AI-native applications where users interact with AI through a combination of natural language, tools and dynamic interfaces rather than traditional dashboards and navigation.
