// Copies the demo company's sales data (loaded by migration 0004) into your
// own company, so the account you sign in with sees it through the tools.
//
//   npm run db:seed -- --email you@example.com --remote
//   npm run db:seed -- --email you@example.com --local
//   npm run db:seed -- --org <organizationId> --remote
//
// Your company lives in the auth database (D1), so you must sign up first:
// - --remote reads a deployed Worker's D1 and writes to that environment's
//   branches: staging (.dev.vars.staging) by default, production
//   (.dev.vars.prod) with --env production.
// - --local reads `wrangler dev`'s local D1 and writes to the dev branches
//   (step-20-dev), with owner strings from .dev.vars.
// Step 7: the data goes to the database the company's D1 tenants row names
// (the shared one, or an enterprise company's own project), the same one the
// tenant router will read it from.
// With --email it finds the companies you belong to; if you belong to more
// than one, it lists them and asks you to choose with --org.
//
// Safe to run again: rows your company already has (matched by category
// name, customer email, product name and order number) are skipped.
import pg from "pg";
import { copyDemoData, DEMO_ORG } from "../src/demo-data.ts";
import { companyDatabase, findCompany, whereFromArgs } from "./company-lookup.ts";

async function main(): Promise<void> {
  const where = whereFromArgs();
  const company = findCompany(where);
  if (company.id === DEMO_ORG) throw new Error("That is the demo company itself.");
  // The database the company's D1 tenants row names (scripts/company-lookup.ts).
  const { target, url, host } = companyDatabase(company, where);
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
