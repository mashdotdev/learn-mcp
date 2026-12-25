// Gives the connector role (stockroom_app, created by migration 0001) a fresh
// password on one Neon branch, and puts its connection string where the Worker
// reads it. Run it once per branch after `npm run db:migrate`, and again
// whenever you want to rotate the password.
//
//   npm run db:connector -- --dev       staging branch: writes the string into
//                                       .dev.vars (wrangler dev and the tests)
//   npm run db:connector -- --staging   staging branch: the same, and also
//                                       creates or updates the staging
//                                       Hyperdrive config, learn-mcp-step-21
//   npm run db:connector -- --prod      production branch: creates or updates
//                                       its Hyperdrive config,
//                                       learn-mcp-step-21-production
// A new config's id goes into wrangler.jsonc (the script prints it), then
// deploy. Updating a config changes the password the deployed Worker uses at
// once, so a rotation needs no redeploy.
//
// Local dev, the tests and the staging Worker share the staging branch and so
// one connector password. --staging writes both places at once, so rotating
// it for one never locks out the other.
//
// The Worker holds no connection string: the old HYPERDRIVE_URL secret is gone.
//
// It connects as the owner. --dev and --staging read the owner string from
// .dev.vars (or the environment), --prod from .dev.vars.prod (both
// git-ignored). --prod refuses if its string still points at the staging
// branch.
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
import { hyperdriveNameFor, localConnectionVar, secretVar, TENANT_DATABASES, type TenantDatabase } from "./tenant-databases.ts";

const ROLE = "stockroom_app";

const ROOT = join(import.meta.dirname, "..");
const DEV_VARS = join(ROOT, ".dev.vars");
// Each deployed mode: where its owner strings live, and the Wrangler
// arguments that pick its Worker (none for the top-level staging Worker).
const DEPLOYED = {
  staging: { vars: DEV_VARS, file: ".dev.vars", name: "staging", envArgs: [] as string[] },
  prod: { vars: join(ROOT, ".dev.vars.prod"), file: ".dev.vars.prod", name: "production", envArgs: ["--env", "production"] },
} as const;
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

function describeTarget(url: URL): string {
  return `${url.host}${url.pathname}`;
}

// The connector's own connection string: the owner's host and database, the
// connector's name and password. Neon's direct endpoint, not the -pooler one:
// Hyperdrive does the pooling in production, and locally we want to talk to
// Postgres the way Hyperdrive would. A database with no Hyperdrive keeps the
// -pooler endpoint, because then Neon does the pooling.
function connectorUrl(owner: URL, password: string, sslmode: string, pooled: boolean): URL {
  const url = new URL(owner.toString());
  url.username = ROLE;
  url.password = password;
  const direct = url.hostname.replace(/-pooler\./, ".");
  url.hostname = pooled ? direct.replace(/^([^.]+)\./, "$1-pooler.") : direct;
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

// The id of this binding's Hyperdrive config for one environment in
// wrangler.jsonc, if it has been added. Staging's binding is at the top level,
// before "env"; production's is inside "env". Matching only that part of the
// file keeps a staging id from ever being taken for production's.
function hyperdriveIdFromConfig(binding: string, environment: "staging" | "production"): string | undefined {
  const config = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
  const envStart = config.indexOf('"env":');
  if (envStart === -1) throw new Error('wrangler.jsonc has no "env" section.');
  const part = environment === "production" ? config.slice(envStart) : config.slice(0, envStart);
  // String.raw keeps the backslashes, so \s reaches the RegExp intact.
  return part.match(new RegExp(String.raw`"binding":\s*"${binding}",\s*"id":\s*"([0-9a-f]{32})"`))?.[1];
}

const readVars = (path: string): Record<string, string | undefined> =>
  existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};

// The one database (scripts/tenant-databases.ts).
function chooseDatabase(): TenantDatabase {
  const db = TENANT_DATABASES.find((d) => d.binding === "HYPERDRIVE");
  if (!db) throw new Error("scripts/tenant-databases.ts lists no HYPERDRIVE database.");
  return db;
}

// Runs Wrangler with an argument list, never through a shell, so the password
// can't be misread as shell syntax. Its output is returned, not shown, because
// Wrangler may echo the connection string on an error.
// `input` goes to its stdin, which keeps a secret out of the process list.
function wrangler(args: string[], input?: string): string {
  return execFileSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

async function main(): Promise<void> {
  const mode = process.argv.includes("--prod")
    ? "prod"
    : process.argv.includes("--staging")
      ? "staging"
      : process.argv.includes("--dev")
        ? "dev"
        : undefined;
  if (!mode) {
    throw new Error("Pass --dev (writes .dev.vars), --staging (.dev.vars and the staging Worker's secret) or --prod (the production Worker's secret).");
  }
  const deployed = mode === "dev" ? undefined : DEPLOYED[mode];
  const target = chooseDatabase();
  const devVars = readVars(DEV_VARS);
  const ownerString = deployed
    ? readVars(deployed.vars)[target.ownerUrlVar]
    : process.env[target.ownerUrlVar] ?? devVars[target.ownerUrlVar];
  if (!ownerString) {
    throw new Error(`${target.ownerUrlVar} is not set. Add its owner connection string to ${deployed?.file ?? ".dev.vars"}.`);
  }
  const owner = new URL(ownerString);

  if (mode === "prod") {
    // Guard against pointing production at the staging branch by accident.
    const staging = devVars[target.ownerUrlVar];
    if (staging && new URL(staging).host === owner.host) {
      throw new Error(`${target.ownerUrlVar} in ${DEPLOYED.prod.file} is your staging branch. Put the production branch's owner string there.`);
    }
  }
  console.log(`Database: ${describeTarget(owner)} (${target.binding}, ${mode})`);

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
  const local = connectorUrl(owner, password, "verify-full", !target.hyperdriveName);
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

  // The staging branch's password is shared with wrangler dev and the tests,
  // so both --dev and --staging write it into .dev.vars.
  if (mode !== "prod") {
    const localVar = localConnectionVar(target);
    setDevVar(localVar, local.toString());
    console.log(`Wrote ${localVar} to .dev.vars (wrangler dev and the tests connect with it).`);
  }
  if (!deployed) return;

  // A deployed Worker without Hyperdrive: its secret holds the string.
  if (!target.hyperdriveName) {
    const name = secretVar(target.binding);
    try {
      wrangler(["secret", "put", name, ...deployed.envArgs], local.toString());
    } catch {
      throw new Error(`Wrangler couldn't set the secret ${name}. Deploy the Worker first, and check you are logged in (npx wrangler whoami).`);
    }
    console.log(`Set the ${deployed.name} Worker's secret ${name}.`);
    return;
  }

  // Hyperdrive holds the connector's string, one config per environment.
  // Caching stays off, because the cache doesn't know which company a query
  // ran for (lesson 19.9).
  const configName = hyperdriveNameFor(target, deployed.name)!;
  const existing = hyperdriveIdFromConfig(target.binding, deployed.name);
  try {
    if (existing) {
      wrangler(["hyperdrive", "update", existing, "--origin-password", password, "--caching-disabled"]);
      console.log(`Updated Hyperdrive config ${configName} (${existing}) with the new password (caching disabled).`);
    } else {
      const prod = connectorUrl(owner, password, "require", false);
      prod.search = ""; // sslmode goes in its own flag
      const out = wrangler([
        "hyperdrive",
        "create",
        configName,
        "--connection-string",
        prod.toString(),
        "--sslmode",
        "require",
        "--caching-disabled",
      ]);
      const id = out.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? out.match(/\b([0-9a-f]{32})\b/)?.[1];
      if (!id) throw new Error("Hyperdrive was created, but its id wasn't in Wrangler's output. Run `npx wrangler hyperdrive list`.");
      console.log(
        `Created Hyperdrive config ${configName} (caching disabled). Put this id in wrangler.jsonc, ${deployed.name}'s binding ${target.binding}: ${id}`,
      );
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
