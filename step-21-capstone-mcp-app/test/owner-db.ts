// Test-only: a connection as the owner role (DATABASE_URL, the staging
// branch), for work the Worker must never be able to do: checking the schema
// and grants, and setting up or deleting test companies' rows.
// The server's own code connects only through src/db.ts, as the connector.
import { env } from "cloudflare:workers";
import { Client } from "pg";

// connectionString defaults to the staging branch.
export async function withOwnerDb<T>(
  fn: (db: Client) => Promise<T>,
  connectionString: string = env.DATABASE_URL,
): Promise<T> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  // See src/db.ts: pg reports an expected error when the socket closes.
  let closing = false;
  client.on("error", (err) => {
    if (!closing) console.error("Neon owner connection error", err);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end();
  }
}
