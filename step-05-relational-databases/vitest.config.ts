import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using this step's wrangler config.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only values, so the tests never depend on your .dev.vars.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // Read in Node, applied to D1 by test/apply-migrations.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  // The first run on a fresh clone pre-bundles dependencies and can pass 5 s.
  test: {
    testTimeout: 30_000,
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
