// Proves the Worker itself, running in workerd like production, can reach
// Neon through src/db.ts. Uses your step-05-dev branch; skipped when no
// DATABASE_URL is available (see vitest.config.ts).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db";

describe.skipIf(!env.DATABASE_URL)("Neon connection", () => {
  it("runs a query from the Worker runtime", async () => {
    const row = await withDb(async (db) => {
      const result = await db.query<{ answer: number; version: string }>(
        "SELECT 1 + 1 AS answer, current_setting('server_version') AS version",
      );
      return result.rows[0];
    });
    expect(row?.answer).toBe(2);
    expect(row?.version).toMatch(/^\d+/);
  });

  it("closes the connection even when the query fails", async () => {
    await expect(
      withDb((db) => db.query("SELECT * FROM a_table_that_does_not_exist")),
    ).rejects.toThrow(/does not exist/);
    // A fresh call still works: nothing was left half-open.
    await expect(withDb((db) => db.query("SELECT 1"))).resolves.toBeDefined();
  });
});
