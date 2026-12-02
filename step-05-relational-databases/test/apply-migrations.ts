// Runs before every test file: creates Better Auth's tables in the test D1
// database from migrations/, the same SQL `wrangler d1 migrations apply` runs.
import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
