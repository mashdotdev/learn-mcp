import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

// The Neon tests use your step-07-dev branch: DATABASE_URL from the
// environment, else from .dev.vars. Without one they are skipped, so the rest
// of the suite still runs on a fresh clone.
const devVars = existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")) : {};
const DATABASE_URL = process.env.DATABASE_URL ?? devVars.DATABASE_URL ?? "";

// The HYPERDRIVE binding's local connection string: the connector role on the
// dev branch (written by `npm run db:connector -- --dev`). Wrangler reads it
// from the environment, so copy it there before the plugin loads the config.
const LOCAL_HYPERDRIVE = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
process.env[LOCAL_HYPERDRIVE] ??= devVars[LOCAL_HYPERDRIVE] ?? "postgresql://unset@localhost:5432/unset";

// Runs the tests inside the Workers runtime (workerd), using this step's wrangler config.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only auth values, so the auth tests never depend on your
          // .dev.vars.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // A real database can't be faked here, so this one is your dev
          // branch (see above), or empty to skip the Neon tests.
          DATABASE_URL,
          // The server's source, for test/query-check.test.ts: workerd can't
          // read files, so they are read here, in Node, on every run.
          SOURCE_FILES: Object.fromEntries(
            readdirSync("src")
              .filter((f) => f.endsWith(".ts"))
              .map((f) => [f, readFileSync(`src/${f}`, "utf8")]),
          ),
          // Read in Node, applied to D1 by test/apply-migrations.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  // The first run on a fresh clone pre-bundles dependencies and can pass 5 s.
  test: {
    testTimeout: 30_000,
    // beforeAll/afterAll create and delete whole test companies on Neon
    // (the data matrix copies the demo data twice), many round trips from a
    // laptop while other test files run at the same time.
    hookTimeout: 60_000,
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
