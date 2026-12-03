// Every Neon database this server's companies live in: the shared one, and
// one per enterprise company (see TENANCY.md). The Worker doesn't read this
// file. It routes with the Hyperdrive binding named in the company's D1
// tenants row. The scripts and tests read it to know which databases exist:
//   - db:migrate:all applies the same numbered migrations to every one,
//   - db:connector --tenant <binding> sets that database's connector password
//     and its Hyperdrive config,
//   - vitest.config.ts passes each binding's local connection string to the
//     tests.
//
// No connection strings here: this file is committed. Each database's owner
// string lives only in a git-ignored file, under the variable named by
// ownerUrlVar: .dev.vars for the dev branches, .dev.vars.prod for the
// deployed ones (see .dev.vars.example).
//
// To add an enterprise company's database: add an entry here, a matching
// Hyperdrive binding in wrangler.jsonc, its owner strings in both files, then
// run db:migrate:all and db:connector for it.

export interface TenantDatabase {
  // The Hyperdrive binding in wrangler.jsonc. Shared: HYPERDRIVE. Enterprise:
  // HYPERDRIVE_ENT_<NAME>, the only other shape the D1 tenants table accepts.
  binding: string;
  tier: "shared" | "enterprise";
  // The owner's connection string's variable, in .dev.vars and .dev.vars.prod.
  ownerUrlVar: string;
  // The Hyperdrive config's name in Cloudflare.
  hyperdriveName: string;
}

export const TENANT_DATABASES: TenantDatabase[] = [
  {
    binding: "HYPERDRIVE",
    tier: "shared",
    ownerUrlVar: "DATABASE_URL",
    hyperdriveName: "learn-mcp-step-07",
  },
  {
    // Stockroom's large retailer: its own Neon project, learn-mcp-ent-retailer.
    binding: "HYPERDRIVE_ENT_RETAILER",
    tier: "enterprise",
    ownerUrlVar: "DATABASE_URL_ENT_RETAILER",
    hyperdriveName: "learn-mcp-step-07-ent-retailer",
  },
];

// The variable `wrangler dev` (and the tests) read for a Hyperdrive binding's
// local connection string, in place of the real Hyperdrive.
export const localConnectionVar = (binding: string) => `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
