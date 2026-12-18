// Purchase orders: create, approve or reject, cancel, receive (NOTES.md
// sections 1 to 3; db/migrations/0005_inventory.sql).
//
// The life of an order, until prompt 6's Workflow takes over the waiting:
//
//   create ──total ≥ threshold──> awaiting_approval ──approve──> sent
//      │                               └──reject──> rejected (closed)
//      └──total < threshold──> sent ──receive some──> partially_received
//                                └────receive all───> received (closed)
//   awaiting_approval, approved or sent with nothing received ──cancel──> cancelled
//
// "approved" (approved, not yet sent) is in the schema for the Workflow,
// which will send an approved order itself; for now approving marks it sent
// at once. "expired" is the Workflow's too (no decision in 3 days).
//
// Stockroom sends no email: "sent" means the order is final and with the
// supplier, which today a person does (the reply says so). Overdue is not a
// status: a sent order whose expected_by date (UTC) has passed and that
// isn't fully received.
//
// Every write locks what it depends on, so two people acting at once queue
// instead of racing: the company's settings row when an order is numbered
// (that also serializes retries with the same request_id), the order row
// when it is decided, cancelled or received.
import { z } from "zod";
import { containsPattern } from "./cursor";
import { type Db, forTenant } from "./db";
import { poLabel, type Refusal } from "./inventory";
import { readSettings } from "./settings";
import type { TenantContext } from "./tenant";

export const PO_STATUSES = ["awaiting_approval", "approved", "sent", "partially_received", "received", "rejected", "cancelled", "expired"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
const OPEN: readonly PoStatus[] = ["awaiting_approval", "approved", "sent", "partially_received"];

// "PO-0012", "po 12", "#12" and "12" all mean order 12. No `i` flag: the
// pattern goes into the tool's JSON Schema, which has no flags, so the case
// is spelled out ([Pp][Oo]).
// The number itself can't be 0, so a string that passes the schema always
// parses.
export const PO_NUMBER_PATTERN = /^\s*(?:[Pp][Oo][-\s#]*)?#?\s*0*([1-9]\d{0,8})\s*$/;
export function parsePoNumber(text: string): number | null {
  const m = PO_NUMBER_PATTERN.exec(text);
  return m ? Number(m[1]) : null;
}

export interface OrderHeader {
  po_number: string;
  supplier: string;
  supplier_email: string | null;
  status: PoStatus;
  total: number;
  currency: string | null;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  decision_note: string | null;
  sent_at: string | null;
  expected_by: string | null;
  overdue: boolean;
  days_overdue: number;
  closed_at: string | null;
}

export interface OrderLine {
  line_no: number;
  sku: string;
  name: string;
  unit: string;
  quantity_ordered: number;
  quantity_received: number;
  unit_cost: number;
  line_total: number;
}

export interface Order {
  order: OrderHeader;
  lines: OrderLine[];
}

export interface OrderSummary {
  po_number: string;
  supplier: string;
  status: PoStatus;
  total: number;
  lines: number;
  created_at: string;
  expected_by: string | null;
  overdue: boolean;
  days_overdue: number;
}

const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const TODAY = "(now() AT TIME ZONE 'UTC')::date";
const OVERDUE = `(o.status IN ('sent', 'partially_received') AND o.expected_by < ${TODAY})`;

const notFoundOrder = (n: number): Refusal => ({
  ok: false,
  message: `No purchase order ${poLabel(n)} in this company. Check the number with list_purchase_orders.`,
});

// --- Reading -----------------------------------------------------------------------

export const OrderPosition = z.object({ n: z.number().int().positive() });

// One page of orders, newest number first.
export async function listPurchaseOrders(
  ctx: TenantContext,
  filter: { status?: PoStatus; supplier?: string; overdueOnly: boolean; openOnly: boolean; limit: number; after: number | null },
): Promise<{ orders: OrderSummary[]; more: boolean; counts: { awaiting_approval: number; overdue: number; open: number } }> {
  return forTenant(
    ctx,
    async (db) => {
      const { rows } = await db.query<OrderSummary & { n: number }>(
        `SELECT o.po_number AS n, s.name AS supplier, o.status,
                coalesce(sum(l.quantity_ordered * l.unit_cost), 0)::float8 AS total, count(l.line_no)::int AS lines,
                ${ISO("o.created_at")} AS created_at, to_char(o.expected_by, 'YYYY-MM-DD') AS expected_by,
                ${OVERDUE} AS overdue,
                CASE WHEN ${OVERDUE} THEN (${TODAY} - o.expected_by) ELSE 0 END AS days_overdue
           FROM purchase_orders o
           JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
           LEFT JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
          WHERE o.org_id = $1
            AND ($2::text IS NULL OR o.status = $2)
            AND ($3::text IS NULL OR s.name ILIKE $3)
            AND (NOT $4::boolean OR ${OVERDUE})
            AND (NOT $5::boolean OR o.status = ANY($6::text[]))
            AND ($7::int IS NULL OR o.po_number < $7)
          GROUP BY o.org_id, o.po_id, s.name
          ORDER BY o.po_number DESC
          LIMIT $8`,
        [ctx.orgId, filter.status ?? null, containsPattern(filter.supplier), filter.overdueOnly, filter.openOnly, OPEN, filter.after, filter.limit + 1],
      );
      const counts = await db.query<{ awaiting_approval: number; overdue: number; open: number }>(
        `SELECT count(*) FILTER (WHERE o.status = 'awaiting_approval')::int AS awaiting_approval,
                count(*) FILTER (WHERE ${OVERDUE})::int AS overdue,
                count(*) FILTER (WHERE o.status = ANY($2::text[]))::int AS open
           FROM purchase_orders o WHERE o.org_id = $1`,
        [ctx.orgId, OPEN],
      );
      const orders = rows.slice(0, filter.limit).map(({ n, ...o }) => ({ ...o, po_number: poLabel(n) }));
      return { orders, more: rows.length > filter.limit, counts: counts.rows[0]! };
    },
    { readOnly: true },
  );
}

export async function getPurchaseOrder(ctx: TenantContext, n: number): Promise<({ ok: true } & Order) | Refusal> {
  return forTenant(
    ctx,
    async (db) => {
      const order = await readOrder(db, ctx.orgId, n);
      return order ? { ok: true as const, ...order } : notFoundOrder(n);
    },
    { readOnly: true },
  );
}

async function readOrder(db: Db, orgId: string, n: number): Promise<Order | null> {
  const head = await db.query<Omit<OrderHeader, "po_number" | "total" | "currency"> & { po_id: string }>(
    `SELECT o.po_id, s.name AS supplier, s.email AS supplier_email, o.status, o.note,
            ${ISO("o.created_at")} AS created_at, ${ISO("o.decided_at")} AS decided_at, o.decision_note,
            ${ISO("o.sent_at")} AS sent_at, to_char(o.expected_by, 'YYYY-MM-DD') AS expected_by,
            ${OVERDUE} AS overdue,
            CASE WHEN ${OVERDUE} THEN (${TODAY} - o.expected_by) ELSE 0 END AS days_overdue,
            ${ISO("o.closed_at")} AS closed_at
       FROM purchase_orders o
       JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      WHERE o.org_id = $1 AND o.po_number = $2`,
    [orgId, n],
  );
  const h = head.rows[0];
  if (!h) return null;
  const lines = await db.query<OrderLine>(
    `SELECT l.line_no, p.sku, p.name, p.unit, l.quantity_ordered, l.quantity_received,
            l.unit_cost::float8 AS unit_cost, (l.quantity_ordered * l.unit_cost)::float8 AS line_total
       FROM purchase_order_lines l
       JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2
      ORDER BY l.line_no`,
    [orgId, h.po_id],
  );
  const settings = await readSettings(db, orgId);
  const { po_id: _id, ...rest } = h;
  const total = Math.round(lines.rows.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
  return { order: { po_number: poLabel(n), ...rest, total, currency: settings?.currency ?? null }, lines: lines.rows };
}

// --- Creating ----------------------------------------------------------------------

export interface CreateInput {
  supplier: string;
  lines: { sku: string; quantity: number }[];
  note?: string;
  requestId: string;
}

// Creates an order from the supplier's own prices. At or above the company's
// approval threshold (0: every order) it waits for a manager; below it, it is
// sent at once, expected after the supplier's lead time (or the company's
// default). Idempotent by requestId.
export async function createPurchaseOrder(
  ctx: TenantContext,
  input: CreateInput,
): Promise<({ ok: true; replayed: boolean; needs_approval: boolean; threshold: number } & Order) | Refusal> {
  return forTenant(ctx, async (db) => {
    // The lock that numbers orders one at a time, per company.
    const locked = await db.query<{ next_po_number: number }>("SELECT next_po_number FROM company_settings WHERE org_id = $1 FOR UPDATE", [ctx.orgId]);
    const settings = await readSettings(db, ctx.orgId);
    if (!locked.rows[0] || !settings) {
      return {
        ok: false,
        message: "This company hasn't set its settings yet (currency and approval threshold), so purchase orders can't be priced or checked. A manager sets them with update_company_settings.",
      };
    }

    // A retry of the same action: the order the first call made. Checked
    // after the lock, so two copies of one call at the same moment can't
    // both get past it.
    const earlier = await db.query<{ po_number: number }>("SELECT po_number FROM purchase_orders WHERE org_id = $1 AND request_id = $2", [ctx.orgId, input.requestId]);
    if (earlier.rows[0]) {
      const order = (await readOrder(db, ctx.orgId, earlier.rows[0].po_number))!;
      return { ok: true as const, replayed: true, needs_approval: order.order.status === "awaiting_approval", threshold: settings.approval_threshold, ...order };
    }

    const supplier = await db.query<{ supplier_id: string; name: string; lead_time_days: number | null; active: boolean }>(
      "SELECT supplier_id, name, lead_time_days, active FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
      [ctx.orgId, input.supplier.trim()],
    );
    const s = supplier.rows[0];
    if (!s) return { ok: false, message: `No supplier named ${JSON.stringify(input.supplier)} in this company. Check the name with list_suppliers.` };
    if (!s.active) return { ok: false, message: `The supplier ${JSON.stringify(s.name)} is inactive, so it can't be ordered from. A manager can reactivate it with update_supplier.` };

    // Each product, and this supplier's price for it, in one query.
    const skus = input.lines.map((l) => l.sku);
    const priced = await db.query<{ sku: string; product_id: string; active: boolean; unit_cost: number | null; min_order_qty: number | null }>(
      `SELECT p.sku, p.product_id, p.active, sp.unit_cost::float8 AS unit_cost, sp.min_order_qty
         FROM products p
         LEFT JOIN supplier_products sp ON sp.org_id = p.org_id AND sp.product_id = p.product_id AND sp.supplier_id = $3
        WHERE p.org_id = $1 AND p.sku = ANY($2::text[])`,
      [ctx.orgId, skus, s.supplier_id],
    );
    const bySku = new Map(priced.rows.map((r) => [r.sku, r]));
    const problems: string[] = [];
    for (const line of input.lines) {
      const p = bySku.get(line.sku);
      if (!p) problems.push(`${line.sku}: no product with this SKU in this company`);
      else if (!p.active) problems.push(`${line.sku}: the product is inactive`);
      else if (p.unit_cost === null) problems.push(`${line.sku}: this supplier has no price for it (a manager adds one with set_supplier_price)`);
      else if (line.quantity < p.min_order_qty!) problems.push(`${line.sku}: this supplier's minimum order is ${p.min_order_qty}`);
    }
    if (problems.length > 0) {
      return { ok: false, message: `Nothing was ordered. Fix these lines and try again:\n- ${problems.join("\n- ")}` };
    }

    const total = Math.round(input.lines.reduce((sum, l) => sum + l.quantity * bySku.get(l.sku)!.unit_cost!, 0) * 100) / 100;
    const needsApproval = total >= settings.approval_threshold;
    const leadDays = s.lead_time_days ?? settings.default_lead_time_days;
    const n = locked.rows[0].next_po_number;
    const created = await db.query<{ po_id: string }>(
      `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, note, created_by, request_id, sent_at, expected_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               CASE WHEN $4 = 'sent' THEN now() END,
               CASE WHEN $4 = 'sent' THEN ${TODAY} + $8::int END)
       RETURNING po_id`,
      [ctx.orgId, n, s.supplier_id, needsApproval ? "awaiting_approval" : "sent", input.note ?? null, ctx.userId, input.requestId, leadDays],
    );
    await db.query("UPDATE company_settings SET next_po_number = next_po_number + 1 WHERE org_id = $1", [ctx.orgId]);
    let lineNo = 0;
    for (const line of input.lines) {
      const p = bySku.get(line.sku)!;
      await db.query(
        `INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity_ordered, unit_cost)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [ctx.orgId, created.rows[0]!.po_id, ++lineNo, p.product_id, line.quantity, p.unit_cost],
      );
    }
    const order = (await readOrder(db, ctx.orgId, n))!;
    return { ok: true as const, replayed: false, needs_approval: needsApproval, threshold: settings.approval_threshold, ...order };
  });
}

// --- Deciding ----------------------------------------------------------------------

// The tools read the order (getPurchaseOrder) for a confirmation's summary
// before asking; the writes below re-check everything under a lock.

// Approve (the order is sent) or reject (it is closed). Only an order that is
// awaiting approval can be decided; the same decision again is a replay.
export async function decidePurchaseOrder(
  ctx: TenantContext,
  n: number,
  decision: "approve" | "reject",
  note?: string,
): Promise<({ ok: true; replayed: boolean } & Order) | Refusal> {
  return forTenant(ctx, async (db) => {
    const found = await db.query<{ po_id: string; status: PoStatus; lead_time_days: number | null }>(
      `SELECT o.po_id, o.status, s.lead_time_days
         FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
        WHERE o.org_id = $1 AND o.po_number = $2
        FOR UPDATE OF o`,
      [ctx.orgId, n],
    );
    const o = found.rows[0];
    if (!o) return notFoundOrder(n);
    const target: PoStatus = decision === "approve" ? "sent" : "rejected";
    if (o.status !== "awaiting_approval") {
      // Already decided this way (a retry): answer as the first call did.
      const decidedThisWay = decision === "approve" ? ["approved", "sent", "partially_received", "received"].includes(o.status) : o.status === "rejected";
      if (decidedThisWay) return { ok: true as const, replayed: true, ...(await readOrder(db, ctx.orgId, n))! };
      return { ok: false, message: `${poLabel(n)} is ${o.status.replace("_", " ")}, not awaiting approval, so it can't be ${decision === "approve" ? "approved" : "rejected"}.` };
    }
    const settings = await readSettings(db, ctx.orgId);
    const leadDays = o.lead_time_days ?? settings?.default_lead_time_days ?? 7;
    await db.query(
      `UPDATE purchase_orders
          SET status = $3, decided_by = $4, decided_at = now(), decision_note = $5,
              sent_at = CASE WHEN $3 = 'sent' THEN now() END,
              expected_by = CASE WHEN $3 = 'sent' THEN ${TODAY} + $6::int END,
              closed_at = CASE WHEN $3 = 'rejected' THEN now() END,
              updated_at = now()
        WHERE org_id = $1 AND po_id = $2`,
      [ctx.orgId, o.po_id, target, ctx.userId, note ?? null, leadDays],
    );
    return { ok: true as const, replayed: false, ...(await readOrder(db, ctx.orgId, n))! };
  });
}

// Cancels an order nothing has been received against.
export async function cancelPurchaseOrder(ctx: TenantContext, n: number, reason?: string): Promise<({ ok: true; replayed: boolean } & Order) | Refusal> {
  return forTenant(ctx, async (db) => {
    const found = await db.query<{ po_id: string; status: PoStatus }>(
      "SELECT po_id, status FROM purchase_orders WHERE org_id = $1 AND po_number = $2 FOR UPDATE",
      [ctx.orgId, n],
    );
    const o = found.rows[0];
    if (!o) return notFoundOrder(n);
    if (o.status === "cancelled") return { ok: true as const, replayed: true, ...(await readOrder(db, ctx.orgId, n))! };
    if (!["awaiting_approval", "approved", "sent"].includes(o.status)) {
      return {
        ok: false,
        message:
          o.status === "partially_received"
            ? `${poLabel(n)} has already been partly delivered, so it can't be cancelled. Record what arrived with receive_delivery and settle the rest with the supplier.`
            : `${poLabel(n)} is ${o.status}, so there is nothing to cancel.`,
      };
    }
    await db.query(
      `UPDATE purchase_orders SET status = 'cancelled', closed_at = now(), decision_note = coalesce($3, decision_note), updated_at = now()
        WHERE org_id = $1 AND po_id = $2`,
      [ctx.orgId, o.po_id, reason ?? null],
    );
    return { ok: true as const, replayed: false, ...(await readOrder(db, ctx.orgId, n))! };
  });
}

// --- Receiving ---------------------------------------------------------------------

// Records a delivery against a sent order: each line's quantity goes into
// stock as a receive movement. With no lines, everything still outstanding
// arrived. More than was ordered is refused (record the extra as an
// adjustment). Idempotent by requestId: the movements carry it.
export async function receiveDelivery(
  ctx: TenantContext,
  input: { n: number; lines?: { sku: string; quantity: number }[]; note?: string; requestId: string },
): Promise<({ ok: true; replayed: boolean; received: { sku: string; quantity: number }[] } & Order) | Refusal> {
  return forTenant(ctx, async (db) => {
    const found = await db.query<{ po_id: string; status: PoStatus }>(
      "SELECT po_id, status FROM purchase_orders WHERE org_id = $1 AND po_number = $2 FOR UPDATE",
      [ctx.orgId, input.n],
    );
    const o = found.rows[0];
    if (!o) return notFoundOrder(input.n);

    const earlier = await db.query<{ po_id: string | null; sku: string; quantity: number }>(
      `SELECT m.po_id, p.sku, m.quantity FROM stock_movements m
         JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
        WHERE m.org_id = $1 AND m.request_id = $2`,
      [ctx.orgId, input.requestId],
    );
    if (earlier.rows.length > 0) {
      if (earlier.rows.some((m) => m.po_id !== o.po_id)) {
        return { ok: false, message: `request_id ${input.requestId} was already used for a different action. Use a new request_id for each delivery.` };
      }
      return {
        ok: true as const,
        replayed: true,
        received: earlier.rows.map((m) => ({ sku: m.sku, quantity: m.quantity })),
        ...(await readOrder(db, ctx.orgId, input.n))!,
      };
    }

    if (o.status !== "sent" && o.status !== "partially_received") {
      return {
        ok: false,
        message:
          o.status === "awaiting_approval"
            ? `${poLabel(input.n)} is still awaiting a manager's approval, so nothing can be received against it yet.`
            : `${poLabel(input.n)} is ${o.status.replace("_", " ")}, so no delivery can be recorded against it.`,
      };
    }

    const lines = await db.query<{ line_no: number; product_id: string; sku: string; outstanding: number }>(
      `SELECT l.line_no, l.product_id, p.sku, (l.quantity_ordered - l.quantity_received) AS outstanding
         FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
        WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
      [ctx.orgId, o.po_id],
    );
    const bySku = new Map(lines.rows.map((l) => [l.sku, l]));
    const wanted = input.lines ?? lines.rows.filter((l) => l.outstanding > 0).map((l) => ({ sku: l.sku, quantity: l.outstanding }));
    const problems: string[] = [];
    for (const w of wanted) {
      const l = bySku.get(w.sku);
      if (!l) problems.push(`${w.sku}: not on ${poLabel(input.n)}`);
      else if (w.quantity > l.outstanding) {
        problems.push(`${w.sku}: ${w.quantity} is more than the ${l.outstanding} still outstanding (record any extra as an adjustment with record_stock_movement)`);
      }
    }
    if (problems.length > 0) return { ok: false, message: `Nothing was received. Fix these lines and try again:\n- ${problems.join("\n- ")}` };
    if (wanted.length === 0) return { ok: false, message: `Everything on ${poLabel(input.n)} has already been received.` };

    for (const w of wanted) {
      const l = bySku.get(w.sku)!;
      await db.query("UPDATE purchase_order_lines SET quantity_received = quantity_received + $4 WHERE org_id = $1 AND po_id = $2 AND line_no = $3", [
        ctx.orgId,
        o.po_id,
        l.line_no,
        w.quantity,
      ]);
      await db.query(
        `INSERT INTO stock_movements (org_id, product_id, quantity, reason, po_id, note, created_by, request_id)
         VALUES ($1, $2, $3, 'receive', $4, $5, $6, $7)`,
        [ctx.orgId, l.product_id, w.quantity, o.po_id, input.note ?? null, ctx.userId, input.requestId],
      );
    }
    const left = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2 AND quantity_received < quantity_ordered",
      [ctx.orgId, o.po_id],
    );
    const done = left.rows[0]!.n === 0;
    await db.query(
      `UPDATE purchase_orders SET status = $3, closed_at = CASE WHEN $3 = 'received' THEN now() END, updated_at = now()
        WHERE org_id = $1 AND po_id = $2`,
      [ctx.orgId, o.po_id, done ? "received" : "partially_received"],
    );
    return { ok: true as const, replayed: false, received: wanted, ...(await readOrder(db, ctx.orgId, input.n))! };
  });
}
