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
