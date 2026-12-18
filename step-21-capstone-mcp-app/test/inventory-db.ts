// Test-only: give a test company one of the sample inventories, and remove
// every business row of the test companies afterwards. Both run as the owner
// (test/owner-db.ts), outside the server's code.
import { type SampleKey, seedSampleCompany } from "../db/seed/sample-companies";
import { withOwnerDb } from "./owner-db";

// Every table with company rows, children before parents, so the deletes
// below never trip a foreign key.
export const COMPANY_TABLES = [
  "stock_movements",
  // After stock_movements (a count's movements point at their import),
  // before suppliers (a price list's import points at its supplier).
  "imports",
  "company_playbook",
  "purchase_order_lines",
  "purchase_orders",
  "supplier_products",
  "products",
  "suppliers",
  "stripe_events",
  "checkout_sessions",
  "company_plans",
  "audit_log",
  "company_settings",
] as const;

// The inventory tables alone (migration 0005), and the playbook and import
// records (migration 0006).
export const INVENTORY_TABLES = [
  "suppliers",
  "products",
  "supplier_products",
  "purchase_orders",
  "purchase_order_lines",
  "stock_movements",
  "imports",
  "company_playbook",
] as const;

export async function seedCompany(orgId: string, sample: SampleKey) {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      const result = await seedSampleCompany(db, orgId, sample);
      await db.query("COMMIT");
      return result;
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    }
  });
}

export async function deleteCompanyRows(orgIds: (string | undefined)[]) {
  const orgs = orgIds.filter(Boolean);
  if (orgs.length === 0) return;
  await withOwnerDb(async (db) => {
    for (const t of COMPANY_TABLES) await db.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [orgs]);
  });
}
