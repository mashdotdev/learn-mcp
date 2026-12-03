// What compare_designs reports: one question answered twice, once from the
// flat spreadsheet (staging.flat_sales) and once from the normalized tables,
// with the differences and the anomalies that explain them.
//
// The two sides have different owners, and the tool says so in every answer:
// - staging.flat_sales is the demo spreadsheet loaded by migration 0001. It is
//   fixed sample data with no org_id, the same for every company, and no real
//   company's data ever goes into it.
// - The normalized side is the caller's own company (org_id from the token),
//   which matches the spreadsheet once the demo data is seeded into it.
import type { Db } from "./db";

export const COMPARISONS = ["customer_details", "product_catalog", "revenue_by_category", "total_revenue"] as const;
export type Comparison = (typeof COMPARISONS)[number];

export type CompareCell = string | number | null | string[];
export type CompareRow = Record<string, CompareCell>;

export interface ComparisonResult {
  comparison: Comparison;
  title: string;
  flat: CompareRow[];
  normalized: CompareRow[];
  differences: string[];
  anomalies: string[];
}

const TITLES: Record<Comparison, string> = {
  customer_details: "Each customer's email and city",
  product_catalog: "Which products exist, and their categories",
  revenue_by_category: "Revenue by product category",
  total_revenue: "Total revenue",
};

export const comparisonHelp = [
  "- customer_details: each customer's email and city (shows the update anomaly)",
  "- product_catalog: the list of products and their categories (shows list cells, inconsistent categories and the delete anomaly)",
  "- revenue_by_category: revenue per category (shows totals the spreadsheet can't compute correctly)",
  "- total_revenue: total revenue (shows rows the spreadsheet can't add up)",
].join("\n");

const money = (n: number) => n.toFixed(2);

async function customerDetails(db: Db, orgId: string): Promise<ComparisonResult> {
  const flat = await db.query<{ customer: string; rows: number; emails: string[]; cities: string[] }>(
    `SELECT customer_name AS customer, count(*)::int AS rows,
            array_agg(DISTINCT customer_email ORDER BY customer_email) AS emails,
            array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
     FROM staging.flat_sales GROUP BY customer_name ORDER BY customer_name`,
  );
  const normalized = await db.query<{ customer: string; email: string; city: string }>(
    "SELECT name AS customer, email, city FROM customers WHERE org_id = $1 ORDER BY name",
    [orgId],
  );
  const conflicting = flat.rows.filter((r) => r.emails.length > 1 || r.cities.length > 1);
  const differences = conflicting.map((r) => {
    const mine = normalized.rows.find((n) => n.customer === r.customer);
    const now = mine ? `one email (${mine.email}) and one city (${mine.city})` : "not in your company's customers";
    return `${r.customer}: the spreadsheet has ${r.emails.length} email(s) (${r.emails.join(", ")}) and ${r.cities.length} city/cities (${r.cities.join(", ")}) across ${r.rows} rows; the normalized tables have ${now}.`;
  });
  const copies = flat.rows.reduce((sum, r) => sum + r.rows, 0);
  return {
    comparison: "customer_details",
    title: TITLES.customer_details,
    flat: conflicting,
    normalized: normalized.rows.filter((n) => conflicting.some((c) => c.customer === n.customer)),
    differences,
    anomalies: [
      `Update anomaly: the spreadsheet stores ${flat.rows.length} customers' email and city ${copies} times, once per order line. Changing one means finding every copy; the ${conflicting.length} customer(s) above are where a copy was missed or mistyped.`,
      "In the normalized design each customer is one row in customers, so their email and city are stored exactly once.",
    ],
  };
}

async function productCatalog(db: Db, orgId: string): Promise<ComparisonResult> {
  const flat = await db.query<{ product: string; categories: string[]; rows: number }>(
    `SELECT product_name AS product,
            array_agg(DISTINCT product_category ORDER BY product_category) AS categories,
            count(*)::int AS rows
     FROM staging.flat_sales GROUP BY product_name ORDER BY product_name`,
  );
  const normalized = await db.query<{ product: string; category: string; list_price: number }>(
    `SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
     FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 ORDER BY p.name`,
    [orgId],
  );
  const listCells = flat.rows.filter((r) => r.product.includes(";"));
  const twoCategories = flat.rows.filter((r) => r.categories.length > 1);
  const singleRow = flat.rows.filter((r) => r.rows === 1 && !r.product.includes(";"));
  return {
    comparison: "product_catalog",
    title: TITLES.product_catalog,
    // Only the rows that show a problem, to keep the answer small.
    flat: [...listCells, ...twoCategories, ...singleRow],
    normalized: normalized.rows,
    differences: [
      `The spreadsheet appears to have ${flat.rows.length} products, but ${listCells.length} of those are two products typed into one cell; the normalized tables have ${normalized.rows.length} products, one per row.`,
      ...twoCategories.map(
        (r) => `${r.product} is filed under ${r.categories.length} categories (${r.categories.join(", ")}) in the spreadsheet, and under exactly one in the normalized tables.`,
      ),
    ],
    anomalies: [
      `1NF violation: ${listCells.length} cells hold a list ("A; B"), so those products can't be counted, filtered or joined.`,
      ...singleRow.map(
        (r) => `Delete anomaly: ${r.product} appears on only 1 spreadsheet row, so cancelling that one order would erase the product, its category and its price. In the normalized design it has its own products row.`,
      ),
      "Insert anomaly: a product nobody has ordered yet can't be added to the spreadsheet, because every row is an order line. The products table takes it directly.",
    ],
  };
}

// Revenue the spreadsheet can compute: only rows whose price and quantity are
// single numbers. Rows with several products in one cell can't be summed.
async function flatRevenue(db: Db): Promise<{ byCategory: { category: string; revenue: number }[]; skipped: number }> {
  const byCategory = await db.query<{ category: string; revenue: number }>(
    `SELECT product_category AS category,
            round(sum(unit_price::numeric * quantity::integer), 2)::float8 AS revenue
     FROM staging.flat_sales WHERE unit_price NOT LIKE '%;%'
     GROUP BY product_category ORDER BY revenue DESC`,
  );
  const skipped = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM staging.flat_sales WHERE unit_price LIKE '%;%'",
  );
  return { byCategory: byCategory.rows, skipped: skipped.rows[0]?.n ?? 0 };
}

async function normalizedRevenue(db: Db, orgId: string): Promise<{ category: string; revenue: number }[]> {
  const { rows } = await db.query<{ category: string; revenue: number }>(
    `SELECT c.name AS category, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
     FROM order_items i
     JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
     JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE i.org_id = $1
     GROUP BY c.name ORDER BY revenue DESC`,
    [orgId],
  );
  return rows;
}

async function revenueByCategory(db: Db, orgId: string): Promise<ComparisonResult> {
  const flat = await flatRevenue(db);
  const normalized = await normalizedRevenue(db, orgId);
  const names = [...new Set([...flat.byCategory, ...normalized].map((r) => r.category))];
  const differences = names.flatMap((name) => {
    const a = flat.byCategory.find((r) => r.category === name)?.revenue ?? 0;
    const b = normalized.find((r) => r.category === name)?.revenue ?? 0;
    return Math.abs(a - b) < 0.005
      ? []
      : [`${name}: ${money(a)} from the spreadsheet vs ${money(b)} from the normalized tables (${money(b - a)} difference).`];
  });
  const strays = flat.byCategory.filter((r) => !normalized.some((n) => n.category === r.category));
  return {
    comparison: "revenue_by_category",
    title: TITLES.revenue_by_category,
    flat: flat.byCategory,
    normalized,
    differences,
    anomalies: [
      `${flat.skipped} spreadsheet rows hold several products in one cell, so their prices and quantities are text lists that can't be multiplied; the spreadsheet's totals leave them out.`,
      ...strays.map(
        (r) => `'${r.category}' appears as a category only in the spreadsheet: a typo on some rows, so its revenue is split off from the right category.`,
      ),
    ],
  };
}

async function totalRevenue(db: Db, orgId: string): Promise<ComparisonResult> {
  const flat = await flatRevenue(db);
  const normalized = await normalizedRevenue(db, orgId);
  const a = flat.byCategory.reduce((sum, r) => sum + r.revenue, 0);
  const b = normalized.reduce((sum, r) => sum + r.revenue, 0);
  return {
    comparison: "total_revenue",
    title: TITLES.total_revenue,
    flat: [{ revenue: Number(money(a)), rows_left_out: flat.skipped }],
    normalized: [{ revenue: Number(money(b)) }],
    differences: [`The spreadsheet adds up to ${money(a)}; the normalized tables to ${money(b)} (${money(b - a)} difference).`],
    anomalies: [
      `${flat.skipped} spreadsheet rows put several products in one cell ("2.30; 12.40"), so they can't be added up: that is the gap. In 1NF every price and quantity is a single number.`,
    ],
  };
}

export async function compareDesigns(db: Db, orgId: string, comparison: Comparison): Promise<ComparisonResult> {
  switch (comparison) {
    case "customer_details":
      return customerDetails(db, orgId);
    case "product_catalog":
      return productCatalog(db, orgId);
    case "revenue_by_category":
      return revenueByCategory(db, orgId);
    case "total_revenue":
      return totalRevenue(db, orgId);
  }
}
