// The test-only binding added in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    // File name -> contents of every src/*.ts file.
    SOURCE_FILES: Record<string, string>;
  }
}
