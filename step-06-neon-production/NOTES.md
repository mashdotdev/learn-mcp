# Step 06 notes

Live `/mcp` URL: https://learn-mcp-step-06.mashrtx7.workers.dev/mcp

## Row-level security: planted bugs (book lesson 19.12)

Each bug was planted on its own in the working tree (bug 2 on the `step-06-dev` database), run against the checks, then removed. None was ever committed. After all three were removed, the full suite passed again: 9 files, 95 tests.

The checks:

- **Query check** (`test/query-check.test.ts`) reads the code in `src/`.
- **Role check** (`test/role-check.test.ts`) reads Postgres's catalog as the owner.
- **Data matrix** (`test/data-matrix.test.ts`) acts as company A against every table and tool, looking for company B's marker rows and wrong counts.

| # | Planted bug | What changed | Caught by | Did any row leak? |
| --- | --- | --- | --- | --- |
| 1 | A tool query with no `WHERE` clause | `companyHasOrders` in `src/questions.ts` became `SELECT 1 FROM orders LIMIT 1` | **Query check**: "names the company in every query that touches a business table", which listed `questions.ts: "SELECT 1 FROM orders LIMIT 1"` | No. Row-level security still filtered the query, so the data matrix and the sales tests passed. Only reading the code finds this bug, which is the point of lesson 19.12. |
| 2 | A policy without `WITH CHECK` | On `step-06-dev`, the `orders` policy was recreated with `USING` only | **Role check**: "gives every business table a company policy with both USING and WITH CHECK" | No. For a `FOR ALL` policy with no `WITH CHECK`, Postgres reuses `USING` for writes, so the matrix's attempts to write company B's rows were still refused. The rule for writes was only implicit, and it would break as soon as someone split the policy into one per command. |
| 3 | A query outside `forTenant` | `withDb` exported from `src/db.ts`, and `describe_schema` called it directly | **Query check**: "connects to Postgres in exactly one place" (`index.ts uses withDb, which sets no company`). **Data matrix**: "describe_schema counts exactly A's rows". **Sales tests**: `describe_schema` | No. With no company set, the query failed closed: it saw 0 rows instead of A's, so the tool reported an empty company. |

## What row-level security doesn't cover, and what closes it (lesson 19.10)

| Gap | How it's closed | Checked by |
| --- | --- | --- |
| A role that bypasses RLS | The Worker connects only as `stockroom_app` (created with SQL, so no `BYPASSRLS` and not in `neon_superuser`). The owner never serves requests. | Role check, `db.test.ts` |
| `TRUNCATE` (RLS doesn't apply to it) | Revoked from `PUBLIC`, `stockroom_app` and the owner (migration 0005) | Role check |
| `SECURITY DEFINER` functions, ordinary views, materialized views | There are none the connector can execute or read | Role check |
| Keys checked across companies | Every primary and foreign key starts with `org_id` (step 5) | Schema tests |
| "Not found" revealing another company's row | Lookups run under RLS, so another company's row is simply missing, and the message is identical | Data matrix: "not found" |
| A company setting surviving on a pooled connection | `set_config('app.tenant_id', $1, true)` in `forTenant` only | Query check, and the data matrix's 50 switches on one connection |
| Hyperdrive's cache serving one company's rows to another | Caching disabled on the `learn-mcp-step-06` config | `npx wrangler hyperdrive get` |
| Rows in logs and errors | Logs hold only the tool, company, error name, Postgres code and constraint. Tool errors never quote the database's message or detail. | Code review (`safely()` in `src/index.ts`, `src/db.ts`) |
