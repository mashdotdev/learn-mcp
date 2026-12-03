// Copies the demo company's sales data (loaded by migration 0004) into your
// own company, so the account you sign in with sees it through the tools.
//
//   npm run db:seed -- --email you@example.com --remote
//   npm run db:seed -- --email you@example.com --local
//   npm run db:seed -- --org <organizationId> --remote
//
// Your company lives in the auth database (D1), so you must sign up first:
// - --remote reads the deployed Worker's D1 and writes to the deployed
//   branches (step-07), with owner strings from .dev.vars.prod.
// - --local reads `wrangler dev`'s local D1 and writes to the dev branches
//   (step-07-dev), with owner strings from .dev.vars.
// Step 7: the data goes to the database the company's D1 tenants row names
// (the shared one, or an enterprise company's own project), the same one the
// tenant router will read it from.
// With --email it finds the companies you belong to; if you belong to more
// than one, it lists them and asks you to choose with --org.
//
// Safe to run again: rows your company already has (matched by category
// name, customer email, product name and order number) are skipped.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { copyDemoData, DEMO_ORG } from "../src/demo-data.ts";
import { TENANT_DATABASES } from "./tenant-databases.ts";

const D1_DATABASE = "learn-mcp-step-07-auth";
// Strict, because these values end up in a D1 command (wrangler d1 execute
// takes no query parameters). Anything else is refused before it gets there.
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface Company {
  id: string;
  name: string;
  role?: string;
  db_binding?: string;
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

// Runs one SELECT on the auth database through Wrangler. Called as
// `node wrangler.js`, not `npx`, so no shell parses the SQL.
function queryD1<T = Company>(sql: string, where: "--remote" | "--local"): T[] {
  const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
  const out = execFileSync(
    process.execPath,
    [wrangler, "d1", "execute", D1_DATABASE, where, "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const parsed = JSON.parse(out) as { results: T[] }[];
  return parsed[0]?.results ?? [];
}

function findCompany(where: "--remote" | "--local"): Company {
  const org = argValue("--org");
  const email = argValue("--email")?.toLowerCase();
  if (org) {
    if (!ORG_ID.test(org)) throw new Error(`"${org}" doesn't look like an organization ID.`);
    const found = queryD1(`SELECT id, name FROM organization WHERE id = '${org}'`, where);
    if (!found[0]) throw new Error(`No company with ID ${org} in the ${where.slice(2)} auth database.`);
    return found[0];
  }
  if (!email || !EMAIL.test(email)) {
    throw new Error("Pass --email <the email you signed up with>, or --org <organization ID>.");
  }
  const companies = queryD1(
    `SELECT o.id, o.name, m.role FROM member m
       JOIN organization o ON o.id = m.organizationId
       JOIN "user" u ON u.id = m.userId
     WHERE lower(u.email) = '${email}'`,
    where,
  );
  if (companies.length === 0) {
    throw new Error(
      `${email} belongs to no company in the ${where.slice(2)} auth database. Sign up and create a company first, or check --remote / --local.`,
    );
  }
  if (companies.length > 1) {
    const list = companies.map((c) => `  --org ${c.id}   ${c.name} (${c.role})`).join("\n");
    throw new Error(`${email} belongs to several companies. Run again with one of:\n${list}`);
  }
  return companies[0]!;
}

async function main(): Promise<void> {
  const remote = process.argv.includes("--remote");
  const local = process.argv.includes("--local");
  if (remote === local) {
    throw new Error("Say which auth database your account is in: --remote (deployed) or --local (wrangler dev).");
  }
  const where = remote ? "--remote" : "--local";
  const company = findCompany(where);
  if (company.id === DEMO_ORG) throw new Error("That is the demo company itself.");

  // Which database holds this company's data: its tenants row (company.id
  // passed ORG_ID's strict check, or came from D1 itself).
  const [row] = queryD1<{ db_binding: string }>(`SELECT db_binding FROM tenants WHERE org_id = '${company.id}'`, where);
  const target = TENANT_DATABASES.find((d) => d.binding === row?.db_binding);
  if (!target) throw new Error(`"${company.name}" has no usable tenants row in the ${where.slice(2)} auth database.`);
  const vars = remote
    ? existsSync(".dev.vars.prod") ? parseEnv(readFileSync(".dev.vars.prod", "utf8")) : {}
    : process.env;
  const url = vars[target.ownerUrlVar];
  if (!url) throw new Error(`${target.ownerUrlVar} is not set in ${remote ? ".dev.vars.prod" : ".dev.vars"}.`);
  const { host } = new URL(url);
  console.log(`Copying the demo data into "${company.name}" (${company.id}, ${target.tier}: ${target.binding}) on ${host}`);

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    // All or nothing: a failure part-way leaves your company as it was.
    await client.query("BEGIN");
    for (const { table, added } of await copyDemoData(client, company.id)) {
      console.log(`  ${table.padEnd(12)} ${added} added`);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
  console.log("Done. Your signed-in account now sees this data through the tools.");
}

main().catch((err: unknown) => {
  console.error(`Seed stopped. ${(err as Error).message}`);
  process.exitCode = 1;
});
