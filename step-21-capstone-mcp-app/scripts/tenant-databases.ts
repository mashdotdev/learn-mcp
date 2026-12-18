// Every Neon database this server's companies live in: the shared one, and
// one per enterprise company (see TENANCY.md). The Worker doesn't read this
// file. It routes with the database binding named in the company's D1
// tenants row. The scripts and tests read it to know which databases exist:
//   - db:migrate:all applies the same numbered migrations to every one,
//   - db:connector --tenant <binding> sets that database's connector password
//     and its Hyperdrive config or Worker secret,
//   - vitest.config.ts passes each binding's local connection string to the
//     tests.
//
// No connection strings here: this file is committed. Each database's owner
// string lives only in a git-ignored file, under the variable named by
// ownerUrlVar: .dev.vars for the dev branches, .dev.vars.prod for the
// deployed ones (see .dev.vars.example).
//
// To add an enterprise company's database: add an entry here, a matching
// Hyperdrive binding in wrangler.jsonc (unless it uses a secret), its owner strings in both files, then
// run db:migrate:all and db:connector for it.

export interface TenantDatabase {
  // The name in the D1 tenants row, and the Hyperdrive binding in
  // wrangler.jsonc if it has one. Shared: HYPERDRIVE. Enterprise:
  // HYPERDRIVE_ENT_<NAME>, the only other shape the D1 tenants table accepts.
  binding: string;
  tier: "shared" | "enterprise";
  // The owner's connection string's variable, in .dev.vars and .dev.vars.prod.
  ownerUrlVar: string;
  // The Hyperdrive config's name in Cloudflare. Left out when the database is
  // reached through the Worker secret <binding>_URL instead (src/db.ts).
  hyperdriveName?: string;
}

export const TENANT_DATABASES: TenantDatabase[] = [
  {
    binding: "HYPERDRIVE",
    tier: "shared",
    ownerUrlVar: "DATABASE_URL",
    // No Hyperdrive config: the free plan's 10 are used by steps 6 to 11.
  },
  {
    // Stockroom's large retailer: its own Neon project, learn-mcp-ent-retailer-2
    // from step 15 (learn-mcp-ent-retailer, used by steps 7 to 14, is at the
    // free plan's 10 branches). No Hyperdrive config either.
    binding: "HYPERDRIVE_ENT_RETAILER",
    tier: "enterprise",
    ownerUrlVar: "DATABASE_URL_ENT_RETAILER",
  },
];

// The secret that replaces a Hyperdrive config.
export const secretVar = (binding: string) => `${binding}_URL`;

// The variable `wrangler dev` (and the tests) read for a database's local
// connection string: the one Wrangler defines for a Hyperdrive binding, or
// the secret itself.
export const localConnectionVar = (db: TenantDatabase) =>
  db.hyperdriveName ? `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${db.binding}` : secretVar(db.binding);

// Step 18 split the Worker into environments, each with its own D1 and Neon
// branches. A script run with --remote works on one deployed environment:
// staging (what `npm run deploy` publishes) unless --env production is given,
// and reads that environment's D1 and its owner strings, never a mix of two.
// --local is wrangler dev's local D1 with the dev branches' owner strings
// from .dev.vars.
const DEPLOYED_ENVIRONMENTS = {
  staging: { d1: "learn-mcp-step-20-auth-staging", varsFile: ".dev.vars.staging" },
  production: { d1: "learn-mcp-step-20-auth-production", varsFile: ".dev.vars.prod" },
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
  if (where === "--local") return { name: "local", d1Args: ["learn-mcp-step-20-auth", "--local"] };
  const i = process.argv.indexOf("--env");
  const name = i === -1 ? "staging" : process.argv[i + 1];
  if (name !== "staging" && name !== "production") throw new Error("--env must be staging or production.");
  const env = DEPLOYED_ENVIRONMENTS[name];
  return { name, d1Args: [env.d1, "--remote", "--env", name], varsFile: env.varsFile };
}
