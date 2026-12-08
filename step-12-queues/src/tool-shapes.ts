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
