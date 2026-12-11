// The test-only binding added in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    // File name -> contents of every src/*.ts file.
    SOURCE_FILES: Record<string, string>;
    // Path under widgets/src -> contents of every widget .ts/.tsx (step 16).
    WIDGET_FILES: Record<string, string>;
    // wrangler.jsonc, .dev.vars.example and package.json (step 16).
    CONFIG_FILES: Record<string, string>;
    // "<set>/<file>.md" -> text of every policy in policies/ (step 8).
    POLICY_FILES: Record<string, string>;
    // The enterprise database's dev branch, as its owner (vitest.config.ts).
    // Empty when not set: the tests that need it are skipped.
    DATABASE_URL_ENT_RETAILER: string;
  }
}
