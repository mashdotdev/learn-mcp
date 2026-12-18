// The test-only bindings added in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    // File name -> contents of every src/*.ts file.
    SOURCE_FILES: Record<string, string>;
    // Path under widgets/src -> contents of every widget .ts/.tsx.
    WIDGET_FILES: Record<string, string>;
    // wrangler.jsonc, .dev.vars.example and package.json.
    CONFIG_FILES: Record<string, string>;
  }
}
