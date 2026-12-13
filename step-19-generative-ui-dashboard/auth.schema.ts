// Used only by the Better Auth CLI to generate D1 migrations, never by the
// Worker:
//   npx auth generate --config auth.schema.ts --output migrations/NNNN_name.sql
//
// The CLI can't reach D1, so it compares the plugins' schema against an
// in-memory SQLite database (Node's built-in node:sqlite) with every existing
// migration replayed into it. The output is then only what's new.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth";

const db = new DatabaseSync(":memory:");
for (const file of readdirSync("migrations")
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  db.exec(readFileSync(`migrations/${file}`, "utf8"));
}

export const auth = createAuth({
  // Better Auth detects node:sqlite here and D1 in the Worker; both speak
  // SQLite, so the generated SQL runs on D1.
  AUTH_DB: db as unknown as D1Database,
  BETTER_AUTH_URL: "http://localhost:8787",
  BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret",
});
