// Applies the same numbered migrations (db/migrations/) to every tenant
// database listed in scripts/tenant-databases.ts (Stockroom Inventory has
// one, the shared database). Every database must end up with the same
// schema, or a tool that works for one company breaks for another.
//
//   npm run db:migrate:all           the staging branch (owner strings from .dev.vars)
//   npm run db:migrate:all:prod      the production branch (from .dev.vars.prod)
//   add -- --status                  list applied and pending files, change nothing
//
// It runs scripts/migrate.ts once per database, with that database's owner
// string as DATABASE_URL, so the rules there (one transaction per file,
// checksums, a lock) hold for every database. It carries on past a failure,
// so one broken database doesn't hide the others' state, then reports every
// failure and exits non-zero. Fix it and run again: applied files are skipped.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { TENANT_DATABASES } from "./tenant-databases.ts";

const MIGRATE = join(import.meta.dirname, "migrate.ts");
const statusOnly = process.argv.includes("--status");

const failed: string[] = [];
for (const db of TENANT_DATABASES) {
  const url = process.env[db.ownerUrlVar];
  console.log(`\n== ${db.binding} (${db.tier}) ==`);
  if (!url) {
    console.error(`  ${db.ownerUrlVar} is not set. Add this database's owner connection string to the vars file.`);
    failed.push(db.binding);
    continue;
  }
  // DATABASE_URL is what migrate.ts reads; every other variable is passed
  // through unchanged.
  const run = spawnSync(process.execPath, [MIGRATE, ...(statusOnly ? ["--status"] : [])], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "inherit",
  });
  if (run.status !== 0) failed.push(db.binding);
}

if (failed.length > 0) {
  console.error(`\nNot done for: ${failed.join(", ")}.`);
  process.exitCode = 1;
} else {
  console.log(`\nAll ${TENANT_DATABASES.length} tenant databases ${statusOnly ? "checked" : "migrated"}.`);
}
