// Moves a company between tiers by changing its D1 tenants row (TENANCY.md):
//
//   npm run tenant:set-tier -- --org <organizationId> --binding HYPERDRIVE_ENT_RETAILER --remote
//   npm run tenant:set-tier -- --org <organizationId> --binding HYPERDRIVE --remote      (back to shared)
//   (--remote is staging; add --env production for production. --local is
//   wrangler dev's D1 and the dev branches)
//
// The binding decides the tier (HYPERDRIVE = shared, HYPERDRIVE_ENT_* =
// enterprise), from scripts/tenant-databases.ts. The tenant router reads the
// row on the company's next request, so the change takes effect immediately.
//
// It only moves an EMPTY company: it refuses if the company still has rows in
// the database it is leaving, because the router would stop reading them and
// they would look lost. Moving a company that has data means exporting and
// loading its rows first (the procedure in TENANCY.md); this script is the
// last step of that, not a shortcut around it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { scriptTarget, TENANT_DATABASES } from "./tenant-databases.ts";

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BUSINESS_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
  "company_settings",
  "policy_documents",
  "policy_passages",
];
const WRANGLER = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};

function d1<T>(sql: string, where: string): T[] {
  const out = execFileSync(process.execPath, [WRANGLER, "d1", "execute", ...scriptTarget(where as "--remote" | "--local").d1Args, "--json", "--command", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return (JSON.parse(out) as { results: T[] }[])[0]?.results ?? [];
}

async function main(): Promise<void> {
  const remote = process.argv.includes("--remote");
  if (remote === process.argv.includes("--local")) throw new Error("Pass --remote (deployed) or --local (wrangler dev).");
  const where = remote ? "--remote" : "--local";
  const org = arg("--org");
  if (!org || !ORG_ID.test(org)) throw new Error("Pass --org <organizationId> (npm run db:seed lists your companies' IDs).");
  const target = TENANT_DATABASES.find((d) => d.binding === arg("--binding"));
  if (!target) throw new Error(`Pass --binding, one of: ${TENANT_DATABASES.map((d) => d.binding).join(", ")}.`);

  const [current] = d1<{ name: string; tier: string; db_binding: string }>(
    `SELECT o.name, t.tier, t.db_binding FROM tenants t JOIN organization o ON o.id = t.org_id WHERE t.org_id = '${org}'`,
    where,
  );
  if (!current) throw new Error(`No company ${org} with a tenants row in the ${where.slice(2)} auth database.`);
  if (current.db_binding === target.binding) {
    console.log(`"${current.name}" is already ${target.tier} (${target.binding}). Nothing to do.`);
    return;
  }

  // Refuse to strand data in the database the company is leaving.
  const leaving = TENANT_DATABASES.find((d) => d.binding === current.db_binding);
  const { varsFile } = scriptTarget(where);
  const vars = varsFile ? (existsSync(varsFile) ? parseEnv(readFileSync(varsFile, "utf8")) : {}) : process.env;
  const url = leaving && vars[leaving.ownerUrlVar];
  if (!url) throw new Error(`Can't check the database it is leaving: ${leaving?.ownerUrlVar ?? current.db_binding} is not set.`);
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  let rows = 0;
  try {
    for (const table of BUSINESS_TABLES) {
      rows += (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [org])).rows[0]!.n;
    }
  } finally {
    await client.end();
  }
  if (rows > 0) {
    throw new Error(
      `"${current.name}" still has ${rows} row(s) in ${current.db_binding}. Move its data first (TENANCY.md), then run this again.`,
    );
  }

  d1(`UPDATE tenants SET tier = '${target.tier}', db_binding = '${target.binding}' WHERE org_id = '${org}'`, where);
  console.log(`"${current.name}" is now ${target.tier}: its next request goes to ${target.binding}.`);
}

main().catch((err: unknown) => {
  console.error(`Stopped. ${(err as Error).message}`);
  process.exitCode = 1;
});
