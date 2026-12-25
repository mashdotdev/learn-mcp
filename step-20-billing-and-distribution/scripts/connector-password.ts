// Gives the connector role (stockroom_app, created by migration 0005) a fresh
// password on one Neon branch, and puts its connection string where the Worker
// reads it. Run it once per branch after `npm run db:migrate`, and again
// whenever you want to rotate the password.
//
//   npm run db:connector -- --dev    dev branch: writes the string into .dev.vars
//   npm run db:connector -- --staging  staging branch: sets the staging Worker's secret
//   npm run db:connector -- --prod     production branch: sets the production Worker's secret,
//                                      or creates or updates the Hyperdrive config
//                                      (deploy the Worker first: a secret needs one)
// Step 18 split the Worker into environments, so each deployed mode reads its
// own owner file and sets the secret on its own Worker (wrangler --env).
//
// Add --tenant <binding> for a database other than the shared one, e.g.
//   npm run db:connector -- --dev --tenant HYPERDRIVE_ENT_RETAILER
// The bindings, and where each one's owner string lives, are listed in
// scripts/tenant-databases.ts. Each database gets its own connector password.
//
// It connects as the owner. --dev reads the owner string from .dev.vars (or
// the environment), --staging from .dev.vars.staging, --prod from
// .dev.vars.prod (all git-ignored). A deployed mode refuses if its string
// still points at your dev branch.
//
// The password is never printed, logged or written to a file in git. It
// exists only in the database, in .dev.vars (gitignored) and in Cloudflare's
// Hyperdrive config or Worker secret.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { localConnectionVar, secretVar, TENANT_DATABASES, type TenantDatabase } from "./tenant-databases.ts";

const ROLE = "stockroom_app";

const ROOT = join(import.meta.dirname, "..");
const DEV_VARS = join(ROOT, ".dev.vars");
// Each deployed mode: where its owner strings live, and its Wrangler environment.
const DEPLOYED = {
  staging: { vars: join(ROOT, ".dev.vars.staging"), file: ".dev.vars.staging", env: "staging" },
  prod: { vars: join(ROOT, ".dev.vars.prod"), file: ".dev.vars.prod", env: "production" },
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

// The id of this binding's Hyperdrive config in wrangler.jsonc, if it has
// been added.
function hyperdriveIdFromConfig(binding: string): string | undefined {
  const config = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
  // String.raw keeps the backslashes, so \s reaches the RegExp intact.
  return config.match(new RegExp(String.raw`"binding":\s*"${binding}",\s*"id":\s*"([0-9a-f]{32})"`))?.[1];
}

const readVars = (path: string): Record<string, string | undefined> =>
  existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};

// Which database: --tenant <binding>, or the shared one.
function chooseDatabase(): TenantDatabase {
  const i = process.argv.indexOf("--tenant");
  const binding = i === -1 ? "HYPERDRIVE" : process.argv[i + 1];
  const db = TENANT_DATABASES.find((d) => d.binding === binding);
  if (!db) {
    throw new Error(`Unknown --tenant ${binding}. Choose one of: ${TENANT_DATABASES.map((d) => d.binding).join(", ")}.`);
  }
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
  if (!mode) throw new Error("Pass --dev (writes .dev.vars), --staging or --prod (set that Worker's secret).");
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

  if (deployed) {
    // Guard against pointing a deployed Worker at the dev branch by accident.
    const dev = devVars[target.ownerUrlVar];
    if (dev && new URL(dev).host === owner.host) {
      throw new Error(`${target.ownerUrlVar} in ${deployed.file} is your dev branch. Put the deployed branch's owner string there.`);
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

  if (!deployed) {
    const localVar = localConnectionVar(target);
    setDevVar(localVar, local.toString());
    console.log(`Wrote ${localVar} to .dev.vars (wrangler dev and the tests connect with it).`);
    return;
  }

  // Production without Hyperdrive: the Worker's secret holds the string.
  if (!target.hyperdriveName) {
    const name = secretVar(target.binding);
    try {
      wrangler(["secret", "put", name, "--env", deployed.env], local.toString());
    } catch {
      throw new Error(`Wrangler couldn't set the secret ${name}. Deploy the Worker first, and check you are logged in (npx wrangler whoami).`);
    }
    console.log(`Set the ${deployed.env} Worker's secret ${name}.`);
    // The graded staging Worker reaches the shared database through
    // Hyperdrive config learn-mcp-step-20-staging (wrangler.jsonc), which it
    // uses before the secret, so the config must get the new password too.
    const stagingHyperdrive = hyperdriveIdFromConfig(target.binding);
    if (deployed.env === "staging" && stagingHyperdrive) {
      try {
        wrangler(["hyperdrive", "update", stagingHyperdrive, "--origin-password", password, "--caching-disabled"]);
      } catch {
        throw new Error(`Wrangler couldn't update Hyperdrive config ${stagingHyperdrive}. Check you are logged in (npx wrangler whoami).`);
      }
      console.log(`Updated Hyperdrive config ${stagingHyperdrive} with the new password (caching disabled).`);
    }
    return;
  }

  // Production: Hyperdrive holds the connector's string. Caching stays off,
  // because the cache doesn't know which company a query ran for (lesson 19.9).
  const existing = hyperdriveIdFromConfig(target.binding);
  try {
    if (existing) {
      wrangler(["hyperdrive", "update", existing, "--origin-password", password, "--caching-disabled"]);
      console.log(`Updated Hyperdrive config ${existing} with the new password (caching disabled).`);
    } else {
      const prod = connectorUrl(owner, password, "require", false);
      prod.search = ""; // sslmode goes in its own flag
      const out = wrangler([
        "hyperdrive",
        "create",
        target.hyperdriveName,
        "--connection-string",
        prod.toString(),
        "--sslmode",
        "require",
        "--caching-disabled",
      ]);
      const id = out.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? out.match(/\b([0-9a-f]{32})\b/)?.[1];
      if (!id) throw new Error("Hyperdrive was created, but its id wasn't in Wrangler's output. Run `npx wrangler hyperdrive list`.");
      console.log(
        `Created Hyperdrive config ${target.hyperdriveName} (caching disabled). Put this id in wrangler.jsonc, binding ${target.binding}: ${id}`,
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
