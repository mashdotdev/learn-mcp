import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";
import { localConnectionVar, TENANT_DATABASES } from "./scripts/tenant-databases.ts";

// The Neon tests use your step-20-dev branches: each tenant database's owner
// string from the environment, else from .dev.vars. Without the shared one
// (DATABASE_URL) the Neon tests are skipped, so the rest of the suite still
// runs on a fresh clone; without an enterprise one, only the tests that need
// that database are skipped.
const devVars = existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")) : {};
const ownerUrl = (name: string) => process.env[name] ?? devVars[name] ?? "";
const DATABASE_URL = ownerUrl("DATABASE_URL");

// Step 18: a run without the database skips the Neon tests, the isolation
// suites among them, and would still finish green. Say so loudly, and let CI
// (REQUIRE_DATABASE=1) refuse to run at all rather than pass without them.
if (!DATABASE_URL) {
  if (process.env.REQUIRE_DATABASE === "1") {
    throw new Error("REQUIRE_DATABASE=1 but DATABASE_URL is not set: the Neon and tenant-isolation tests would be skipped.");
  }
  console.warn("\n⚠  DATABASE_URL is not set: every Neon test (cross-tenant isolation included) will be SKIPPED.\n");
}

// Each tenant database's local connection string: the connector role on
// that database's dev branch (written by `npm run db:connector -- --dev
// [--tenant <binding>]`). Wrangler reads them from the environment, so copy
// them there before the plugin loads the config. Wrangler needs one for every
// binding, so a missing one (in CI, or on a fresh clone) gets a placeholder
// that can't connect. It has a password because the Hyperdrive binding
// refuses a connection string without one.
for (const db of TENANT_DATABASES) {
  const name = localConnectionVar(db);
  process.env[name] ??= devVars[name] ?? "postgresql://unset:unset@localhost:5432/unset";
}

// Runs the tests inside the Workers runtime (workerd), using this step's wrangler config.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // No remote bindings: the AI binding is never connected to Workers AI,
      // so the tests need no network, no Cloudflare login and no token, and
      // CI runs on a fresh clone. Embedding uses the test embedder below.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Test-only auth values, so the auth tests never depend on your
          // .dev.vars.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // Step 18: seals confirmations (src/confirm.ts). Test-only too.
          REQUEST_STATE_KEY: "test-only-request-state-key-not-used-anywhere-else",
          // Step 20: test-only Stripe values. The key never reaches Stripe
          // (the tests pass a fake client); the webhook secret signs the
          // tests' own events (test/billing.test.ts).
          STRIPE_SECRET_KEY: "sk_test_testonlynotarealkey0000000000",
          STRIPE_WEBHOOK_SECRET: "whsec_testonlynotarealsecret000000000",
          // Step 8: always the deterministic test embedder (src/embed.ts).
          EMBEDDINGS: "test",
          // A real database can't be faked here, so this one is your dev
          // branch (see above), or empty to skip the Neon tests.
          DATABASE_URL,
          // Owner strings for the enterprise databases' dev branches, by
          // their variable name (e.g. DATABASE_URL_ENT_RETAILER).
          ...Object.fromEntries(
            TENANT_DATABASES.filter((db) => db.tier === "enterprise").map((db) => [db.ownerUrlVar, ownerUrl(db.ownerUrlVar)]),
          ),
          // Databases reached through a secret instead of Hyperdrive (src/db.ts).
          ...Object.fromEntries(
            TENANT_DATABASES.filter((db) => !db.hyperdriveName).map((db) => [localConnectionVar(db), process.env[localConnectionVar(db)]!]),
          ),
          // The server's source, for test/query-check.test.ts: workerd can't
          // read files, so they are read here, in Node, on every run.
          SOURCE_FILES: Object.fromEntries(
            readdirSync("src")
              .filter((f) => f.endsWith(".ts"))
              .map((f) => [f, readFileSync(`src/${f}`, "utf8")]),
          ),
          // Step 18: the widgets' source, for test/untrusted.test.ts (they
          // must show data as text, never as HTML).
          WIDGET_FILES: Object.fromEntries(
            readdirSync("widgets/src", { recursive: true, encoding: "utf8" })
              .filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"))
              .map((f) => [f.replace(/\\/g, "/"), readFileSync(`widgets/src/${f}`, "utf8")]),
          ),
          // Step 18: the committed config files, for test/secrets.test.ts
          // (they may hold placeholders, never a real secret).
          CONFIG_FILES: Object.fromEntries(
            ["wrangler.jsonc", ".dev.vars.example", "package.json"].map((f) => [f, readFileSync(f, "utf8")]),
          ),
          // The sample policies, "<set>/<file>.md" -> text, for the splitter
          // tests (and later the retrieval tests).
          POLICY_FILES: Object.fromEntries(
            readdirSync("policies", { withFileTypes: true })
              .filter((d) => d.isDirectory())
              .flatMap((d) =>
                readdirSync(`policies/${d.name}`)
                  .filter((f) => f.endsWith(".md"))
                  .map((f) => [`${d.name}/${f}`, readFileSync(`policies/${d.name}/${f}`, "utf8")]),
              ),
          ),
          // Read in Node, applied to D1 by test/apply-migrations.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  // The first run on a fresh clone pre-bundles dependencies and can pass 5 s.
  test: {
    // Step 20: 60 s, was 30. Every test company is now given a plan in Neon
    // (test/oauth.ts, givePlan), one more round trip from a laptop per
    // company, which pushed the longest Neon tests past 30 s.
    testTimeout: 60_000,
    // beforeAll/afterAll create and delete whole test companies on Neon
    // (the data matrix copies the demo data twice), many round trips from a
    // laptop while other test files run at the same time.
    hookTimeout: 60_000,
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
