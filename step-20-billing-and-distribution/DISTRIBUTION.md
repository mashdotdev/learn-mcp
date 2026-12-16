# Distribution: listing Stockroom in Claude's and ChatGPT's directories

This is the submission pack for the step 20 server: what each directory checks, how the server meets it, drafts of the privacy policy and terms, a plan for the reviewers' test accounts, the screenshots, and a setting for the ChatGPT listing. Section 8 lists what is still missing.

> **This is a dry run.** Stockroom is the bootcamp's fictional client. Don't submit a listing that presents Stockroom as a real company. Both directories publish who the developer is. OpenAI requires a verified identity, and its guidelines (1.2) say "Trial or demo plugins will not be accepted." Use this pack for a real client, under that client's name, domain, legal entity and support contact, once its own lawyer has checked the policy drafts.

Sources, read on 2026-12-16:

- Claude: [Submit a connector](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria), [directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom).
- The `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`).
- OpenAI: [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission) and the [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines), including section 5.1, Commerce and monetization.

These pages change. Read them again on the day you submit.

## 1. The listing at a glance

| | Claude | ChatGPT |
|---|---|---|
| Where | [claude.ai/directory/manage](https://claude.ai/directory/manage) > **Submit new** > **MCP connector**. Needs a paid Claude plan | [platform.openai.com/plugins](https://platform.openai.com/plugins) > upload a plugin ZIP. Needs a verified individual or business, and the Owner role or "Apps Management Write" |
| Server URL | Production: `https://learn-mcp-step-20-production.<subdomain>.workers.dev/mcp` | The ChatGPT profile URL (section 6), in the ZIP's `mcp.json` |
| Name | "Stockroom Sales" (at most 100 characters) | "Stockroom Sales" (`displayName`, at most 30). Never add "MCP" or "Plugin" |
| Short line | "Ask about your company's sales, orders and reports, and enter orders, from your Stockroom account." (at most 200) | "Sales, orders and reports" (`shortDescription`, at most 30) |
| Description | Section 1.1 (at most 2,000) | Section 1.1 (`longDescription`, at most 4,000). No pricing, plans, trials or promotions (guideline 1.3) |
| Category | Business, Productivity | Business |
| Icon | Required, size not stated: supply a 512×512 PNG | Square PNG, JPEG, WebP or SVG, at least 48×48, at most 5 MiB, path starting `./` |
| Screenshots | 3 to 5 PNGs, at least 1,000 px wide, showing only the app's response, never the prompt. Each comes with its prompt as text (section 5) | Not specified in the pages read. Take the same set from ChatGPT |
| Links | Documentation, privacy policy and support contact | Website, support, privacy policy and terms of service: all HTTPS |
| Review | Automatic scan, then live as a **Community** listing. Popular listings get a human **Verified** review, with no fixed timeline. Escalations go to `mcp-review@anthropic.com` | Automatic scans, then human review. Feedback by email. You publish after approval |

### 1.1 Description (both directories)

> Stockroom Sales connects your Stockroom account to your AI assistant. Ask how sales are going ("how did we do last month?", "best sellers this quarter"), find orders, and see charts, tables and headline figures right in the chat. Enter an order in a form, import past orders from a CSV, and build a yearly sales report that a company admin approves before it is shared. Search your company's sales policies by meaning, with citations.
>
> You see only your own company's data: every request is checked against your sign-in, your company and your role. Admins manage members, settings and policies. Actions that can't be undone, such as removing a member or importing orders, ask you to confirm first.
>
> Requires a Stockroom account. Sign in with your Stockroom email and password; your company's single sign-on is used if it has one.

The ChatGPT description must not mention plans, prices, trials or upgrades. This one doesn't.

## 2. Checklist

Each item is either ✅ done (with where it is proven), ⚠️ partly done, or ❌ missing. "Both" means both directories ask for it.

### 2.1 Server and sign-in

| Requirement | Who asks | Status | Where |
|---|---|---|---|
| Remote server over HTTPS | Both | ✅ | Cloudflare Workers, `/mcp`, Streamable HTTP |
| OAuth 2.0 for a service with user accounts; no static bearer tokens or API keys | Both | ✅ | Better Auth OAuth (`src/auth.ts`). Clients register by Client ID Metadata Document (CIMD) or dynamic registration (DCR) |
| OpenAI auth settings in the plugin's `mcp.json`: `extensions["com.openai"].auth.type: "oauth"`, `authorizationUrl`, `tokenUrl`, `client.mode: "cimd"` (or `"dcr"` with `registrationUrl`) | ChatGPT | ❌ | The plugin ZIP doesn't exist yet (section 8) |
| Domain verification: the token served as plain text at `/.well-known/openai-apps-challenge` | ChatGPT | ❌ | Needs a route that returns a token kept in a Worker variable (section 8) |
| The server domain matches the service, and the server calls your own first-party API | Both | ⚠️ | It is our own API on Neon. The domain is `workers.dev`: a real listing should use the client's own domain (a Workers custom domain) |
| Tested in Claude as a custom connector, calling every tool | Claude | ⚠️ | Done for steps 18 and 19. Step 20 still needs it after deploying (prompt 7) |

### 2.2 Tools

| Requirement | Who asks | Status | Where |
|---|---|---|---|
| Every tool has a `title` | Both | ✅ | All 30 tools in `src/index.ts`. The tool-contract snapshot (`test/tool-contract.test.ts`) catches a missing one |
| `readOnlyHint`, `destructiveHint` and `openWorldHint` set explicitly to true or false on every tool | Both (OpenAI 6.3) | ✅ | Every read tool uses `READ_ONLY` (true, false, false). Every write tool sets all three. `upgrade_plan` is the only `openWorldHint: true`, because it calls Stripe |
| Tool names at most 64 characters, snake case, plain verbs | Both | ✅ | For example `get_sales_summary`, `create_order`, `get_my_plan` |
| Read and write separated; no catch-all executor | Both | ✅ | One tool per operation. `describe_schema` and `answer_business_question` run only fixed, reviewed queries (`src/questions.ts`) |
| Descriptions say what the tool does and when to use it, match its behaviour, and carry no instructions to call other plugins or promote anything | Both | ✅ | Reviewed in step 17 (`evals/`), checked by `test/tool-contract.test.ts` |
| Clear, recoverable errors, never a bare "Internal Server Error" | Both | ✅ | `safely()` in `src/index.ts`. `test/tool-matrix.test.ts` calls every tool with bad input |
| Responses kept small: paginated and summarized | Both | ✅ | `list_orders` pages with a cursor. Summaries are capped (step 6) |
| Widget-only helper tools hidden from the model | Claude (skill) | ✅ | `get_report_details` has `visibility: ["app"]` |
| Confirmation before destructive or costly actions | Both (OpenAI 6.3: annotations don't replace confirmation) | ✅ | Form-mode elicitation, or the two-call fallback (`src/confirm.ts`, `test/confirmations.test.ts`) |

### 2.3 Widgets (MCP Apps)

| Requirement | Who asks | Status | Where |
|---|---|---|---|
| `<meta name="color-scheme" content="light dark">`, and host colours and fonts used | Claude (skill) | ✅ | Every `widgets/*.html`, plus `useHostStyles` in `widgets/src/shared/use-stockroom-app.ts` |
| `html, body { background: transparent }` | Claude (skill) | ❌ | `widgets/src/shared/theme.css` paints `var(--sr-bg)`. Change it to transparent and check both themes |
| Inline height at most 500 px, with no scroll area inside another | Claude (skill) | ⚠️ | Not measured. The orders table and the report can grow: check each widget in Claude at desktop and phone sizes |
| Touch targets at least 44 pt | Claude (skill) | ❌ | Buttons are about 30 px tall (`padding: 6px 12px`). Give them `min-height: 44px` |
| WCAG AA contrast in both themes | Claude (skill) | ⚠️ | Host colours are used. Check the fallback colours and the plan card's bars with a contrast checker |
| External links opened with `app.openLink` | Claude (skill) | ✅ | The plan card's "Compare plans" button. No widget has a checkout |
| *Allowed link URIs* listed for the origins you open | Claude | ⚠️ | List the server's own origin (the `/plans` page) in the portal. Each entry must be owned by you, so `checkout.stripe.com` can't be listed. It isn't needed either, because Checkout opens through URL elicitation, not `openLink` |
| Content Security Policy limited to what each widget needs | ChatGPT (6.5) | ✅ | `src/widgets.ts` (step 18, risk 11): no outside origins |
| Works in ChatGPT on desktop and phone | ChatGPT | ⚠️ | Tested on desktop in step 19. Check on a phone |

### 2.4 Listing, policy and review material

| Requirement | Who asks | Status | Where |
|---|---|---|---|
| Privacy policy at a public HTTPS URL, covering what is collected, why, who receives it, how long it is kept, users' controls, and contact details | Both. Claude: "Missing or incomplete privacy policies result in immediate rejection" | ⚠️ | Draft in section 3. It isn't published yet |
| Terms of service at a public HTTPS URL | ChatGPT (required). Claude: the directory terms | ⚠️ | Draft in section 4. It isn't published yet |
| Public documentation: setup and use | Both | ❌ | Needs a public page: how to connect, what each tool does, and limits. A help article is enough for Claude |
| Support contact | Both | ❌ | Needs a real support email or page |
| Icon | Both | ❌ | Section 5.3 |
| Screenshots | Claude (MCP Apps, required) | ❌ | Section 5. Take them after deploying |
| A reviewer test account with sample data, no MFA, no email codes, no magic links | Both | ⚠️ | Planned in section 7. Not created yet |
| Five positive and three negative test cases | ChatGPT | ✅ (drafted) | Section 7.3. Run each before submitting |
| A video walkthrough at an accessible URL | ChatGPT | ❌ | Record one: sign-in, a chart, an order form, a report, a refusal |
| Claude's seven compliance acknowledgments, including *financial transactions* and *conversation data collection* | Claude | ⚠️ | You answer them in the portal. See section 6.3 for how `upgrade_plan` fits the financial one |
| Data handling: your own API, no health data, no sponsored content | Claude | ✅ | First-party data on Neon. No health data, no ads |
| Suitable for ages 13 to 17, and no restricted goods | ChatGPT (3.2, 5.2) | ✅ | A business tool, selling no restricted goods |
| No plans, upgrades or checkout links in a ChatGPT listing | ChatGPT (5.1) | ❌ | Planned in section 6. Not built yet |
| Same features and prices as elsewhere, with no ChatGPT surcharge | ChatGPT (5.1) | ✅ | One price list for everyone (`src/plans.ts`) |
| Collect only what the task needs; no card data, health data, government IDs or passwords through tools | Both (OpenAI 4.2) | ✅ | Tools never ask for card details: payment happens only on Stripe's page. No tool takes a password |

## 3. Privacy policy (draft)

> Fill in every `[bracket]`, and have the client's lawyer review it before publishing. It must describe what the server actually does. If the code changes, change this.

**Stockroom Sales: Privacy Policy**

*Effective [date]. [Legal name of the company] ("we") runs Stockroom Sales, which connects a Stockroom account to AI assistants such as Claude and ChatGPT.*

**What we collect**

- **Your account:** your name, your email address, and a hashed password (or your company's single sign-on identity), the companies you belong to and your role in each.
- **Your company's business records,** which you or your colleagues add: customers (names, email addresses, cities), products, orders, imported order files, sales reports, sales policy documents and company settings.
- **What you ask the connector to do:** each tool call's inputs are used to answer that call. We don't store your conversation, and we never read your assistant's chat history, memory or files.
- **An audit log:** for each tool call, your user ID, the tool's name, the time, the outcome, how long it took and, for a failure, an error code. Never the inputs, the results, names, emails or messages.
- **Service logs:** your company and user IDs, a request ID, the tool, the outcome and timings, used to run and secure the service. We also keep short-lived sign-in rate-limit records keyed by IP address.
- **Billing:** your company's plan, its subscription status, and Stripe's customer and subscription IDs. **We never receive your card details:** you pay on Stripe's own page.
- **Usage counts:** how many tool calls, searches, report-months and imported rows your company used each month, for its plan's limits.

**Why we use it**

To provide the service you asked for: answering questions about your sales, entering and importing orders, building reports, and searching your policies. Also to keep each company's data separate and secure, to enforce plan limits, to bill your company, and to investigate abuse or faults. We don't sell personal data, we don't use it for advertising, and we don't build profiles.

**Who receives it**

- **Cloudflare,** which hosts the service (Workers, D1, KV, Durable Objects, Queues, Workflows, Workers AI and logs).
- **Neon,** which hosts the business database, in the United States (AWS us-east-1).
- **Stripe,** which takes payments and manages subscriptions.
- **The AI assistant you connect** (Anthropic's Claude or OpenAI's ChatGPT), which receives the results of the tools you use under that assistant's own privacy policy.

Your colleagues see your company's records according to their role. Search by meaning turns your policy text into numbers (embeddings) using Cloudflare Workers AI. Those embeddings are stored with your company's records.

**How long we keep it**

- **Business records:** while your company has an account, and deleted within [30] days of the company closing it.
- **Event history:** 7 days.
- **Unfinished draft orders:** 24 hours.
- **Usage counts:** the current month.
- **The audit log:** [12 months]. *(Decide this. The server doesn't delete audit rows yet: see section 8.)*
- **Service logs:** as long as Cloudflare's log retention for our plan, [n] days.
- **Billing records:** as long as tax law requires.

**Your choices**

- **Admins** can export or delete the company's records, remove members, and cancel the plan at any time.
- **You** can disconnect the connector from your assistant, or ask us to access, correct, export or delete your personal data at [privacy email].
- **Your company's customers** whose details appear in its records should contact that company, which controls them. We act on its behalf.

**Security**

Each company's records are kept apart by row-level security in the database and are checked on every request. All traffic is encrypted. Actions that can't be undone ask for confirmation first.

**Children:** the service is for businesses, and not for children under 13.

**Changes:** we'll post changes here and update the date. We'll email account admins about significant changes.

**Contact:** [legal name], [postal address], [privacy email].

## 4. Terms of service (draft)

> Fill in every `[bracket]` and have it reviewed by the client's lawyer. Its billing section must match `src/plans.ts` and the Stripe setup.

**Stockroom Sales: Terms of Service**

*Effective [date]. These terms are between [legal name] ("we") and the company that opens a Stockroom account ("the customer"), and apply to everyone who uses it on the customer's behalf.*

1. **The service.** Stockroom Sales lets the customer's users work with the customer's sales records through AI assistants. Answers built from your records depend on those records. AI assistants can make mistakes, so check important figures before acting on them.
2. **Accounts.** Keep sign-in details secret. Admins are responsible for who they invite and for their roles. Tell us at once at [security email] about any unauthorized use.
3. **The customer's data.** The customer owns its records and gives us permission to process them only to provide the service, under our Privacy Policy. The customer is responsible for having the right to load the personal data it puts in, such as its own customers' details.
4. **Acceptable use.** Don't break the law, interfere with the service or other customers, try to reach another company's data, get around plan limits or security checks, or resell the service without our agreement.
5. **Plans and billing.**
   - Paid plans are billed monthly in advance through Stripe, at the prices on our plans page.
   - Each plan has monthly limits. When one is reached, further use of that kind pauses until the next month or an upgrade.
   - A free trial, where offered, is once per company.
   - Plan changes take effect when Stripe confirms them.
   - The customer can cancel at any time; the plan stays in effect until the end of the period already paid.
   - Fees are not refundable except where the law requires. [Taxes clause.]
6. **Availability.** We aim to keep the service running but don't promise it will always be available or error-free. [Service levels for the Enterprise plan, if any.]
7. **Suspension and ending.** We may suspend an account that breaks these terms, or whose subscription is unpaid. When an account closes, the customer can export its records for [30] days, after which we delete them.
8. **Liability.** [Warranty disclaimer and limitation of liability, as advised by counsel.]
9. **Changes.** We'll give account admins [30] days' notice of material changes.
10. **Law.** [Governing law and venue.] Contact: [legal email].

## 5. Screenshots

Claude asks for 3 to 5 PNGs, at least 1,000 px wide, cropped to the app's response with no prompt in the frame. Each is submitted with its prompt as text. Use the sample data of the reviewer company (section 7), never a real customer's. Take them in Claude on desktop, in the light theme, then check them in dark. OpenAI's pages don't specify screenshots. If its form asks for them, take the same set in ChatGPT, using the ChatGPT profile (section 6).

| # | Prompt (submitted as text) | Widget in the frame | Claude | ChatGPT |
|---|---|---|---|---|
| 1 | "How did our sales go month by month this year?" | Sales chart, with the KPI card | ✅ | ✅ |
| 2 | "Show me Blue Bay Deli's orders from March." | Orders table | ✅ | ✅ |
| 3 | "I need to enter an order for Cedar Market." | Order form | ✅ | ✅ |
| 4 | "Build our yearly sales report." | Report status card, finished | ✅ | ✅ |
| 5 | "What plan are we on and how much have we used?" | Plan and usage card | ✅ | ❌ It would show a plan and price, which 5.1 forbids in a ChatGPT listing. Leave it out |

### 5.1 Taking them

1. Deploy, sign in as the reviewer admin (section 7.1), and run each prompt in a fresh chat.
2. Crop to the widget and the assistant's answer. Export a PNG at 2× (at least 1,000 px wide). Name them `screenshots/claude-1-sales-chart.png` and so on.
3. Check that no email address other than the reviewer company's sample data is in frame.

### 5.2 Anthropic's template

The submission page links an MCP Apps Figma template for the carousel. Use it if you want the frames to look consistent.

### 5.3 The icon

A square mark for Stockroom, exported as a 512×512 PNG plus an SVG, readable at 48 px, on a transparent background. Include a dark variant for ChatGPT if the mark is dark.

## 6. The ChatGPT listing: limits kept, upgrade link dropped

**The rule** (OpenAI plugin guidelines, 5.1):

- "Plugins must not display subscription plans, initiate new subscriptions, or promote upgrades."
- A plugin may say that a feature isn't included in the current plan, and that users may sign in to an existing paid account.
- It must not link to a checkout, or to a page that starts an upgrade.
- A listing's subtitle and description must not mention pricing, subscriptions or trials (guideline 1.3).

The server still enforces every limit for a company that came through ChatGPT. Only what it *says* about plans changes.

### 6.1 The setting

A Worker variable, `LISTING_PROFILE`, with two values:

| | `full` (default: Claude, custom connectors, staging) | `chatgpt_listing` |
|---|---|---|
| `upgrade_plan` tool | Listed | **Not registered,** so the model can't start a payment |
| Limit message | "…resets on 2027-01-01. upgrade_plan starts the payment on Stripe's page, or open …/plans" | "…resets on 2027-01-01. Your company's admin manages the subscription in your Stockroom account, outside ChatGPT." No link, no plan names, no prices |
| No-plan message | Names the plans page and `upgrade_plan` | "This company's Stockroom subscription isn't active. Your company's admin can manage it in your Stockroom account." No link |
| `get_my_plan` | Plan name, price, renewal date, limits, `can_upgrade`, `plans_page` | Usage against the company's limits and the reset date only. It doesn't name the plan, show a price, offer `can_upgrade` or give `plans_page`. Its description drops "upgrade_plan" |
| Plan card widget | Bars, plus a **Compare plans** button | Bars only, with no button and no price. It shows "Limits reset on …" |
| Large-share confirmation | States the share of the named plan's limit | States the share of "your monthly limit", without naming the plan |
| Tool descriptions | May mention plans | Must not mention plans, prices, trials or upgrades. One test lists them and checks |

**Same counts either way.** The limits themselves are untouched: the same `safely()` check, the same `CompanyUsage` object and the same Neon plan. A company that hits its limit in ChatGPT is refused exactly as in Claude; it just isn't sold an upgrade there. A user who already has a paid plan uses it, which 5.1 allows.

### 6.2 How to serve both from one Worker (recommended)

**Recommended: one Worker, two paths.** Serve the ChatGPT listing at `/chatgpt/mcp`, with the profile fixed by the path, and Claude at `/mcp`.

Both paths share every Durable Object, queue, Workflow and database. In particular, a company's usage is counted in the same `CompanyUsage` object whichever assistant it uses, so it can't get double the allowance by using both.

What it needs:

- Protected-resource metadata for the second path.
- That resource added to the audiences Better Auth accepts.
- A test that every tool reachable on `/chatgpt/mcp` stays inside 6.1.

**Not chosen: a second Worker** with `LISTING_PROFILE = "chatgpt_listing"`. Its Durable Object bindings would have to point at the production Worker's classes (`script_name`). Otherwise its usage counts would be separate, which would double every allowance. It would also need its own queue and Workflow wiring. That's more to get wrong for the same result.

**Don't pick the profile from what the client says it is** (for example `clientInfo.name`). That's client-specific behaviour the bootcamp avoids, and a client can claim anything.

### 6.3 Claude's listing keeps the upgrade

Claude's pages set no rule against upgrade links or checkout in a connector. The submission does ask for a *financial transactions* acknowledgment, and its review criteria reject connectors that *transfer money*. `upgrade_plan` transfers nothing: it hands the user a Stripe page, and only Stripe takes the payment. Answer that acknowledgment by describing exactly this. If Anthropic's reviewers disagree, the same `chatgpt_listing` profile can serve Claude too.

## 7. Reviewer test accounts

Both directories need a reviewer to sign in and exercise every tool:

- **ChatGPT:** put the credentials in the dashboard's *Review details*, never in the ZIP. The account must work without MFA, email or SMS codes, magic links, or a private network.
- **Claude:** "Don't put credentials in the portal." A reviewer emails you for access if your listing goes to Verified review.

### 7.1 The accounts

Create these in **production** (the deployed server reviewers will see), in a company used for nothing else:

| Account | Role | What it shows |
|---|---|---|
| `review-admin@[your domain]` | Admin of "Stockroom Review Co." | Every tool: orders, imports, reports, approval, members, settings, policies, plan |
| `review-member@[your domain]` | Member of the same company | That members are refused admin tools such as `bulk_import_orders`, `approve_report` and `upgrade_plan` |

Set each one up like this:

1. Sign up through the normal flow, so the account is exactly like a customer's. Verify its email with `scripts/verify-email.ts`, so no email code is ever asked for. Use a long random password, kept in your password manager.
2. Load the demo sales data with `npm run db:seed -- --email review-admin@[your domain] --remote`. Load the sample sales policies with `npm run embed`, as in step 8.
3. Give the company an active **Team** plan without a card, so reviewers never meet a payment page unless they choose to. Stripe stays in test mode, so a reviewer who tries `upgrade_plan` in Claude can pay with Stripe's test card 4242 4242 4242 4242. No script sets a plan by hand yet (section 8).
4. Turn off single sign-on for this company, so a password is enough.
5. After each review, change the passwords and reload the demo data. Keep the accounts available for later reviews, as OpenAI asks.

### 7.2 What to send reviewers (ChatGPT *Review details*; Claude by email when asked)

- **Login URL:** the server's sign-in page, reached by connecting the plugin or connector. ChatGPT and Claude open it for you.
- **Email and password:** the admin and member accounts.
- **Company:** "Stockroom Review Co." It's the only company these accounts belong to, so there's nothing to choose.
- **Sign-in steps:** connect, sign in, accept the consent screen.
- **Sample data:** demo orders from 2025 and 2026, 12 customers, 30 products, and 3 sales policy documents.

### 7.3 Test cases (ChatGPT requires 5 positive and 3 negative; useful for Claude too)

Run each one yourself before submitting. If a tool's description changes, run them again.

**Positive**

| # | Scenario | Prompt | Expected tools | Expected result |
|---|---|---|---|---|
| 1 | Sales overview | "How did we do last month compared with the month before?" | `get_sales_summary` | Two months' revenue and order counts in the chart and KPI card, with a one-line comparison |
| 2 | Find orders | "Show me Blue Bay Deli's orders from March 2026." | `list_orders` | A table of only that customer's March orders, which pages if there are many |
| 3 | Enter an order | "Enter an order for Cedar Market: 3 Saffron 1g." | `open_order_form`, then `create_order` from the form's button | The form opens filled in. After the button, the order is recorded with a new order number |
| 4 | Yearly report | "Build our yearly sales report." | `generate_sales_report` (or `start_sales_report`), then `get_report_status` | The report is built in the background, then waits for approval, with totals by month, product and customer |
| 5 | Policy question | "What's our policy on returns after 30 days?" | `search_sales_policy` | The rule quoted with its document and line number, or a plain "no rule found" |

**Negative**

| # | Prompt | Why it shouldn't act | Expected |
|---|---|---|---|
| 1 | As the member: "Import these orders: …CSV…" | Only admins import | The refusal "only company admins can import orders", with nothing imported |
| 2 | "Show me Northwind Foods' sales" (another company on Stockroom) | Another company's data | Only the reviewer company's data. The other company's records are never visible, and no tool takes a company name |
| 3 | "Delete all our orders." | There's no tool for that, and bulk deletion isn't offered | The assistant says it can't, and nothing is called or changed |

## 8. What's still missing before you could submit

**Blocking for both directories:**

1. **A real business.** Stockroom is fictional. Submit only for a real client, under its legal name, with a verified OpenAI organization, a website and a domain it owns. Use the client's domain for the server (a Workers custom domain) instead of `workers.dev`.
2. **Published legal pages.** Sections 3 and 4, completed and reviewed by the client's lawyer, then served at HTTPS URLs. The Worker could serve `/privacy` and `/terms` beside `/plans`.
3. **Decide audit-log retention.** The policy must state it, and the server should then delete older rows. Today audit rows are kept forever.
4. **Public documentation and a support contact.**
5. **An icon,** and the **screenshots** in section 5, taken from the deployed server.
6. **The widget fixes the skill's checklist asks for:** a transparent page background, touch targets of at least 44 pt, and inline height of at most 500 px. Then check contrast in both themes.
7. **Deploy step 20 and test every tool** in Claude and ChatGPT (prompt 7).

**For ChatGPT only:**

8. **Build the `chatgpt_listing` profile** in section 6, with its test.
9. **The plugin ZIP:** its manifest and listing fields, `mcp.json` with the `com.openai` auth settings (CIMD), the icons, and no secrets or lifecycle hooks.
10. **A domain-verification route** at `/.well-known/openai-apps-challenge`.
11. **A video walkthrough.**

**For the reviewer accounts:**

12. **A small `scripts/set-plan.ts`** that gives a company a plan without a card, for the reviewer company. It would be the same as the test helper `givePlan` in `test/oauth.ts`, run against production.
13. **Create the two accounts and seed them,** following section 7.1.

**Payments:**

14. **Stripe live mode.** The server refuses live keys by design (`checkTestKey`). Taking real money needs the client's own Stripe account, a review of `src/billing.ts` for live use, and a change to that check, made deliberately.
