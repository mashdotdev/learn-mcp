// Copies the demo company's sales data (loaded by migration 0004) into your
// own company, so the account you sign in with sees it through the tools.
//
//   npm run db:seed -- --email you@example.com --remote
//   npm run db:seed -- --email you@example.com --local
//   npm run db:seed -- --org <organizationId> --remote
//
// Your company lives in the auth database (D1), so you must sign up first:
// - --remote reads the deployed Worker's D1. Pair it with the Neon branch the
//   deployed Worker uses (step-05), by setting DATABASE_URL for this run.
// - --local reads `wrangler dev`'s local D1. Pair it with .dev.vars's
//   DATABASE_URL (step-05-dev), the default.
// With --email it finds the companies you belong to; if you belong to more
// than one, it lists them and asks you to choose with --org.
//
// Safe to run again: rows your company already has (matched by category
// name, customer email, product name and order number) are skipped.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";

export const DEMO_ORG = "demo-company";
const D1_DATABASE = "learn-mcp-step-05-auth";
// Strict, because these values end up in a D1 command (wrangler d1 execute
// takes no query parameters). Anything else is refused before it gets there.
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface Company {
  id: string;
  name: string;
  role?: string;
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

// Runs one SELECT on the auth database through Wrangler. Called as
// `node wrangler.js`, not `npx`, so no shell parses the SQL.
function queryD1(sql: string, where: "--remote" | "--local"): Company[] {
  const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
  const out = execFileSync(
    process.execPath,
    [wrangler, "d1", "execute", D1_DATABASE, where, "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const parsed = JSON.parse(out) as { results: Company[] }[];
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

// Each table is copied by matching natural keys, so the copies get new IDs in
// your company and their foreign keys point at your company's rows, never the
// demo's. ON CONFLICT DO NOTHING makes a second run add only what's missing.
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
    sql: `INSERT INTO products (org_id, category_id, name, list_price)
          SELECT $2::text, mine.category_id, p.name, p.list_price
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

async function main(): Promise<void> {
  const remote = process.argv.includes("--remote");
  const local = process.argv.includes("--local");
  if (remote === local) {
    throw new Error("Say which auth database your account is in: --remote (deployed) or --local (wrangler dev).");
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Add it to .dev.vars (see .dev.vars.example).");

  const company = findCompany(remote ? "--remote" : "--local");
  if (company.id === DEMO_ORG) throw new Error("That is the demo company itself.");
  const { host } = new URL(url);
  console.log(`Copying the demo data into "${company.name}" (${company.id}) on ${host}`);

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    // All or nothing: a failure part-way leaves your company as it was.
    await client.query("BEGIN");
    for (const step of COPY_STEPS) {
      const result = await client.query(step.sql, [DEMO_ORG, company.id]);
      console.log(`  ${step.table.padEnd(12)} ${result.rowCount} added`);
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

// Only when run as a script, so the copy steps can be imported and tested.
if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(`Seed stopped. ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
