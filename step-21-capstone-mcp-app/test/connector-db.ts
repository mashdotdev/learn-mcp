// Test-only: a raw connection as the connector role (the Worker's
// HYPERDRIVE binding), with NO company set and no transaction opened for you.
// The server's code can't do this: src/db.ts exports only forTenant (and, from
// step 20, forLookup, which sets one lookup ID and no company). The tests
// use it on purpose, to prove what the connector sees when a query runs
// outside forTenant (nothing), and what a pooled connection keeps after a
// transaction ends (no company).
import { env } from "cloudflare:workers";
import { Client } from "pg";

export async function withConnectorNoTenant<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 10_000 });
  // See src/db.ts: pg reports an expected error when the socket closes.
  let closing = false;
  client.on("error", () => {
    if (!closing) console.error("connector test connection error");
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end();
  }
}
