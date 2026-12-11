// The demo company, and how to copy its sales data into a real company.
// Shared by scripts/seed-my-company.ts (npm run db:seed) and the tests, so both
// copy the data exactly the same way. Only SQL strings and one loop: no I/O of
// its own, so it runs in Node and in the Workers runtime alike.

// The company that migration 0004 loads the sample spreadsheet into.
export const DEMO_ORG = "demo-company";

// Each table is copied by matching natural keys, so the copies get new IDs in
// the target company and their foreign keys point at that company's rows, never
// the demo's. ON CONFLICT DO NOTHING makes a second run add only what's missing.
// $1 is the demo company, $2 the target company.
export const COPY_STEPS: { table: string; sql: string }[] = [
  {
    table: "categories",
    sql: `INSERT INTO categories (org_id, name)
          SELECT $2::text, name FROM categories WHERE org_id = $1::text
          ON CONFLICT (org_id, name) DO NOTHING`,
  },
  {
    table: "customers",
    sql: `INSERT INTO customers (org_id, name, email, city)
          SELECT $2::text, name, email, city FROM customers WHERE org_id = $1::text
          ON CONFLICT (org_id, email) DO NOTHING`,
  },
  {
    table: "products",
    // Step 8: the description and its embedding come too. Same text, same
    // model, so the copied vector is exactly what embedding it again would give.
    sql: `INSERT INTO products (org_id, category_id, name, list_price,
                                description, description_embedding, description_embedding_model)
          SELECT $2::text, mine.category_id, p.name, p.list_price,
                 p.description, p.description_embedding, p.description_embedding_model
          FROM products p
          JOIN categories demo ON demo.org_id = p.org_id AND demo.category_id = p.category_id
          JOIN categories mine ON mine.org_id = $2::text AND mine.name = demo.name
          WHERE p.org_id = $1::text
          ON CONFLICT (org_id, name) DO NOTHING`,
  },
  {
    table: "orders",
    sql: `INSERT INTO orders (org_id, order_no, customer_id, order_date)
          SELECT $2::text, o.order_no, mine.customer_id, o.order_date
          FROM orders o
          JOIN customers demo ON demo.org_id = o.org_id AND demo.customer_id = o.customer_id
          JOIN customers mine ON mine.org_id = $2::text AND mine.email = demo.email
          WHERE o.org_id = $1::text
          ORDER BY o.order_no
          ON CONFLICT (org_id, order_no) DO NOTHING`,
  },
  {
    table: "order_items",
    sql: `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
          SELECT $2::text, my_order.order_id, i.line_no, my_product.product_id, i.quantity, i.unit_price
          FROM order_items i
          JOIN orders   demo_order   ON demo_order.org_id = i.org_id AND demo_order.order_id = i.order_id
          JOIN products demo_product ON demo_product.org_id = i.org_id AND demo_product.product_id = i.product_id
          JOIN orders   my_order     ON my_order.org_id = $2::text AND my_order.order_no = demo_order.order_no
          JOIN products my_product   ON my_product.org_id = $2::text AND my_product.name = demo_product.name
          WHERE i.org_id = $1::text
          ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
  },
];

interface Queryable {
  query: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }>;
}

// Copies the demo data into `orgId`. Run it inside a transaction, so a failure
// part-way leaves the company as it was. Returns how many rows each table got.
export async function copyDemoData(
  db: Queryable,
  orgId: string,
): Promise<{ table: string; added: number }[]> {
  if (orgId === DEMO_ORG) throw new Error("That is the demo company itself.");
  const added: { table: string; added: number }[] = [];
  for (const step of COPY_STEPS) {
    const result = await db.query(step.sql, [DEMO_ORG, orgId]);
    added.push({ table: step.table, added: result.rowCount ?? 0 });
  }
  return added;
}
