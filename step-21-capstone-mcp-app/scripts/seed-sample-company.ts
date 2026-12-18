// Fills your own company with one of the two sample companies' inventory
// (db/seed/sample-companies.ts), so you can try every tool on real-looking
// data: suppliers, products with stock (some low), prices, sales and
// purchase orders (received, overdue, awaiting approval, on time).
//
//   npm run db:seed -- --email you@example.com --sample harbor --local
//   npm run db:seed -- --email you@example.com --sample green --remote
//   npm run db:seed -- --org <organizationId> --sample harbor --remote --env production
//
// Sign up and connect once first, so your company exists in the auth database.
// Safe to run again: a company that already has products is left alone.
import pg from "pg";
import { SAMPLES, type SampleKey, seedSampleCompany } from "../db/seed/sample-companies.ts";
import { argValue, findCompany, ownerDatabase, whereFromArgs } from "./company-lookup.ts";

async function main(): Promise<void> {
  const key = argValue("--sample");
  if (key !== "harbor" && key !== "green") throw new Error("Pass --sample harbor (Harbor Hardware) or --sample green (Green Basket Grocers).");
  const sample: SampleKey = key;
  const where = whereFromArgs();
  const company = findCompany(where);
  const { url, host } = ownerDatabase(where);
  console.log(`Seeding "${company.name}" (${company.id}) with ${SAMPLES[sample].name}'s inventory on ${host}`);

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    // All or nothing: a failure part-way leaves your company as it was.
    await client.query("BEGIN");
    const result = await seedSampleCompany(client, company.id, sample);
    await client.query("COMMIT");
    if (result.skipped) {
      console.log("Skipped: this company already has products, so nothing was added.");
    } else {
      console.log(`  ${result.suppliers} suppliers, ${result.products} products, ${result.movements} stock movements, ${result.orders} purchase orders`);
      console.log("Done. Try list_stock with low_only, or list_purchase_orders with overdue_only.");
    }
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  console.error(`Seed stopped. ${(err as Error).message}`);
  process.exitCode = 1;
});
