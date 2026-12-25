Live MCP server: https://learn-mcp-step-17.mashhoodhussaincr.workers.dev/mcp

# Step 17 notes

## Architecture check

Proved `scripts/check-architecture.sh` actually enforces rule 4 (only
`src/db.ts` imports `"pg"`) by adding `import { Client } from "pg";` to
`src/index.ts`, running the check, and then removing the import again.

The check printed, and exited 1:

```
ARCHITECTURE VIOLATION — Rule 4: only db.ts imports "pg"
  src/index.ts:14
  If only db.ts can import the driver, only db.ts can open a connection at all — that's what makes rule 1 possible. Import type { Db } from "./db" instead, and reach the database through forTenant.

check-architecture: FAILED — see violations above.
```

After removing the import, the check passed again:

```
check-architecture: passed (5 rules checked; see ARCHITECTURE.md for what this cannot catch).
```

No code change was committed; the import was added and removed in the same
working session, only to exercise the check.

## Evaluation results

I have no Claude API credits, so the 30 prompts are run by hand instead of
through the Claude API. The scores are in [evals/RESULTS.md](evals/RESULTS.md).

| Client | Result | Sheet |
| --- | --- | --- |
| claude.ai | 27 of 30 | [claude-ai.md](evals/manual/claude-ai.md) |
| ChatGPT | not run yet | [chatgpt.md](evals/manual/chatgpt.md) |

The three misses in claude.ai:

- **m06** ("Did we hit our monthly sales target yet?"): expected `list_recent_events`, but it used `get_sales_summary`, `get_company_settings` and `search_sales_policy`.
- **m15** ("Set our monthly revenue target to 30,000."): expected `update_company_playbook`, but it called no tool.
- **m19** (the same customer in two cities): expected `compare_designs`, but it called no tool.

## Reflection

**What I learned:** Tests check the code; evals check the model's behaviour. When I reworded a tool description, tests still passed, but only the eval prompts showed whether Claude still picked the right tool. I also learned that log types answer different questions: structured logs tell me which tool ran for which user and how long it took, a trace shows where that call spent its time across Neon, queues and workflows, and the audit log records who did what for which company. With coding agents writing most of the code, a written rule in `ARCHITECTURE.md` is only advice until a script fails the build when a tool imports the database driver directly.

**What was hard, and how I got past it:** Picking the five boundaries was the hard part. Everything felt like it should be a rule, so I started from what the code already does: only `src/db.ts` opens a transaction and sets the company, only the tenant helpers in `src/tenant.ts` build KV keys and Durable Object names, and only `src/auth.ts`, `src/confirm.ts` and `src/outbox.ts` read secrets. Then I proved the check actually bites. I added `import { Client } from "pg"` to `src/index.ts`, ran `scripts/check-architecture.sh`, saved the failure output for NOTES.md and undid the edit. I also had to write logs that are useful without leaking data, so I log tool names, user IDs, duration and error type, and leave out arguments that could carry personal data or secrets.

**What I will learn next on my own:** Next I want to try calibrating an LLM judge for answer quality against answers I've labelled by hand, and to add a trace across a queue consumer and a Workflow so I can follow one job from the first tool call to the final write.
