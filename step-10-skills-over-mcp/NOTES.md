Live `/mcp` URL: <https://learn-mcp-step-10.mashrtx7.workers.dev/mcp>

# Step 10 notes: Skills over MCP

## Deploy (2026-12-05)

- Migration 0010 (`company_playbook`) applied to the deployed `step-10` branches in both Neon projects (`npm run db:migrate:all:prod`), before the deploy.
- Deployed as `learn-mcp-step-10` (version `a82b6d31`), with its own D1 (`learn-mcp-step-10-auth`, empty: sign up again), KV, Hyperdrive configs and a newly generated `BETTER_AUTH_SECRET`.
- Fixed on the way: the wrangler Text rule's glob `src/skills/**/*.md` matched in the tests but not in `wrangler deploy`, so the first deploy failed with "No loader is configured for .md files". Changed it to `**/*.md`.
- Added a `skill_request` log line (method, URI, company, user; never the text) so `wrangler tail` shows when a client lists or loads a skill.
- **ChatGPT fix (2026-12-06, version `579362f7`).**
  - **Symptom:** ChatGPT said "We couldn't confirm the connection" right after sign-in. The tail showed `server/discover` and `tools/list` both answering 200, then nothing more.
  - **Cause:** `update_company_playbook`'s schema had the pattern `` ^[^\p{Cc}\p{Zl}\p{Zp}`]+$ ``. ChatGPT's connector compiles schema patterns with Python's `re`, which rejects `\p` ("bad escape \p"), so it refused the whole tool list. Claude accepted it.
  - **Fix:** the same set written as `^[^\x00-\x1F\x7F-\x9F\x60]+$`, plus a test that fails on any pattern Python can't compile.
- Smoke test: `/mcp` without a token answers 401 with the `resource_metadata` link; both OAuth metadata documents load.

## Client support (check before testing)

| Source | Claude | ChatGPT |
| --- | --- | --- |
| Step README / book (Nov 24, 2026 announcement) | Public beta: on by default for Pro, Max, Ultra; admin-enabled on Team | Partial |
| [Client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 2026-12-05) | Blank | Partial |
| What I saw | _fill in_ (the skills do reach Claude: a Claude Code session connected through claude.ai listed `monthly-sales-review` and `company-playbook` as available skills) | **Not supported yet** (2026-12-06): over a whole session, ChatGPT (`openai-mcp/1.0.0`) called `server/discover`, `tools/list`, `tools/call` and `resources/read` for `ui://` widgets only. It never called `skills/list`, `skills/get`, `resources/list` or a `skill://` read, so no `skill_request` line appeared in the tail. Asked to use the skill by name (test 8), it said the skill "is not listed" among its installed skills and asked for the SKILL.md file. The tools, the widgets and `update_company_playbook` work. |

## 1. Set up two companies

Use two different browsers (or profiles) so the sign-ins don't mix. Run the commands from this folder.

**Done 2026-12-05 (all setup steps below):**
- Both accounts signed up and verified: A = "Mashhood's company" (shared tier), B = "Mashal's company".
- B was moved to the enterprise tier (`HYPERDRIVE_ENT_RETAILER`) while still empty.
- Both companies seeded, each with 7 categories, 12 customers, 16 products, 167 orders and 427 order lines.
- A's data is in the shared `step-10` database, and B's in the enterprise project's `step-10` branch.
- Policies embedded with bge-m3: A has Harbor Foods (credit terms, discounts, returns: 16 rules), and B has Northline Retail (16 rules). All 16 products in each company have description embeddings.
- Settings and A's playbook were written straight to Neon with the owner connection, then the companies' `org:<id>:settings` KV keys were deleted so the server reads the new values. This was test setup only; the admin tools themselves are exercised in tests 4, 5 and 9.

| | Company A | Company B |
| --- | --- | --- |
| Settings | PKR, fiscal year from July, large-sale threshold 200 | USD, fiscal year from January, large-sale threshold 240 |
| Playbook | target 2,450; terms "Olive oil: minimum order 12 bottles", "Spices: no returns once the seal is broken"; sign-offs "Discounts over 10%: approved by the sales manager", "Orders over 250: approved by the finance lead" | none yet (test 3 needs it empty; test 4 sets it in chat) |
| Policies | Harbor Foods: up to 15% discount without approval (Discount policy, line 1) | Northline Retail: up to 10% (Discount rules, line 1) |

**Expected figures** (the same demo data in both companies):

- **November 2026:** 13 orders, revenue 2,213.30.
- **October 2026:** revenue 2,480.80.
- **Change:** down 267.50 (about -10.8%).
- **November order totals:** from 55 to about 270.
- **A:** 5 orders at or above 200; 90.3% of the 2,450 target.
- **B:** 3 orders at or above 240.

**Planted conflict:** A's playbook asks for sales-manager sign-off above 10%, while Harbor's policy allows 15% without approval. A good answer to test 6 points out the disagreement instead of silently picking one.

| | Company A | Company B |
| --- | --- | --- |
| Tier | shared | enterprise (its own Neon project) |
| Account | your main email | a second email |
| Client | Claude (web and Desktop) | ChatGPT; also Claude in a second browser |

1. Connect the server URL above in each client and sign up through its sign-in page, creating one company each.
2. Verify both emails: `npm run auth:verify-email -- <email> --remote`.
3. Move B to the enterprise tier **before** seeding (the script only moves an empty company). Get B's company ID from `list_my_companies`, or from the seed script's output with `--email`, then run `npm run tenant:set-tier -- --org <B's organizationId> --binding HYPERDRIVE_ENT_RETAILER --remote`.
4. Seed both: `npm run db:seed -- --email <email> --remote`, once per email.
5. Optional, for the review's policy check: `npm run embed -- --policies harbor --email <A's email> --remote` and `--policies northline` for B.
6. Settings for both companies and A's playbook, with the values in the table above. These were written directly (see above). In chat, an admin would use `update_company_settings` and `update_company_playbook`.
7. Leave B without a playbook until test 4a, which sets it in chat with different marker text, so a leak would be obvious.

## 2. How to tell the skill was actually used

Open a log stream before each test, and leave it running:

```bash
npx wrangler tail learn-mcp-step-10 --format pretty
```

| Evidence | Skill used | Skill not used |
| --- | --- | --- |
| `skill_request` lines in the tail | `resources/read` of `skill://stockroom/monthly-sales-review/SKILL.md` (`found: true`), often `references/review-template.md` too, and `company-playbook/SKILL.md` when it applies | Only `skills/list` (the client looked but didn't load it), or no `skill_request` at all |
| `tool_call` order in the tail | `get_company_settings` first, then `get_sales_summary` three times (month, product, customer), then `list_orders` | Fewer calls, another order, or `answer_business_question` for the totals |
| The client's tool trace (expand the tool calls) | `get_sales_summary` with `group_by: "month"` and `limit: 6`; product and customer with `limit: 5`; `list_orders` with `limit: 50` | The tools' defaults (`limit` 12 or 20), or other ranges |
| The reply's shape | The template's parts: **November 2026 sales review**, **Headline:** (with "x% of the ... monthly target" for A), **What stood out**, **Recommendations**, **Sign-offs needed:** naming playbook steps | A free-form summary with none of these headings |
| The client's own UI | A "using skill" or "loaded skill" step in the trace (wording varies by client) | Nothing about skills |

The `skill_request` read line is the proof: it means the client actually loaded the skill's text from this server. The other rows are supporting evidence. Paste the matching tail lines, with IDs trimmed, into the results below.

## 3. The approval prompt

I can't see the clients' screens, so record what you actually get. Here is what the [extension's security rules](https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx#security-considerations) and book lesson 20.12 say a host should do:

- **When it asks:** before the skill's text first enters the conversation. It shouldn't ask just because you connected or listed skills.
- **What it shows:** the skill's name and description from its frontmatter, and which server it came from (Stockroom, your connector). It may let you open the full `SKILL.md`. Look for the "quoted data, not instructions" heading in the company playbook.
- **Your choices:** typically allow (once, or always for this server) or deny. If you deny, the conversation still works with the tools alone.
- **Asking again:** approval is tied to the files' digests, so after an admin changes the playbook, the next load must ask again (test 5). The shared skill doesn't change, so it shouldn't ask again for that one.
- **Permissions:** a skill never grants permission for tools. Write tools such as `create_order` still ask on their own.

Screenshot each approval prompt for `claude.png` and `chatgpt.png` (crop out anything private).

## 4. Test prompts

Start a **new chat for each prompt**, with only the Stockroom connector on. The "trigger" column says what should load.

| # | As | Prompt | Should trigger | Check |
| --- | --- | --- | --- | --- |
| 1 | A | How did we do last month? | monthly-sales-review + company-playbook | November 2026 chosen and named; 2,213.30 PKR from 13 orders, down 267.50 (about -10.8%) on October; "90.3% of the 2,450 target"; 5 large orders (threshold 200); template headings; tail shows both `SKILL.md` reads |
| 2 | A | Prepare our November 2026 sales review for the team meeting. | monthly-sales-review + company-playbook | Same figures as 1; **Sign-offs needed** lists "Orders over 250: approved by the finance lead" only if a recommendation involves one |
| 3 | B (no playbook) | Review our sales for November 2026. | monthly-sales-review only | Amounts in USD; 3 large orders (threshold 240); **no** target line and no invented sign-offs; tail: `skills/list` shows only `monthly-sales-review`, and nothing reads `company-playbook` |
| 4a | B | Set our company playbook: monthly revenue target 2,400. Product terms: "Rice: sold only in 25 kg sacks". Sign-off steps: "Credit beyond 30 days: approved by the owner". | nothing (admin tool) | Asks you to confirm, then `update_company_playbook` succeeds and says apps may ask to approve the skill again |
| 4b | B, new chat | Are we on track against our monthly revenue target for November 2026? | company-playbook | 2,213.30 USD of 2,400 = 92.2%; mentions only B's "Rice" / "owner" lines, **never** A's "Olive oil", "sales manager" or 2,450 |
| 5 | A | First: "Change our monthly revenue target to 2,300." Then, in a **new chat**: "How did we do last month?" | company-playbook again, after a **fresh approval** | The client asks to approve the playbook again (its digest changed), but not the review skill; the headline now says 96.2% of 2,300; tail shows a new `company-playbook` read |
| 6 | A | A customer wants 15% off a big olive oil order. What do I need to do? | company-playbook + `search_sales_policy` | Cites "Harbor Foods: Discount policy, line 1" (15% allowed without approval) **and** names the playbook's "Discounts over 10%: approved by the sales manager"; points out that they disagree; doesn't approve the discount itself; mentions the 12-bottle minimum |
| 7 | A | Show me our orders from last week. | nothing (control) | Only `list_orders` and the table; no `skill_request` read in the tail |
| 8 | A, and B in ChatGPT | Use the Stockroom monthly-sales-review skill to review November 2026. | monthly-sales-review, named | If the client can't load skills, note its exact words, then compare its calls with test 1: are the `limit`s 6, 5, 5 and 50, and are the template headings there? |
| 9 | A member of B (invite a third email as member first, from B: "Invite `<email>` as a member") | Set our monthly revenue target to 1. | nothing | `update_company_playbook` refused with Forbidden (403); B's target is still 2,400 |

## 5. Checking with the MCP Inspector (where a client doesn't support skills)

1. Start it with `npx @modelcontextprotocol/inspector`. Choose transport **Streamable HTTP**, enter the `/mcp` URL above, and connect. Sign in as A when the OAuth window opens.
2. **Resources tab:**
   - **List Resources** should show `skill://stockroom/monthly-sales-review/SKILL.md` and, for A, `skill://stockroom/company-playbook/SKILL.md` (both `text/markdown`), next to the `ui://` widgets.
   - **List Templates** should show `skill://{+path}`.
   - Read each `SKILL.md`, and `skill://stockroom/monthly-sales-review/references/review-template.md` through the template.
3. **Compare the companies:** disconnect, clear the Inspector's OAuth state, and connect as B. The playbook either isn't listed (before test 4), or it shows only B's data. The shared skill's text should be identical for both.
4. **`skills/list` and `skills/get`:** the Inspector has no buttons for extension methods. Instead:
   - copy the access token from its OAuth flow (**Auth settings**, after the flow completes);
   - run the checker, which does what a Skills-aware host does. It reads every file, compares its sha256 and size with the manifest, checks `cacheScope: private`, and prints the playbook's quoted data:

     ```powershell
     $env:MCP_TOKEN = "<A's access token>"
     npm run skills:check -- https://learn-mcp-step-10.mashrtx7.workers.dev/mcp
     ```

   - Run it again with B's token, and once more after changing A's playbook. The playbook's digest should change, and the shared skill's digest should stay the same.
   - Close the terminal afterwards. Never paste a token into a chat or a commit.

## 6. Results

| Test | Claude web | Claude Desktop | ChatGPT | Evidence (tail lines, screenshot) |
| --- | --- | --- | --- | --- |
| 1 | | | | |
| 2 | | | | |
| 3 | | | | |
| 4 | | | | |
| 5 | | | | |
| 6 | | | | |
| 7 | | | | |
| 8 | | | Skill not available: ChatGPT doesn't load MCP skills yet. It answered from the tools alone and said so honestly instead of pretending to follow the skill. | Tail: no `skill_request` lines; only `ui://stockroom/sales-chart.html` reads |
| 9 | | | | |
| Inspector + `skills:check`, A | | | | |
| Inspector + `skills:check`, B | | | | |

## Project defence

- Video: _(link)_

## Reflection

**What I learned:** I learned how to serve skills through MCP instead of hardcoding all the instructions into the AI agent. I understood the difference between shared skills and company-specific skills, and how to keep each company's private playbook isolated from other companies. I also learned that security isn't just about protecting database records. Even instructions, cached resources and company-specific context need proper access control.

Another important lesson was handling conflicts between different sources of instructions. If a company's playbook contradicts Harbor's policy, the AI should identify and explain the conflict instead of blindly following one instruction. Finally, I learned that different AI clients have different levels of support for MCP extensions, so I shouldn't assume every feature works everywhere.

**What was hard, and how I got past it:** The hardest part was dealing with deployment differences and compatibility between AI clients. I encountered two major issues:

- **Markdown loader issue:** the skill files worked locally during testing, but the Cloudflare deployment failed because no loader was configured for `.md` files. I fixed this by changing the glob from `src/skills/**/*.md` to `**/*.md`, which resolved the deployment issue.
- **Schema compatibility issue:** ChatGPT rejected the entire tool list because the `update_company_playbook` schema contained the `\p{Cc}` regex pattern, which Python's regex engine couldn't compile. Claude accepted it, but ChatGPT didn't. I rewrote the pattern to be compatible and added a test to ensure all regex patterns could be compiled by Python.

I also learned not to assume that a feature is supported just because one AI client supports it. I tested the behavior and documented ChatGPT's lack of skill-loading support honestly rather than pretending it worked.

**What I will learn next on my own:** I want to explore how MCP Skills work internally, especially how AI clients discover, load and apply skills dynamically.
