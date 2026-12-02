// The Worker's one way into Neon, the business database. Auth stays in D1.
//
// Each call opens a connection, runs `fn` and always closes the connection,
// even when `fn` throws. Nothing is kept between requests (book lesson 17.4):
// a connection left open in a module variable would be shared by different
// callers, and Workers may run each request in a different isolate anyway.
//
// `pg` (node-postgres) talks the normal Postgres protocol over TCP, which
// Workers support. Step 6 swaps DATABASE_URL for Hyperdrive's connection
// string, which pools connections and removes most of this per-request cost,
// without changing this helper's shape.
import { env } from "cloudflare:workers";
import { Client } from "pg";

export type Db = Client;

export async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({
    // A secret, never a var: it holds the database password. From .dev.vars
    // locally and from `wrangler secret put DATABASE_URL` when deployed.
    connectionString: env.DATABASE_URL,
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
