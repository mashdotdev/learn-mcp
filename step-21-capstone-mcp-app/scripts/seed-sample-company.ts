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
//
// --reset puts your company's inventory back to the sample exactly, for
// example between eval runs in different clients (NOTES.md section 9). In the
// same transaction it deletes YOUR company's inventory rows (stock movements,
// imports, the playbook, purchase orders, prices, products, suppliers), sets
// PO numbering back to 1, then seeds. Your plan, settings, usage, members and
// audit log are kept. It finds the company by --email or --org, the same way
// as a plain seed, so it can only reset a company you name.
import pg from "pg";
import { SAMPLES, type SampleKey, seedSampleCompany } from "../db/seed/sample-companies.ts";
import { argValue, findCompany, ownerDatabase, whereFromArgs } from "./company-lookup.ts";

// The inventory tables, children first (migrations 0005 and 0006).
const RESET_TABLES = [
  "stock_movements",
  "imports",
  "company_playbook",
  "purchase_order_lines",
  "purchase_orders",
  "supplier_products",
  "products",
  "suppliers",
] as const;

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
    if (process.argv.includes("--reset")) {
      // Children before parents, so no foreign key trips. Only this company.
      for (const table of RESET_TABLES) await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [company.id]);
      await client.query("UPDATE company_settings SET next_po_number = 1 WHERE org_id = $1", [company.id]);
      console.log("  reset: this company's inventory rows deleted, PO numbering back to 1");
    }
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
