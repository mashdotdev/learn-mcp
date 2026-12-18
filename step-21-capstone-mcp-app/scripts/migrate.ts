// Applies the numbered SQL files in db/migrations/ to Neon, in order, and
// records each one in the schema_migrations table so it never runs twice.
//
//   npm run db:migrate     apply every file that hasn't run yet
//   npm run db:status      list each file as applied or pending, change nothing
//
// The database comes from DATABASE_URL, read from .dev.vars (the staging
// branch of stockroom-inventory). A DATABASE_URL already set in the environment wins over .dev.vars,
// which is how you aim it at another branch (db:migrate:all:prod does this for production).
//
// Runs in Node, not the Worker: Node 24 strips the TypeScript types itself,
// so there is no build step and no extra dependency.
//
// Rules for migration files:
// - Name them NNNN_short_name.sql (e.g. 0001_connector_role.sql). They run in
//   that numeric order.
// - Never edit a file that has already run. Write a new one instead. The
//   runner stores each file's checksum and stops if an applied file changed,
//   because the databases that ran the old version would silently differ
//   from the ones that run the new one.
// - Don't put BEGIN or COMMIT in a file. The runner wraps each file in its own
//   transaction, so a file either applies completely or not at all.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
// Any fixed number works, as long as every run of this script uses the same
// one: it names the lock that stops two runs from applying the same file.
const LOCK_KEY = 5_000_005;

interface Migration {
  file: string;
  sql: string;
  checksum: string;
}

function readMigrations(): Migration[] {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));
  const bad = files.filter((f) => !FILE_NAME.test(f));
  if (bad.length > 0) {
    throw new Error(
      `Rename these to NNNN_short_name.sql (lowercase, underscores): ${bad.join(", ")}`,
    );
  }
  const numbers = files.map((f) => f.slice(0, 4));
  const duplicate = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (duplicate) {
    throw new Error(`Two migration files start with ${duplicate}. Give each its own number.`);
  }
  return files.sort().map((file) => {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    // Hash with Unix line endings, so a Windows checkout (CRLF) of an
    // unchanged file doesn't look edited.
    const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
    return { file, sql, checksum };
  });
}

// Where we're connected, without the password, so you can see which branch
// you're about to change.
function describeTarget(url: string): string {
  const { host, pathname } = new URL(url);
  return `${host}${pathname}`;
}

async function main(): Promise<void> {
  const statusOnly = process.argv.includes("--status");
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Add your Neon connection string to .dev.vars (see .dev.vars.example).",
    );
  }
  const migrations = readMigrations();
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  console.log(`Database: ${describeTarget(url)}`);
  try {
    // The runner's own bookkeeping table: one row per applied file.
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename   text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ filename: string; checksum: string }>(
      "SELECT filename, checksum FROM public.schema_migrations",
    );
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]));

    // Refuse to go on if history no longer matches the files.
    for (const m of migrations) {
      const recorded = applied.get(m.file);
      if (recorded && recorded !== m.checksum) {
        throw new Error(
          `${m.file} changed after it was applied. Undo your edit and put the change in a new migration file.`,
        );
      }
    }
    const known = new Set(migrations.map((m) => m.file));
    for (const file of applied.keys()) {
      if (!known.has(file)) console.warn(`Warning: ${file} was applied but its file is missing.`);
    }

    const pending = migrations.filter((m) => !applied.has(m.file));
    if (statusOnly) {
      for (const m of migrations) {
        console.log(`  ${applied.has(m.file) ? "applied" : "pending"}  ${m.file}`);
      }
      console.log(`${migrations.length - pending.length} applied, ${pending.length} pending.`);
      return;
    }
    if (pending.length === 0) {
      console.log("Up to date: no pending migrations.");
      return;
    }

    for (const m of pending) {
      // One transaction per file: if any statement fails, Postgres undoes the
      // whole file and the bookkeeping row, so you can fix it and run again.
      await client.query("BEGIN");
      try {
        // Held until COMMIT or ROLLBACK. A second run started at the same
        // time waits here, then sees the file is done and skips it. A
        // transaction-level lock also works through Neon's connection pooler.
        await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
        const done = await client.query(
          "SELECT 1 FROM public.schema_migrations WHERE filename = $1",
          [m.file],
        );
        if (done.rowCount === 0) {
          await client.query(m.sql);
          await client.query(
            "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
            [m.file, m.checksum],
          );
          console.log(`  applied  ${m.file}`);
        } else {
          console.log(`  skipped  ${m.file} (another run applied it)`);
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`${m.file} failed and was rolled back: ${(err as Error).message}`);
      }
    }
    console.log(`Done: ${pending.length} migration(s) applied.`);
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  console.error(`Migration stopped. ${(err as Error).message}`);
  process.exitCode = 1;
});
