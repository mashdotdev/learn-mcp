// The output shapes of the tools that have a widget (step 9). One Zod schema
// per result: src/index.ts uses it as the tool's outputSchema (the runtime
// check and the JSON Schema clients see), and the widgets import only its
// TypeScript type, with `import type`, so no Zod or server code ends up in a
// widget bundle.
import { z } from "zod";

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
