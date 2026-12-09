// The output shapes of the tools that have a widget (step 9). One Zod schema
// per result: src/index.ts uses it as the tool's outputSchema (the runtime
// check and the JSON Schema clients see), and the widgets import only its
// TypeScript type, with `import type`, so no Zod or server code ends up in a
// widget bundle. This file imports nothing but Zod, so the widgets' own
// type-check can read it.
import { z } from "zod";

// A cell in a result row: what the queries return, made JSON-safe.
export const cell = z.union([z.string(), z.number(), z.null(), z.array(z.string())]);
export const resultRow = z.record(z.string(), cell);
export type ResultRow = z.infer<typeof resultRow>;

// --- list_orders -> OrdersTable ------------------------------------------------
export const listOrdersOutput = z.object({
  orders: z.array(
    z.object({
      order_no: z.string(),
      order_date: z.string(),
      customer: z.string(),
      city: z.string(),
      lines: z.number(),
      units: z.number(),
      total: z.number(),
    }),
  ),
  next_cursor: z.string().nullable(),
});
export type ListOrdersOutput = z.infer<typeof listOrdersOutput>;
export type OrderRow = ListOrdersOutput["orders"][number];

// The arguments list_orders takes, as the widget sends them back when it asks
// for the next page. Kept in step with the tool's inputSchema in src/index.ts.
export interface ListOrdersFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit?: number;
}

// --- get_sales_summary -> SalesChart ---------------------------------------------
export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// groups rows have the group's name under the group_by key ("month",
// "product" or "customer") and a "revenue"; months and customers also have
// "orders", products "units_sold" and "category", customers "city".
export const salesSummaryOutput = z.object({
  group_by: z.enum(SUMMARY_GROUPS),
  from: z.string().nullable(),
  to: z.string().nullable(),
  totals: resultRow.nullable(),
  groups: z.array(resultRow),
  truncated: z.boolean(),
});
export type SalesSummaryOutput = z.infer<typeof salesSummaryOutput>;

// --- open_order_form -> OrderForm -> create_order --------------------------------
// The choices the form offers. At most ORDER_FORM_LIMIT of each, so the
// result stays a few KB; truncated says some were left out, and the form
// then lets the user type a customer email or product name instead.
export const ORDER_FORM_LIMIT = 200;
export const orderFormOutput = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
  products: z.array(z.object({ name: z.string(), list_price: z.number() })),
  truncated: z.object({ customers: z.boolean(), products: z.boolean() }),
});
export type OrderFormOutput = z.infer<typeof orderFormOutput>;


export const createOrderOutput = z.object({
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.array(
    z.object({
      line_no: z.number(),
      product: z.string(),
      quantity: z.number(),
      unit_price: z.number(),
      amount: z.number(),
    }),
  ),
  total: z.number(),
});
export type CreateOrderOutput = z.infer<typeof createOrderOutput>;

// --- get_report_details -> TaskStatus (step 14) --------------------------------
// A sales report's status and progress while it is built, then the whole saved
// report. The statuses live here (not in src/reports.ts) so the widget can
// read them without server code.
export const REPORT_STATUSES = [
  "queued",
  "running",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;
export type ReportStatusName = (typeof REPORT_STATUSES)[number];
// Still being built, or waiting before it can be: the widget keeps checking.
export const REPORT_IN_PROGRESS: readonly ReportStatusName[] = ["queued", "running", "awaiting_confirmation"];

export const reportDetailsOutput = z.object({
  run_id: z.string(),
  period: z.object({ from: z.string(), to: z.string(), months: z.number() }),
  status: z.enum(REPORT_STATUSES),
  started_by_you: z.boolean(),
  // What the Workflow is doing now, in words. Null once nothing more will happen.
  current_step: z.string().nullable(),
  // Pages of orders read so far, once the Workflow has counted them.
  progress: z.object({ pages_read: z.number(), total_pages: z.number() }).nullable(),
  // How many orders the period holds, once counted.
  orders_found: z.number().nullable(),
  // Why it was refused, expired, failed or cancelled.
  error: z.string().nullable(),
  // The whole saved report, once built.
  report: z
    .object({
      orders: z.number(),
      revenue: z.number(),
      months: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
      products: z.array(z.object({ product: z.string(), units_sold: z.number(), revenue: z.number() })),
      product_count: z.number(),
      customers: z.array(z.object({ customer: z.string(), orders: z.number(), revenue: z.number() })),
      customer_count: z.number(),
    })
    .nullable(),
});
export type ReportDetailsOutput = z.infer<typeof reportDetailsOutput>;
