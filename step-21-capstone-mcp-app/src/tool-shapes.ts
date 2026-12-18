// The shapes of the inventory tools' structured results, in one place, for two
// readers:
//   - src/index.ts uses the Zod schemas as each tool's outputSchema, so the
//     SDK checks every result against them;
//   - the widgets (widgets/src/*.tsx) import the TypeScript types, so a
//     widget can't read a field the tool doesn't send.
// Widgets import types only (`import type`), never code, and this file
// imports nothing but Zod, so the widgets' browser typecheck never pulls in
// the Worker's database or runtime modules.
import { z } from "zod";

export const PO_STATUSES = ["awaiting_approval", "approved", "sent", "partially_received", "received", "rejected", "cancelled", "expired"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
export const OPEN_PO_STATUSES = ["awaiting_approval", "approved", "sent", "partially_received"] as const satisfies readonly PoStatus[];

export const MOVEMENT_REASONS = ["sale", "return", "damage", "adjustment", "count"] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

// --- Stock -------------------------------------------------------------------------

export const StockItemShape = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  category: z.string().nullable(),
  on_hand: z.number().int(),
  reorder_point: z.number().int(),
  reorder_qty: z.number().int(),
  low: z.boolean().describe("At or below its reorder point."),
  preferred_supplier: z.string().nullable(),
});
export type StockItem = z.infer<typeof StockItemShape>;

export const ListStockOutput = z.object({
  items: z.array(StockItemShape),
  low_count: z.number().int().describe("Active products at or below their reorder point, in all."),
  next_cursor: z.string().nullable(),
});
export type ListStockOutput = z.infer<typeof ListStockOutput>;

// The arguments list_stock takes, for the stock table's "Load more" and filter.
export interface ListStockFilters {
  search?: string;
  category?: string;
  low_only?: boolean;
  limit?: number;
}

export const ProductShape = StockItemShape.extend({
  active: z.boolean(),
  on_order: z.number().int().describe("Ordered and not yet delivered, on approved or sent orders."),
});

export const SupplierShape = z.object({
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  lead_time_days: z.number().int().nullable().describe("Null: the company's default lead time applies."),
  payment_terms: z.string().nullable(),
  notes: z.string().nullable(),
  active: z.boolean(),
  products_priced: z.number().int(),
  open_orders: z.number().int(),
});

// --- Purchase orders ---------------------------------------------------------------

export const OrderHeaderShape = z.object({
  po_number: z.string(),
  supplier: z.string(),
  supplier_email: z.string().nullable(),
  status: z.enum(PO_STATUSES),
  total: z.number(),
  currency: z.string().nullable(),
  note: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  decision_note: z.string().nullable(),
  sent_at: z.string().nullable(),
  expected_by: z.string().nullable(),
  overdue: z.boolean(),
  days_overdue: z.number().int(),
  flagged: z.boolean().describe("Overdue 14 days or more: past chasing, a manager should decide what to do."),
  approval_expires_at: z.string().nullable().describe("For an order awaiting approval: when it expires if nobody decides (3 days after it was created)."),
  closed_at: z.string().nullable(),
});
export type OrderHeader = z.infer<typeof OrderHeaderShape>;

export const OrderLineShape = z.object({
  line_no: z.number().int(),
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  quantity_ordered: z.number().int(),
  quantity_received: z.number().int(),
  unit_cost: z.number(),
  line_total: z.number(),
});
export type OrderLine = z.infer<typeof OrderLineShape>;

// One purchase order as the PO card shows it. can_approve says whether the
// person looking may approve, reject or cancel it (a manager), so the card
// shows those buttons only to them. The server still checks the role on
// every call: hiding a button is for clarity, not security.
export const OrderFields = {
  order: OrderHeaderShape,
  lines: z.array(OrderLineShape),
  can_approve: z.boolean().describe("Whether this user may approve, reject or cancel orders (company managers)."),
};
export const OrderOutput = z.object(OrderFields);
export type OrderOutput = z.infer<typeof OrderOutput>;

// --- The dashboard -----------------------------------------------------------------

export const DashboardOutput = z.object({
  currency: z.string().nullable(),
  as_of: z.string().describe("When the figures were read, ISO 8601 UTC."),
  stock: z.object({
    active_products: z.number().int(),
    value_at_cost: z.number().describe("On-hand units times each product's cost from its preferred supplier (else its cheapest)."),
    unpriced_products: z.number().int().describe("Products with stock but no supplier price, left out of value_at_cost."),
    low: z.number().int().describe("At or below their reorder point."),
    out_of_stock: z.number().int(),
  }),
  orders: z.object({
    open: z.number().int(),
    open_value: z.number(),
    awaiting_approval: z.number().int(),
    awaiting_approval_value: z.number(),
    overdue: z.number().int(),
    flagged: z.number().int().describe("Overdue orders 14 days or more late, flagged for a manager."),
    by_status: z.array(z.object({ status: z.enum(PO_STATUSES), orders: z.number().int(), value: z.number() })).describe("Open orders only."),
  }),
  low_items: z
    .array(z.object({ sku: z.string(), name: z.string(), unit: z.string(), on_hand: z.number().int(), reorder_point: z.number().int(), on_order: z.number().int() }))
    .describe("Up to 5 low products, the furthest below their reorder point first."),
  overdue_orders: z
    .array(z.object({ po_number: z.string(), supplier: z.string(), expected_by: z.string(), days_overdue: z.number().int(), flagged: z.boolean() }))
    .describe("Up to 5 overdue orders, the longest overdue first."),
});
export type DashboardOutput = z.infer<typeof DashboardOutput>;

// --- The reorder form --------------------------------------------------------------

export const ReorderFormOutput = z.object({
  currency: z.string(),
  approval_threshold: z.number().describe("Orders whose total is at or above this wait for a manager's approval."),
  suppliers: z.array(z.object({ name: z.string(), lead_time_days: z.number().int() })).describe("Active suppliers, with the lead time that applies."),
  selected_supplier: z.string().nullable().describe("The supplier the form starts with."),
  items: z.array(
    z.object({
      sku: z.string(),
      name: z.string(),
      unit: z.string(),
      on_hand: z.number().int(),
      reorder_point: z.number().int(),
      reorder_qty: z.number().int(),
      on_order: z.number().int(),
      covered: z.boolean().describe("Already enough on order to lift it above its reorder point."),
      preferred_supplier: z.string().nullable(),
      prices: z.array(z.object({ supplier: z.string(), unit_cost: z.number(), min_order_qty: z.number().int() })),
    }),
  ),
  covered_count: z.number().int().describe("Low products left out because enough is already on order."),
  truncated: z.boolean().describe("More products need reordering than the form shows (50)."),
});
export type ReorderFormOutput = z.infer<typeof ReorderFormOutput>;
export type ReorderItem = ReorderFormOutput["items"][number];

// What create_purchase_order accepts, for the form's submit.
export interface CreatePurchaseOrderArgs {
  supplier: string;
  lines: { sku: string; quantity: number }[];
  note?: string;
  request_id: string;
}

export const CreatePurchaseOrderOutput = z.object({
  ...OrderFields,
  needs_approval: z.boolean(),
  replayed: z.boolean().describe("True if this request_id already made an order: that order is returned and nothing new was created."),
});
export type CreatePurchaseOrderOutput = z.infer<typeof CreatePurchaseOrderOutput>;
