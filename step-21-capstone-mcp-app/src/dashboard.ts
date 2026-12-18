// The figures behind two screens (NOTES.md section 4): the KPI dashboard
// (get_inventory_dashboard) and the reorder form (open_reorder_form).
//
// Both only read, in one read-only transaction each, through forTenant like
// every other query, so row-level security limits them to the caller's
// company. Both are bounded, whatever the company's size: the dashboard
// returns counts and sums plus at most five rows per list, and the form at
// most 50 products and 50 suppliers, so a result stays a few KB.
import { forTenant } from "./db";
import { poLabel, type Refusal } from "./inventory";
import { DAYS_OVERDUE_SQL, FLAGGED_SQL, OVERDUE_SQL as OVERDUE, PO_STATUS_SQL as STATUS } from "./po-rules";
import { readSettings } from "./settings";
import type { TenantContext } from "./tenant";
import { type DashboardOutput, OPEN_PO_STATUSES, type PoStatus, type ReorderFormOutput } from "./tool-shapes";

// What is still to arrive, per product, on orders that are approved or sent.
const ON_ORDER = `coalesce((SELECT sum(l.quantity_ordered - l.quantity_received)
                            FROM purchase_order_lines l
                            JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                           WHERE l.org_id = p.org_id AND l.product_id = p.product_id
                             AND o.status IN ('approved', 'sent', 'partially_received')), 0)::int`;

// The headline figures and the two short lists the dashboard shows.
export async function inventoryDashboard(ctx: TenantContext): Promise<DashboardOutput> {
  return forTenant(
    ctx,
    async (db) => {
      const settings = await readSettings(db, ctx.orgId);
      // A product's cost: its preferred supplier's price, else the cheapest.
      const stock = await db.query<DashboardOutput["stock"]>(
        `WITH costed AS (
           SELECT s.on_hand, p.reorder_point,
                  coalesce((SELECT sp.unit_cost FROM supplier_products sp
                             WHERE sp.org_id = p.org_id AND sp.product_id = p.product_id AND sp.supplier_id = p.preferred_supplier_id),
                           (SELECT min(sp.unit_cost) FROM supplier_products sp
                             WHERE sp.org_id = p.org_id AND sp.product_id = p.product_id)) AS unit_cost
             FROM products p
             JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
            WHERE p.org_id = $1 AND p.active)
         SELECT count(*)::int AS active_products,
                coalesce(sum(on_hand * unit_cost) FILTER (WHERE on_hand > 0), 0)::float8 AS value_at_cost,
                count(*) FILTER (WHERE on_hand > 0 AND unit_cost IS NULL)::int AS unpriced_products,
                count(*) FILTER (WHERE on_hand <= reorder_point)::int AS low,
                count(*) FILTER (WHERE on_hand <= 0)::int AS out_of_stock
           FROM costed`,
        [ctx.orgId],
      );
      const byStatus = await db.query<{ status: PoStatus; orders: number; value: number }>(
        `SELECT ${STATUS} AS status, count(DISTINCT o.po_id)::int AS orders, coalesce(sum(l.quantity_ordered * l.unit_cost), 0)::float8 AS value
           FROM purchase_orders o
           LEFT JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
          WHERE o.org_id = $1 AND ${STATUS} = ANY($2::text[])
          GROUP BY 1`,
        [ctx.orgId, OPEN_PO_STATUSES],
      );
      // Always in the order an order moves through, with zeros, so the chart
      // keeps its rows in place from one day to the next.
      const by_status = OPEN_PO_STATUSES.map((status) => byStatus.rows.find((r) => r.status === status) ?? { status, orders: 0, value: 0 });
      const overdue = await db.query<{ n: number; flagged_n: number; po: number; supplier: string; expected_by: string; days_overdue: number; flagged: boolean }>(
        `SELECT count(*) OVER ()::int AS n, (count(*) FILTER (WHERE ${FLAGGED_SQL}) OVER ())::int AS flagged_n,
                o.po_number AS po, s.name AS supplier,
                to_char(o.expected_by, 'YYYY-MM-DD') AS expected_by, ${DAYS_OVERDUE_SQL} AS days_overdue, ${FLAGGED_SQL} AS flagged
           FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
          WHERE o.org_id = $1 AND ${OVERDUE}
          ORDER BY o.expected_by, o.po_number
          LIMIT 5`,
        [ctx.orgId],
      );
      const low = await db.query<DashboardOutput["low_items"][number]>(
        `SELECT p.sku, p.name, p.unit, s.on_hand, p.reorder_point, ${ON_ORDER} AS on_order
           FROM products p JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
          WHERE p.org_id = $1 AND p.active AND s.on_hand <= p.reorder_point
          ORDER BY (s.on_hand - p.reorder_point), p.sku
          LIMIT 5`,
        [ctx.orgId],
      );
      const open = by_status.reduce((n, r) => n + r.orders, 0);
      const waiting = by_status.find((r) => r.status === "awaiting_approval")!;
      return {
        currency: settings?.currency ?? null,
        as_of: new Date().toISOString().slice(0, 19) + "Z",
        stock: { ...stock.rows[0]!, value_at_cost: Math.round(stock.rows[0]!.value_at_cost * 100) / 100 },
        orders: {
          open,
          open_value: Math.round(by_status.reduce((v, r) => v + r.value, 0) * 100) / 100,
          awaiting_approval: waiting.orders,
          awaiting_approval_value: waiting.value,
          overdue: overdue.rows[0]?.n ?? 0,
          flagged: overdue.rows[0]?.flagged_n ?? 0,
          by_status,
        },
        low_items: low.rows,
        overdue_orders: overdue.rows.map((r) => ({
          po_number: poLabel(r.po),
          supplier: r.supplier,
          expected_by: r.expected_by,
          days_overdue: r.days_overdue,
          flagged: r.flagged,
        })),
      };
    },
    { readOnly: true },
  );
}

const MAX_ITEMS = 50;
const MAX_SUPPLIERS = 50;

// What the reorder form starts with. With no SKUs: every active product that
// is low and not already covered by what is on order (on hand + on order
// still at or below the reorder point). With SKUs: exactly those products,
// low or not. The form starts with `supplier` if given, else the supplier
// most of the products prefer.
export async function reorderCandidates(
  ctx: TenantContext,
  input: { supplier?: string; skus?: string[] },
): Promise<({ ok: true } & ReorderFormOutput) | Refusal> {
  return forTenant(
    ctx,
    async (db) => {
      const settings = await readSettings(db, ctx.orgId);
      if (!settings) {
        return {
          ok: false as const,
          message: "This company hasn't set its settings yet (currency and approval threshold), so orders can't be priced. A manager sets them with update_company_settings.",
        };
      }
      const suppliers = await db.query<{ name: string; lead_time_days: number }>(
        `SELECT name, coalesce(lead_time_days, $2)::int AS lead_time_days FROM suppliers
          WHERE org_id = $1 AND active ORDER BY lower(name) LIMIT ${MAX_SUPPLIERS}`,
        [ctx.orgId, settings.default_lead_time_days],
      );
      let selected: string | null = null;
      if (input.supplier) {
        selected = suppliers.rows.find((s) => s.name.toLowerCase() === input.supplier!.trim().toLowerCase())?.name ?? null;
        if (!selected) {
          return { ok: false as const, message: `No active supplier named ${JSON.stringify(input.supplier)} in this company. Check the name with list_suppliers.` };
        }
      }

      const bySku = input.skus !== undefined;
      const items = await db.query<Omit<ReorderFormOutput["items"][number], "prices"> & { product_id: string }>(
        `SELECT * FROM (
           SELECT p.product_id, p.sku, p.name, p.unit, s.on_hand, p.reorder_point, p.reorder_qty, ${ON_ORDER} AS on_order,
                  sup.name AS preferred_supplier
             FROM products p
             JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
             LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.supplier_id = p.preferred_supplier_id AND sup.active
            WHERE p.org_id = $1 AND p.active
              AND (CASE WHEN $2::boolean THEN p.sku = ANY($3::text[]) ELSE s.on_hand <= p.reorder_point END)
         ) x
         ORDER BY (on_hand + on_order - reorder_point), sku`,
        [ctx.orgId, bySku, input.skus ?? []],
      );
      const withCover = items.rows.map((r) => ({ ...r, covered: r.on_hand + r.on_order > r.reorder_point }));
      if (bySku) {
        const missing = input.skus!.filter((sku) => !withCover.some((r) => r.sku === sku));
        if (missing.length > 0) {
          return { ok: false as const, message: `No active product with SKU ${missing.join(", ")} in this company. Check the SKUs with list_stock.` };
        }
      }
      // Asked for by SKU: show them all. Otherwise leave out what is covered.
      const wanted = bySku ? withCover : withCover.filter((r) => !r.covered);
      const shown = wanted.slice(0, MAX_ITEMS);

      const prices = await db.query<{ product_id: string; supplier: string; unit_cost: number; min_order_qty: number }>(
        `SELECT sp.product_id, s.name AS supplier, sp.unit_cost::float8 AS unit_cost, sp.min_order_qty
           FROM supplier_products sp JOIN suppliers s ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
          WHERE sp.org_id = $1 AND s.active AND sp.product_id = ANY($2::bigint[])
          ORDER BY sp.unit_cost, s.name`,
        [ctx.orgId, shown.map((r) => r.product_id)],
      );

      if (!selected) {
        // The supplier most of these products prefer, if any.
        const votes = new Map<string, number>();
        for (const r of shown) if (r.preferred_supplier) votes.set(r.preferred_supplier, (votes.get(r.preferred_supplier) ?? 0) + 1);
        selected = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? suppliers.rows[0]?.name ?? null;
      }

      return {
        ok: true as const,
        currency: settings.currency,
        approval_threshold: settings.approval_threshold,
        suppliers: suppliers.rows,
        selected_supplier: selected,
        items: shown.map(({ product_id, ...r }) => ({
          ...r,
          prices: prices.rows.filter((p) => p.product_id === product_id).map(({ product_id: _id, ...p }) => p),
        })),
        covered_count: bySku ? 0 : withCover.length - wanted.length,
        truncated: wanted.length > MAX_ITEMS,
      };
    },
    { readOnly: true },
  );
}
