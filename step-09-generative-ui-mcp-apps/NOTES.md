# Step 09 notes

Live `/mcp` URL: not deployed yet (will be <https://learn-mcp-step-09.mashrtx7.workers.dev/mcp>)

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
| 1 | | | |
| 2 | | | |
| 3 | | | |
| 4 | | | |
| 5 | | | |
| 6 | | | |
| 7 | | | |
| 8 | | | |
| 9 | | | |
| 10 | | | |
| 11 | | | |
| 12 | | | |
