// open_order_form: what the OrderForm widget offers to choose from, the
// company's customers and products. Read-only, and like every query here it
// names the company ($1) and runs inside forTenant, so row-level security
// applies too.
//
// One row more than the limit is read, to know whether anything was left out
// without a separate count query.
import type { Db } from "./db";
import type { OrderFormOutput } from "./tool-shapes";

export async function orderFormChoices(db: Db, orgId: string, limit: number): Promise<OrderFormOutput> {
  const customers = await db.query<OrderFormOutput["customers"][number]>(
    "SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name, email LIMIT $2",
    [orgId, limit + 1],
  );
  const products = await db.query<OrderFormOutput["products"][number]>(
    // numeric comes back from pg as a string; float8 makes it a number.
    "SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT $2",
    [orgId, limit + 1],
  );
  return {
    customers: customers.rows.slice(0, limit),
    products: products.rows.slice(0, limit),
    truncated: { customers: customers.rows.length > limit, products: products.rows.length > limit },
  };
}
