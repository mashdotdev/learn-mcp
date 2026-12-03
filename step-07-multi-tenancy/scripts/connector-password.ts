// Gives the connector role (stockroom_app, created by migration 0005) a fresh
// password on one Neon branch, and puts its connection string where the Worker
// reads it. Run it once per branch after `npm run db:migrate`, and again
// whenever you want to rotate the password.
//
//   npm run db:connector -- --dev    step-07-dev: writes the string into .dev.vars
//   npm run db:connector -- --prod   step-07: creates or updates the Hyperdrive config
//
// It connects as the owner, from DATABASE_URL, the same way db:migrate does:
// .dev.vars (your step-07-dev branch) unless DATABASE_URL is already set in
// the environment. For --prod, set DATABASE_URL to the step-07 owner string
// for that one run; the script refuses if it still points at your dev branch.
//
// The password is never printed, logged or written to a file in git. It
// exists only in the database, in .dev.vars (gitignored) and in Cloudflare's
// Hyperdrive config.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";

const ROLE = "stockroom_app";
const HYPERDRIVE_NAME = "learn-mcp-step-07";
// The variable `wrangler dev` reads for the HYPERDRIVE binding's local
// connection string (it wins over localConnectionString in wrangler.jsonc).
const LOCAL_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

const ROOT = join(import.meta.dirname, "..");
const DEV_VARS = join(ROOT, ".dev.vars");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

function describeTarget(url: URL): string {
  return `${url.host}${url.pathname}`;
}

// The connector's own connection string: the owner's host and database, the
// connector's name and password. Neon's direct endpoint, not the -pooler one:
// Hyperdrive does the pooling in production, and locally we want to talk to
// Postgres the way Hyperdrive would.
function connectorUrl(owner: URL, password: string, sslmode: string): URL {
  const url = new URL(owner.toString());
  url.username = ROLE;
  url.password = password;
  url.hostname = url.hostname.replace(/-pooler\./, ".");
  url.search = "";
  url.searchParams.set("sslmode", sslmode);
  return url;
}

// Replaces (or adds) one KEY=value line in .dev.vars, leaving the rest as is.
function setDevVar(key: string, value: string): void {
  const text = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8") : "";
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  const updated = pattern.test(text)
    ? text.replace(pattern, line)
    : `${text}${text.endsWith("\n") || text === "" ? "" : "\n"}${line}\n`;
  writeFileSync(DEV_VARS, updated);
}

// The id of the HYPERDRIVE binding in wrangler.jsonc, if it has been added.
function hyperdriveIdFromConfig(): string | undefined {
  const config = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
  return config.match(/"binding":\s*"HYPERDRIVE",\s*"id":\s*"([0-9a-f]{32})"/)?.[1];
}

// Runs Wrangler with an argument list, never through a shell, so the password
// can't be misread as shell syntax. Its output is returned, not shown, because
// Wrangler may echo the connection string on an error.
function wrangler(args: string[]): string {
  return execFileSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function main(): Promise<void> {
  const mode = process.argv.includes("--prod") ? "prod" : process.argv.includes("--dev") ? "dev" : undefined;
  if (!mode) throw new Error("Pass --dev (step-07-dev, writes .dev.vars) or --prod (step-07, updates Hyperdrive).");
  const ownerString = process.env.DATABASE_URL;
  if (!ownerString) throw new Error("DATABASE_URL is not set. Add your owner connection string to .dev.vars.");
  const owner = new URL(ownerString);

  if (mode === "prod") {
    // Guard against pointing production at the dev branch by accident.
    const devVars = existsSync(DEV_VARS) ? parseEnv(readFileSync(DEV_VARS, "utf8")) : {};
    if (devVars.DATABASE_URL && new URL(devVars.DATABASE_URL).host === owner.host) {
      throw new Error(
        "DATABASE_URL is your dev branch (the one in .dev.vars). For --prod, set DATABASE_URL to the step-07 owner string for this run.",
      );
    }
  }
  console.log(`Database: ${describeTarget(owner)} (${mode})`);

  // 32 random bytes: far above Neon's 60-bit minimum, and base64url has no
  // characters that need escaping in a URL.
  const password = randomBytes(32).toString("base64url");

  const admin = new pg.Client({ connectionString: ownerString, connectionTimeoutMillis: 15_000 });
  await admin.connect();
  try {
    const { rows } = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
    if (rows.length === 0) throw new Error(`Role ${ROLE} doesn't exist on this branch. Run npm run db:migrate first.`);
    // ALTER ROLE takes no query parameters, so the password is quoted with
    // pg's own literal escaping. LOGIN is granted here, not in the migration,
    // so the role can't sign in until it has a password.
    await admin.query(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD ${admin.escapeLiteral(password)}`);
  } finally {
    await admin.end();
  }

  // Prove the new login works, and that it is the limited role, before
  // handing it to anything.
  const local = connectorUrl(owner, password, "verify-full");
  const check = new pg.Client({ connectionString: local.toString(), connectionTimeoutMillis: 15_000 });
  await check.connect();
  try {
    const { rows } = await check.query<{ who: string; bypass: boolean; superuser: boolean }>(
      "SELECT current_user AS who, rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user",
    );
    const me = rows[0];
    if (!me || me.who !== ROLE || me.bypass || me.superuser) {
      throw new Error(`Signed in, but not as a limited ${ROLE}. Stopping before anything uses it.`);
    }
  } finally {
    await check.end();
  }
  console.log(`Password set for ${ROLE}; signed in as it, with no BYPASSRLS.`);

  if (mode === "dev") {
    setDevVar(LOCAL_VAR, local.toString());
    console.log(`Wrote ${LOCAL_VAR} to .dev.vars (wrangler dev and the tests connect with it).`);
    return;
  }

  // Production: Hyperdrive holds the connector's string. Caching stays off,
  // because the cache doesn't know which company a query ran for (lesson 19.9).
  const existing = hyperdriveIdFromConfig();
  try {
    if (existing) {
      wrangler(["hyperdrive", "update", existing, "--origin-password", password, "--caching-disabled"]);
      console.log(`Updated Hyperdrive config ${existing} with the new password (caching disabled).`);
    } else {
      const prod = connectorUrl(owner, password, "require");
      prod.search = ""; // sslmode goes in its own flag
      const out = wrangler([
        "hyperdrive",
        "create",
        HYPERDRIVE_NAME,
        "--connection-string",
        prod.toString(),
        "--sslmode",
        "require",
        "--caching-disabled",
      ]);
      const id = out.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? out.match(/\b([0-9a-f]{32})\b/)?.[1];
      if (!id) throw new Error("Hyperdrive was created, but its id wasn't in Wrangler's output. Run `npx wrangler hyperdrive list`.");
      console.log(`Created Hyperdrive config ${HYPERDRIVE_NAME} (caching disabled). Put this id in wrangler.jsonc: ${id}`);
    }
  } catch (err) {
    // Wrangler's own message may contain the connection string: show only
    // that it failed, and how to see why without the password in it.
    const status = (err as { status?: number }).status;
    throw new Error(
      `Wrangler failed (exit ${status ?? "?"}). Check you are logged in (npx wrangler whoami) and that the config name isn't taken (npx wrangler hyperdrive list).`,
    );
  }
}

main().catch((err: unknown) => {
  console.error(`Stopped. ${(err as Error).message}`);
  process.exitCode = 1;
});
