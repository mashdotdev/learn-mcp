// The business questions answer_business_question can answer. Each one is a
// fixed SQL query written here, never SQL from the model: the model picks a
// question by name and may set a date range and a row limit, and those reach
// the query only as parameters ($2, $3, $4), so they can't change what it does.
//
// Every query is scoped to one company: $1 is always the caller's org_id from
// the verified token, and every table is filtered or joined on it.
//
// Values come back ready for JSON: counts cast to int (pg returns bigint as a
// string), money rounded to cents as a number, dates as 'YYYY-MM-DD' text (pg
// would turn a date into a JS Date at local midnight, shifting the day).
import type { Db } from "./db";

export const QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "price_changes",
  "lapsed_customers",
  "slow_moving_products",
  "orders_by_weekday",
] as const;
export type Question = (typeof QUESTIONS)[number];

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

interface QuestionDef {
  title: string;
  // One line for the model, listed in the tool description.
  help: string;
  // Whether the query ends in LIMIT $4. The others return one row per month,
  // weekday or a single summary row, so a limit would only cut answers short.
  usesLimit: boolean;
  sql: string;
}

// Every order line of the company within the date range, with its amount.
// The date bounds are optional: NULL means "no bound".
const LINES = `lines AS (
  SELECT o.order_id, o.order_date, o.customer_id, i.product_id,
         i.quantity, i.unit_price, i.quantity * i.unit_price AS amount
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
)`;

const DEFS: Record<Question, QuestionDef> = {
  monthly_revenue: {
    title: "Revenue by month",
    help: "revenue and number of orders per calendar month",
    usesLimit: false,
    sql: `WITH ${LINES}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int AS orders,
             round(sum(amount), 2)::float8 AS revenue
      FROM lines
      GROUP BY 1 ORDER BY 1
      LIMIT 120`,
  },
  top_products: {
    title: "Top products by revenue",
    help: "best-selling products by revenue, with units sold",
    usesLimit: true,
    sql: `WITH ${LINES}
      SELECT p.name AS product, c.name AS category,
             sum(l.quantity)::int AS units_sold,
             round(sum(l.amount), 2)::float8 AS revenue
      FROM lines l
      JOIN products p   ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $4`,
  },
  top_customers: {
    title: "Top customers by revenue",
    help: "customers who spent the most, with their number of orders",
    usesLimit: true,
    sql: `WITH ${LINES}
      SELECT c.name AS customer, c.city,
             count(DISTINCT l.order_id)::int AS orders,
             round(sum(l.amount), 2)::float8 AS revenue
      FROM lines l
      JOIN customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
      GROUP BY c.customer_id, c.name, c.city
      ORDER BY revenue DESC, customer
      LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    help: "revenue, units and share of total revenue per category",
    usesLimit: true,
    sql: `WITH ${LINES}
      SELECT c.name AS category,
             sum(l.quantity)::int AS units_sold,
             round(sum(l.amount), 2)::float8 AS revenue,
             round(100 * sum(l.amount) / sum(sum(l.amount)) OVER (), 1)::float8 AS share_pct
      FROM lines l
      JOIN products p   ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      GROUP BY c.category_id, c.name
      ORDER BY revenue DESC, category
      LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    help: "revenue and customers per city (each customer's current city)",
    usesLimit: true,
    sql: `WITH ${LINES}
      SELECT c.city,
             count(DISTINCT c.customer_id)::int AS customers,
             count(DISTINCT l.order_id)::int AS orders,
             round(sum(l.amount), 2)::float8 AS revenue
      FROM lines l
      JOIN customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
      GROUP BY c.city
      ORDER BY revenue DESC, c.city
      LIMIT $4`,
  },
  average_order_value: {
    title: "Average order value",
    help: "number of orders, total revenue, and the average, smallest and largest order",
    usesLimit: false,
    sql: `WITH ${LINES},
      per_order AS (SELECT order_id, sum(amount) AS total FROM lines GROUP BY order_id)
      SELECT count(*)::int AS orders,
             round(sum(total), 2)::float8 AS revenue,
             round(avg(total), 2)::float8 AS average_order_value,
             round(min(total), 2)::float8 AS smallest_order,
             round(max(total), 2)::float8 AS largest_order
      FROM per_order
      HAVING count(*) > 0`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    help: "products whose price changed, with the lowest and highest price paid and today's list price",
    usesLimit: true,
    sql: `WITH ${LINES}
      SELECT p.name AS product,
             p.list_price::float8 AS list_price,
             min(l.unit_price)::float8 AS lowest_price_paid,
             max(l.unit_price)::float8 AS highest_price_paid,
             count(DISTINCT l.unit_price)::int AS distinct_prices
      FROM lines l
      JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT l.unit_price) > 1
      ORDER BY product
      LIMIT $4`,
  },
  lapsed_customers: {
    title: "Customers who haven't ordered for the longest",
    help: "customers ordered by how long since their last order (as of the end date, or the latest order)",
    usesLimit: true,
    sql: `WITH ${LINES},
      as_of AS (
        SELECT coalesce($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
      )
      SELECT c.name AS customer, c.city,
             max(l.order_date)::text AS last_order_date,
             ((SELECT day FROM as_of) - max(l.order_date))::int AS days_since_last_order,
             count(DISTINCT l.order_id)::int AS orders
      FROM customers c
      LEFT JOIN lines l ON l.customer_id = c.customer_id
      WHERE c.org_id = $1
      GROUP BY c.customer_id, c.name, c.city
      ORDER BY max(l.order_date) ASC NULLS FIRST, customer
      LIMIT $4`,
  },
  slow_moving_products: {
    title: "Slowest-selling products",
    help: "products with the fewest units sold, including products that never sold",
    usesLimit: true,
    sql: `WITH ${LINES}
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(l.quantity), 0)::int AS units_sold,
             max(l.order_date)::text AS last_sold
      FROM products p
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN lines l ON l.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, c.name
      ORDER BY units_sold ASC, product
      LIMIT $4`,
  },
  orders_by_weekday: {
    title: "Orders by day of the week",
    help: "number of orders and revenue for each weekday",
    usesLimit: false,
    sql: `WITH ${LINES},
      per_order AS (SELECT order_id, order_date, sum(amount) AS total FROM lines GROUP BY order_id, order_date)
      SELECT trim(to_char(order_date, 'Day')) AS weekday,
             count(*)::int AS orders,
             round(sum(total), 2)::float8 AS revenue
      FROM per_order
      GROUP BY 1, extract(isodow FROM order_date)
      ORDER BY extract(isodow FROM order_date)`,
  },
};

export const questionTitle = (q: Question) => DEFS[q].title;

// "- name: what it answers" lines, for the tool description.
export const questionHelp = QUESTIONS.map((q) => `- ${q}: ${DEFS[q].help}`).join("\n");

export interface QuestionInput {
  orgId: string;
  from?: string;
  to?: string;
  limit: number;
}

export async function answerQuestion(db: Db, question: Question, input: QuestionInput): Promise<Row[]> {
  const def = DEFS[question];
  const params: unknown[] = [input.orgId, input.from ?? null, input.to ?? null];
  if (def.usesLimit) params.push(input.limit);
  const { rows } = await db.query<Row>(def.sql, params);
  return rows;
}

// --- get_sales_summary: totals by month, product or customer ---------------
// No new SQL: each grouping is one of the questions above, and the overall
// totals are average_order_value's single row. One query per fact means one
// place to fix it, and the two tools can never disagree.
// The groupings live in src/tool-shapes.ts, beside the result shape the
// SalesChart widget reads.
import type { SummaryGroup } from "./tool-shapes";
export { SUMMARY_GROUPS, type SummaryGroup } from "./tool-shapes";

const SUMMARY_QUESTION: Record<SummaryGroup, Question> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "top_customers",
};

export interface SalesSummary {
  // Orders, revenue, average/smallest/largest order for the whole period;
  // null when there are no orders in it.
  totals: Row | null;
  // One row per month (oldest first) or per product/customer (highest
  // revenue first), at most `limit` of them.
  groups: Row[];
  // True when there were more groups than `limit` and some were left out.
  truncated: boolean;
}

export async function salesSummary(db: Db, groupBy: SummaryGroup, input: QuestionInput): Promise<SalesSummary> {
  const [totals] = await answerQuestion(db, "average_order_value", input);
  if (groupBy === "month") {
    // monthly_revenue returns every month in range; keep the latest `limit`
    // so a long history can't flood the model's context.
    const months = await answerQuestion(db, SUMMARY_QUESTION.month, input);
    return { totals: totals ?? null, groups: months.slice(-input.limit), truncated: months.length > input.limit };
  }
  // Ask for one more than needed, to know whether any were left out.
  const groups = await answerQuestion(db, SUMMARY_QUESTION[groupBy], { ...input, limit: input.limit + 1 });
  return { totals: totals ?? null, groups: groups.slice(0, input.limit), truncated: groups.length > input.limit };
}

// Whether the company has any orders at all, to tell "no sales data yet" apart
// from "nothing in this period".
export async function companyHasOrders(db: Db, orgId: string): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [orgId]);
  return rows.length > 0;
}
