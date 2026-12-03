// The Worker's one way into Neon, the business database. Auth stays in D1.
//
// It connects through Cloudflare Hyperdrive (the HYPERDRIVE binding in
// wrangler.jsonc) as stockroom_app, the connector role: it can read and write
// business rows, but it can't change the schema and it can't skip row-level
// security. The owner role that runs migrations never serves a request.
//
// What pooling changes: without Hyperdrive, every tool call opened a brand-new
// connection to Neon (a TCP and TLS handshake plus a Postgres sign-in, several
// round trips across the internet), and many concurrent calls could use up
// Neon's connection limit. Hyperdrive keeps a pool of connections open next
// to Neon. `connect()` below now reaches Hyperdrive, which is nearby and
// fast, and Hyperdrive lends us one of its warm connections for each
// transaction. Creating a client per request is the documented pattern: it's
// cheap now, and nothing is kept between requests (book lesson 17.4).
//
// The other side of pooling: a connection we use was used by someone else a
// moment ago, possibly for another company. Hyperdrive pools in transaction
// mode and resets session settings when a connection goes back to the pool,
// but anything that must not outlive our work has to be scoped to one
// transaction (book lesson 19.9).
//
// Locally there is no Hyperdrive: `wrangler dev` and the tests hand us a
// direct connection string for the step-07-dev branch (see wrangler.jsonc).
import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext as FullTenantContext } from "./tenant";

export type Db = Client;

// Who the queries run for. Only the company matters to the database; it comes
// from the request's tenant context (src/tenant.ts), resolved from the
// verified token, never from tool input. Tools pass their whole context.
export type TenantContext = Pick<FullTenantContext, "orgId">;

// THE ONLY WAY TOOLS REACH THE DATABASE (book lessons 19.8 and 19.9).
//
// Opens a transaction, tells Postgres which company it is for, runs the
// tool's queries, and commits (or rolls back if anything throws):
//
//   BEGIN [READ ONLY]
//   SELECT set_config('app.tenant_id', $1, true)   -- the company, as a parameter
//   ...the tool's queries...                        -- RLS filters every one
//   COMMIT
//
// Why each part matters:
// - set_config's third argument, true, scopes the setting to this
//   transaction. With false it would stay on the connection after COMMIT,
//   and the next request that borrows this pooled connection, maybe another
//   company's, would start out as us (lesson 19.9).
// - The company is a query parameter ($1), never pasted into the SQL text.
// - No company, no query: an empty orgId is refused before connecting.
// - Read-only tools pass { readOnly: true }: Postgres then refuses any write
//   in the transaction, a second guard behind the tool's annotations.
// - statement_timeout stops one slow query from holding a pooled connection
//   (and the user) for long; it too ends with the transaction.
export async function forTenant<T>(
  ctx: TenantContext,
  fn: (db: Db) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs the caller's company.");
  return withDb(ctx.orgId, async (db) => {
    await db.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await db.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', '5000', true)",
        [ctx.orgId],
      );
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (err) {
      // If the connection itself broke, ROLLBACK fails too; Postgres discards
      // the unfinished transaction anyway. Report the original error.
      await db.query("ROLLBACK").catch(() => undefined);
      throw err;
    }
  });
}

// Opens one connection, runs `fn`, always closes it. Not exported: a query
// run here directly would have no company set, so row-level security would
// show it nothing. Everything goes through forTenant above.
// orgId is used only to label a connection error in the logs.
async function withDb<T>(orgId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({
    // Hyperdrive's address for this request, with credentials it manages.
    connectionString: env.HYPERDRIVE.connectionString,
    // Neon suspends an idle branch and wakes it on the next connection, which
    // takes a moment. Give up after 10 seconds rather than hang a tool call.
    connectionTimeoutMillis: 10_000,
  });
  // A pg client with no 'error' listener turns any connection error into an
  // unhandled rejection. On Workers, pg's socket adapter reports one every time
  // a connection closes ("This socket has been closed"), after end() has run.
  // That one is expected, so ignore errors once we are closing. Any other is
  // logged by its code only: pg error messages and details can quote row
  // values (lesson 19.10). A failing query still rejects in `fn`.
  let closing = false;
  client.on("error", (err) => {
    if (!closing) {
      console.error(
        JSON.stringify({ event: "neon_connection_error", orgId, code: (err as { code?: string }).code ?? null }),
      );
    }
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end();
  }
}
