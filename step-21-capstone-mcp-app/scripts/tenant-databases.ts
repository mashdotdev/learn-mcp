// The Neon database Stockroom Inventory's companies live in, and the
// environments the scripts can aim at. The Worker doesn't read this file. The
// scripts and tests do:
//   - db:migrate:all applies the numbered migrations to every database here,
//   - db:connector sets the database's connector password and the Worker
//     secret (or local variable) that holds its connection string,
//   - vitest.config.ts passes the local connection string to the tests.
//
// One database, the shared one (TENANCY.md): every company's rows sit in the
// same tables under row-level security. The enterprise tier, with a database
// of its own per company, was left out (NOTES.md section 7). The list shape
// stays, so adding one later is one entry here plus its binding.
//
// No connection strings here: this file is committed. The owner string lives
// only in a git-ignored file, under the variable named by ownerUrlVar:
// .dev.vars for the staging branch, .dev.vars.prod for production (see
// .dev.vars.example).

export interface TenantDatabase {
  // The name in the D1 tenants row: HYPERDRIVE, the only one the server
  // accepts (src/tenant.ts).
  binding: string;
  tier: "shared";
  // The owner's connection string's variable, in .dev.vars and .dev.vars.prod.
  ownerUrlVar: string;
  // The staging Hyperdrive config's name in Cloudflare; production's is the
  // same name plus "-production" (hyperdriveNameFor). Left out only for a
  // database reached through a Worker secret <binding>_URL instead.
  hyperdriveName?: string;
}

export const TENANT_DATABASES: TenantDatabase[] = [
  {
    // Neon project stockroom-inventory: branch staging (.dev.vars) and
    // branch production (.dev.vars.prod), each behind its own Hyperdrive
    // config with caching off: learn-mcp-step-21 and
    // learn-mcp-step-21-production.
    binding: "HYPERDRIVE",
    tier: "shared",
    ownerUrlVar: "DATABASE_URL",
    hyperdriveName: "learn-mcp-step-21",
  },
];

// The Hyperdrive config's name for one deployed environment.
export const hyperdriveNameFor = (db: TenantDatabase, environment: "staging" | "production") =>
  db.hyperdriveName && (environment === "production" ? `${db.hyperdriveName}-production` : db.hyperdriveName);

// The secret that replaces a Hyperdrive config.
export const secretVar = (binding: string) => `${binding}_URL`;

// The variable `wrangler dev` (and the tests) read for a database's local
// connection string: the one Wrangler defines for a Hyperdrive binding, or
// the secret itself.
export const localConnectionVar = (db: TenantDatabase) =>
  db.hyperdriveName ? `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${db.binding}` : secretVar(db.binding);

// Two deployed environments, each with its own D1 and Neon branch:
//   staging      the top-level Worker, learn-mcp-step-21 (npm run deploy)
//   production   env.production, learn-mcp-step-21-production
// A script run with --remote works on staging unless given --env production,
// and reads that environment's D1 and owner strings, never a mix of two.
// --local is wrangler dev's local D1, with the staging branch from .dev.vars.
const DEPLOYED_ENVIRONMENTS = {
  staging: { d1: "learn-mcp-step-21-auth", envArgs: [], varsFile: ".dev.vars" },
  production: { d1: "learn-mcp-step-21-auth-production", envArgs: ["--env", "production"], varsFile: ".dev.vars.prod" },
} as const;

export interface ScriptTarget {
  // A label for messages: "local", "staging" or "production".
  name: string;
  // The arguments that pick the D1 database for `wrangler d1 execute`.
  d1Args: string[];
  // Where the owner strings come from: a git-ignored file, or the environment.
  varsFile?: string;
}

export function scriptTarget(where: "--remote" | "--local"): ScriptTarget {
  if (where === "--local") return { name: "local", d1Args: ["learn-mcp-step-21-auth", "--local"] };
  const i = process.argv.indexOf("--env");
  const name = i === -1 ? "staging" : process.argv[i + 1];
  if (name !== "staging" && name !== "production") throw new Error("--env must be staging or production.");
  const env = DEPLOYED_ENVIRONMENTS[name];
  return { name, d1Args: [env.d1, "--remote", ...env.envArgs], varsFile: env.varsFile };
}
