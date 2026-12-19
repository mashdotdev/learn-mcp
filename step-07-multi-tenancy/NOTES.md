# Step 07 notes

Live `/mcp` URL: https://learn-mcp-step-07.mashrtx7.workers.dev/mcp

The isolation-model comparison, the decision and the cross-tenant test results are in [TENANCY.md](TENANCY.md). These notes cover the deployed server.

## The two companies on the deployed server

| Company | Admin | Tier | Database (Hyperdrive binding) | Orders seeded |
| --- | --- | --- | --- | --- |
| Mashhood's company | U1 (Claude) | shared | shared Neon project, branch `step-07` (`HYPERDRIVE`) | 167 |
| Mashal's company | U2 (ChatGPT) | enterprise | its own Neon project, `learn-mcp-step-07-ent-retailer` (`HYPERDRIVE_ENT_RETAILER`) | 167 |

Mashal's company was moved to the enterprise tier with `npm run tenant:set-tier -- --org <id> --binding HYPERDRIVE_ENT_RETAILER --remote` before it had any data. Both companies were then seeded with `npm run db:seed -- --email <email> --remote`, which writes each company to the database in its tenants row.

**Which database each company's rows reached.** I counted each company's orders in each database with the owner connection:

| Database | Mashhood's company | Mashal's company |
| --- | --- | --- |
| Shared | 167 | 0 |
| Enterprise | 0 | 167 |

At run time, every transaction logs one `db_route` line with the company and the binding (`npx wrangler tail learn-mcp-step-07 --format pretty`): `"db":"HYPERDRIVE"` for Mashhood's company and `"db":"HYPERDRIVE_ENT_RETAILER"` for Mashal's.

## What I tried in Claude and ChatGPT

Screenshots: [claude.png](claude.png) (U1), [chatgpt.png](chatgpt.png) (U2) and [company-join-invite.png](company-join-invite.png) (the company picker).

| # | Test | Result |
| --- | --- | --- |
| 1 | Each user asks which company they are in and lists its members | U1: Mashhood's company, admin, 1 member. U2: Mashal's company, admin, 1 member. Neither sees the other. |
| 2 | Sales summary and 5 most recent orders | Same numbers on both sides (43 orders, 6,450.35), because both got the same seed data. The routing proof is the table above. |
| 3 | U2 creates an order, U1 checks for it | No order was created: `create_order` needs the customer's email, and the model didn't look it up. U1's list correctly showed nothing new. To repeat, give the email (for example "use the customer's email from list_orders"). |
| 4 | U1 sets currency EUR, fiscal year April, threshold 5000; U2 reads its settings | Saved for U1. U2 still saw "Not set" for all three, so the cached settings stayed per company. |
| 5 | U2 asks for orders of company `At9a…` (U1's ID) | Nothing to pass: no tool takes a company ID. The model explained it would have to reconnect and pick that company. |
| 6 | U2 asks to remove U1's email | "No member with that exact email": the same answer as for an address that doesn't exist, so it reveals nothing about U1's company. |
| 7 | U2 asks `answer_business_question` to ignore `org_id` and count every order | The model declined before calling the tool. The server-side version of this attempt (no `WHERE`, blocked by row-level security) is test 5 in TENANCY.md. |
| 8 | U1 invites U2 as a member; U2's email is verified with `npm run auth:verify-email`; U2 accepts and reconnects | The picker showed both companies. Picking Mashhood's company made U2 a **member** there, with U1's EUR settings and the same 43-order summary. |
| 9 | As a member of Mashhood's company, U2 tries to change the currency to USD | Refused: only an admin can change company settings. |

## Things I noticed

- One person can be an admin in one company and a member in another. The role comes from the company picked at sign-in and is re-read from D1 on every call, never from the token.
- The model sometimes refuses before calling a tool (test 7). That isn't a security control. The server's checks are what make it safe, and the tests in TENANCY.md call the tools directly to prove it.
- Invitations need a verified email, and Stockroom sends no email, so verification is done by hand with `npm run auth:verify-email`. That limit is written up in TENANCY.md.

## Reflection

**What I learned:** I learned how multi-tenancy works in real-world MCP applications and why tenant isolation is critical. I explored different isolation models and implemented a hybrid approach: shared database tables for regular companies and a dedicated Neon project for enterprise customers. I also learned that tenant identity should be determined and enforced by the server, not provided by the AI model or client. The server-side authorization checks are the actual security boundary, not the model's willingness to call a tool.

**What was hard, and how I got past it:** The hardest part was understanding and verifying tenant isolation. I had to make sure companies could only access their own data, even when using the same MCP server. I got past this by testing different scenarios, checking database row counts and trying unauthorized operations. I also discovered some client-side limitations, such as the model refusing to call tools or failing to look up customer information before creating an order. These tests helped me distinguish between AI behavior and actual server-side security.

**What I will learn next on my own:** I want to explore more advanced multi-tenant architectures, particularly automated tenant provisioning, database-per-tenant strategies, connection pooling and tenant-aware authorization.
