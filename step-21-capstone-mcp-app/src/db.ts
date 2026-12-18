// The Worker's one way into Neon, the business database. Auth stays in D1.
//
// ONE SHARED DATABASE (TENANCY.md). Every Stockroom Inventory company's rows
// live in the same Neon tables (the stockroom-inventory project), kept apart
// by row-level security: one transaction, the company set for that
// transaction only. The tenant context still carries the binding name (from
// the company's D1 tenants row) and forTenant checks it, so a company that
// isn't set up is refused rather than guessed. Tools pass their context and
// never name a database.
//
// It connects through the HYPERDRIVE binding as stockroom_app, the connector
// role: it can read and write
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
// THE EXCEPTION: the Workers Free plan allows 10 Hyperdrive configs, so the
// database may have a Worker secret instead, HYPERDRIVE_URL, holding the
// stockroom_app role's connection string on Neon's own pooler, which also
// pools in transaction mode. Each call then pays for its own connection to
// that pooler, which Hyperdrive would have kept warm. Everything below is the
// same either way.
//
// Locally, `wrangler dev` and the tests use the same secret, from .dev.vars,
// pointing at the staging branch (see scripts/tenant-databases.ts).
import { env, tracing } from "cloudflare:workers";
import { Client } from "pg";
import type { ServiceIdentity } from "./service-identity";
import type { TenantContext as FullTenantContext } from "./tenant";

export type Db = Client;

// Who the queries run for, and where that company's data lives. Both come
// from the request's tenant context (src/tenant.ts), resolved from the
// verified token and the company's D1 tenants row, never from tool input.
// Tools pass their whole context.
export type TenantContext = Pick<FullTenantContext, "orgId" | "dbBinding">;

// The only binding this server accepts: the shared database.
const SHARED_DB = "HYPERDRIVE";

// Turns the context's binding name into the database's connection string:
// its Hyperdrive's, or else its secret's. Fails closed: any other name, or a
// Worker with neither, is an error, never a fallback.
function connectionStringFor(dbBinding: string): string {
  if (dbBinding !== SHARED_DB)
    throw new Error("Unknown database binding for this company.");
  // Bindings and secrets are properties of env, looked up by name.
  const bindings = env as unknown as Record<string, unknown>;
  const binding = bindings[dbBinding] as Partial<Hyperdrive> | undefined;
  if (typeof binding?.connectionString === "string")
    return binding.connectionString;
  const secret = bindings[`${dbBinding}_URL`];
  if (typeof secret === "string" && secret !== "") return secret;
  throw new Error(
    `No Hyperdrive binding ${dbBinding} or secret ${dbBinding}_URL in this Worker.`,
  );
}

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
  // `as`: a service identity (src/service-identity.ts) for work with no person
  // behind it. The transaction then runs as that identity's own database
  // role, which can do only what the job needs.
  options: { readOnly?: boolean; as?: ServiceIdentity } = {},
): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs the caller's company.");
  // The router: this company's database, chosen before any connection opens.
  const connectionString = connectionStringFor(ctx.dbBinding);
  // One line per transaction saying which database it went to, so an
  // operator can confirm the routing with `wrangler tail` (the company and
  // the binding name only: never SQL, values or a connection string).
  console.log(
    JSON.stringify({ event: "db_route", orgId: ctx.orgId, db: ctx.dbBinding }),
  );
  // Step 18: one span per transaction, the only place this server opens one
  // (ARCHITECTURE.md rule 1), so every tool, consumer and Workflow step that
  // touches the database gets a span without instrumenting each of them.
  // Attributes are the same things db_route already logs, never a value from
  // a row.
  return tracing.enterSpan("db.forTenant", async (span) => {
    span.setAttributes({
      "stockroom.org_id": ctx.orgId,
      "stockroom.db": ctx.dbBinding,
      "stockroom.read_only": !!options.readOnly,
      ...(options.as ? { "stockroom.service_identity": options.as.dbRole } : {}),
    });
    return withDb(connectionString, ctx.orgId, async (db) => {
      await db.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
      try {
        // LOCAL: back to the connector role when this transaction ends, so the
        // pooled connection never keeps it. The name is a fixed constant.
        if (options.as) await db.query(`SET LOCAL ROLE ${options.as.dbRole}`);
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
        // The error's name only, never its message: like everywhere else in
        // this server, a Postgres message can quote row values (lesson 19.10).
        const e = err as { name?: string };
        span.recordException({ name: e.name ?? "Error" });
        span.setStatus({ code: "error" });
        throw err;
      }
    });
  });
}

// STOCKROOM'S OWN RECORDS ABOUT A COMPANY (db/migrations/0004_billing.sql).
//
// A company's plan, its Checkout sessions and the Stripe events already
// processed are Stockroom's records about its customer, not the customer's
// business data. forSharedRecords is forTenant for code that has a company ID
// but no tenant context (the Stripe webhook): the same transaction, the same
// company setting, the same row-level security. Only this file names the
// database, so billing code never does.
export function forSharedRecords<T>(
  orgId: string,
  fn: (db: Db) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  return forTenant({ orgId, dbBinding: SHARED_DB }, fn, options);
}

// THE ONE QUERY WITH NO COMPANY SET (db/migrations/0004_billing.sql).
//
// Stripe's webhook arrives with no signed-in user, so it has no company to
// pass to forTenant, and under forced row-level security the connector sees
// no rows at all. It still has to find which company a Checkout session or a
// subscription belongs to, from our own record. forLookup lets a service
// identity do exactly that, and nothing more:
//
//   BEGIN READ ONLY
//   SET LOCAL ROLE stockroom_billing                    -- the identity's role
//   SELECT set_config('app.lookup_key', $1, true)       -- the one ID to find
//   ...the lookup...                                    -- its policies show at
//   COMMIT                                              -- most that ID's rows
//
// No tenant is set, so no company policy matches; the role's own policies
// (0004) show only rows whose session or subscription ID is the lookup key,
// and only their org_id and ID columns. Read-only, like any lookup. The
// caller then sets the company it found (forSharedRecords) before it changes
// anything.
export async function forLookup<T>(as: ServiceIdentity, lookupKey: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const dbBinding = SHARED_DB;
  // An empty key would match nothing anyway, but say so rather than connect.
  if (!lookupKey) throw new Error("forLookup needs the ID to look up.");
  const connectionString = connectionStringFor(dbBinding);
  console.log(JSON.stringify({ event: "db_lookup", actor: as.id, db: dbBinding }));
  return tracing.enterSpan("db.forLookup", async (span) => {
    span.setAttributes({ "stockroom.db": dbBinding, "stockroom.service_identity": as.dbRole, "stockroom.read_only": true });
    return withDb(connectionString, as.id, async (db) => {
      await db.query("BEGIN READ ONLY");
      try {
        await db.query(`SET LOCAL ROLE ${as.dbRole}`);
        await db.query("SELECT set_config('app.lookup_key', $1, true), set_config('statement_timeout', '5000', true)", [lookupKey]);
        const result = await fn(db);
        await db.query("COMMIT");
        return result;
      } catch (err) {
        await db.query("ROLLBACK").catch(() => undefined);
        const e = err as { name?: string };
        span.recordException({ name: e.name ?? "Error" });
        span.setStatus({ code: "error" });
        throw err;
      }
    });
  });
}

// Opens one connection, runs `fn`, always closes it. Not exported: a query
// run here directly would have no company set, so row-level security would
// show it nothing. Everything goes through forTenant above.
// orgId is used only to label a connection error in the logs.
async function withDb<T>(
  connectionString: string,
  orgId: string,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  const client = new Client({
    // Hyperdrive's address for this request, or the secret's for Neon.
    connectionString,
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
        JSON.stringify({
          event: "neon_connection_error",
          orgId,
          code: (err as { code?: string }).code ?? null,
        }),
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
