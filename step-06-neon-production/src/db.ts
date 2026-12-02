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
// direct connection string for the step-06-dev branch (see wrangler.jsonc).
import { env } from "cloudflare:workers";
import { Client } from "pg";

export type Db = Client;

export async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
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
  // That one is expected, so ignore errors once we are closing, and log any
  // other: a query that fails still rejects in `fn`, so callers see it too.
  let closing = false;
  client.on("error", (err) => {
    if (!closing) console.error("Neon connection error", err);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end();
  }
}
