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

// The auth database (D1) a script reads, as wrangler d1 execute arguments.
// wrangler.jsonc names one per environment: without --env it is the
// top-level one (wrangler dev's, with --local); with --env staging or
// --env production it is that deployed environment's.
export function d1Target(): string[] {
  const i = process.argv.indexOf("--env");
  if (i === -1) return ["learn-mcp-step-18-auth"];
  const env = process.argv[i + 1];
  if (env !== "staging" && env !== "production") throw new Error("--env must be staging or production.");
  return [`learn-mcp-step-18-auth-${env}`, "--env", env];
}
