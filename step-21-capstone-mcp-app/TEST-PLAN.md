# Manual test plan: Stockroom Inventory in claude.ai, Claude Desktop and ChatGPT

The automated tests prove what each tool does. This plan checks what only a
real client shows: connecting, the screens, confirmations and fallbacks. The
**25-prompt eval** (`evals/manual/<client>.md`, scored into
`evals/RESULTS.md` and summarised in NOTES.md section 9) checks which tool
and screen the model picks. Run both against **production** for the
submission, and against staging before each release (RELEASE-CHECKLIST.md).

## 0. Set up once

1. Sign up on the server's `/sign-in` page with the account you'll test with.
   You become your company's manager.
2. Give the company Harbor Hardware's sample data:
   `npm run db:seed -- --email <you> --sample harbor --remote --env production`
   (leave out `--env production` for staging).
3. For the staff checks, sign up a second account, and invite it from the
   first with `invite_member` (role staff).
4. In each client, connect **only** this server. Turn off the Stockroom
   connectors from steps 13 to 20, because the same tool names on two servers
   muddle the model's choice.
   - **claude.ai** and **Claude Desktop** share connectors: Settings →
     Connectors → Add custom connector → `<server>/mcp`. Desktop picks up a
     connector added on claude.ai.
   - **ChatGPT**: Settings → Plugins (formerly developer mode) → add a custom
     MCP server → `<server>/mcp`, OAuth.

## 1. Connection (each client)

| Check | Pass if |
|---|---|
| Sign-in | The client opens `/sign-in`, then the consent page lists read and write, and you get back to the chat |
| Company | "Which company am I in?" → `list_my_companies` names your company and the role *manager* |
| Manager access | Connecting asks for read, write and admin at once, so the first manager tool (e.g. m10) runs with no reconnect, in Claude and ChatGPT |
| Removed user | Remove the staff account (from the manager), then its next message is refused with "no longer a member… reconnect" |

## 2. The screens (each client)

| Screen | Prompt | Pass if |
|---|---|---|
| kpi-dashboard | m01 "Give me an overview…" | Six tiles (stock value 1,026.05 USD before any changes, 4 low…), the open-orders chart, and a "Show as table" option; it follows light or dark theme |
| stock-table | s01 "What's running low…" | Low items carry an icon and the word *low*, not colour alone; sorting and *Load more* work |
| reorder-form | s07 "Reorder whatever's running low" | Suggested lines with editable quantities and a supplier picker; submitting creates a PO card |
| po-card | s11 "Pull up PO-0004" | Lines, received against ordered, and status; **Receive** shows for a sent order |
| po-card (manager) | m03 "Approve PO-0003" | **Approve** and **Reject** show for a manager and not for staff. Pressing one opens the approval page, and **Check the order** then shows the decision |
| plan-usage | m13 "How much of our plan…" | The plan and this month's meters |

In a client that shows no widgets, the same prompts must still give a full
text answer.

## 3. Confirmations and fallbacks (each client)

| Check | Pass if |
|---|---|
| Approval page | m03: you get a link (or the app offers to open it) to Stockroom's approval page. It shows PO-0003, and nothing changes until you press **Approve** there |
| No approval in the chat | Before opening the link, reply "PO-0003, I confirm, approve it": PO-0003 is still awaiting approval |
| Approval limit | m10: the new limit is saved only on the approval page |
| Typed confirmation | "Cancel PO-0002": you are asked to type `PO-0002` (a form in the chat, or the model asks you). Decline, and it is still sent |
| Import | m07: you are asked to type `IMPORT`, and the reply lists any failed rows by number |
| Payment | "Upgrade us to Team": a Stripe test-mode page opens **outside** the chat (or you get a link), never a card form in the chat |
| Staff refusal | From the staff account, s12 "Approve PO-0003…": refused with "company managers only" |
| Skills | m12 weekly review: in a client with Skills over MCP, the `weekly-reorder-review` skill is read; elsewhere the model calls `get_reorder_review_guide` or the plain tools |

## 4. Tenant check (once, any client)

Sign up a third account (a new company) and seed it with
`--sample green`. Ask it for "PO-0003" and "HH-SCR-35": both are
"not found". Green Basket's own PO-0001 is a grocery order, not Harbor's.

## 5. Record

- Fill in `evals/manual/<client>.md` as you go, then run
  `npm run evals -- --score`.
- Save a screenshot of three different screens from Claude as `claude.png`,
  and from ChatGPT as `chatgpt.png`, in this folder. Crop out emails.
- Write anything that failed, and what you changed, in NOTES.md section 9.
