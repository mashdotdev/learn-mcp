// Products, suppliers, supplier prices and stock movements (NOTES.md
// sections 2 and 3; db/migrations/0005_inventory.sql).
//
// Every function takes the request's tenant context and reaches Neon only
// through forTenant, so row-level security limits it to the caller's company
// whatever the SQL says. The company is in every WHERE as well ($1): the
// policy is the guarantee, the WHERE keeps each query's meaning obvious.
//
// Lookups are by what people use, never by internal IDs: a product by its
// SKU, a supplier by its name (without regard to case). A SKU or name that
// belongs to another company is simply "not found" here, the same answer as
// one that exists nowhere, so the reply can't confirm another company has it.
//
// Results meant for the model come back as plain objects; the tools in
// src/index.ts word the replies. Refusals come back as { ok: false, message },
// already worded for the model, because only this file knows exactly why.
import { z } from "zod";
import { containsPattern } from "./cursor";
import { type Db, forTenant } from "./db";
import { PO_STATUS_SQL } from "./po-rules";
import { readSettings } from "./settings";
import type { TenantContext } from "./tenant";
import { MOVEMENT_REASONS, type MovementReason } from "./tool-shapes";

export type Refusal = { ok: false; message: string };

// --- Shapes ------------------------------------------------------------------------

export { MOVEMENT_REASONS, type MovementReason };

export interface StockItem {
  sku: string;
  name: string;
  unit: string;
  category: string | null;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  low: boolean;
  preferred_supplier: string | null;
}

export interface ProductDetail extends StockItem {
  active: boolean;
  // Ordered but not yet delivered, on orders that are approved or sent.
  on_order: number;
}

export interface SupplierPrice {
  supplier: string;
  unit_cost: number;
  min_order_qty: number;
  supplier_sku: string | null;
  lead_time_days: number | null;
  preferred: boolean;
}

export interface Movement {
  at: string;
  reason: string;
  quantity: number;
  po_number: string | null;
  note: string | null;
}

export interface Supplier {
  name: string;
  email: string | null;
  phone: string | null;
  lead_time_days: number | null;
  payment_terms: string | null;
  notes: string | null;
  active: boolean;
  products_priced: number;
  open_orders: number;
}

// PO-0012 from 12. The same in every reply.
export const poLabel = (n: number) => `PO-${String(n).padStart(4, "0")}`;

const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

// --- Stock -------------------------------------------------------------------------

export const StockPosition = z.object({ sku: z.string() });

// One page of active products with their on-hand stock, by SKU.
export async function listStock(
  ctx: TenantContext,
  filter: { search?: string; category?: string; lowOnly: boolean; limit: number; after: string | null },
): Promise<{ items: StockItem[]; more: boolean; low_count: number }> {
  return forTenant(
    ctx,
    async (db) => {
      const { rows } = await db.query<StockItem>(
        `SELECT p.sku, p.name, p.unit, p.category, s.on_hand, p.reorder_point, p.reorder_qty,
                (s.on_hand <= p.reorder_point) AS low, sup.name AS preferred_supplier
           FROM products p
           JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
           LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.supplier_id = p.preferred_supplier_id
          WHERE p.org_id = $1 AND p.active
            AND ($2::text IS NULL OR p.name ILIKE $2 OR p.sku ILIKE $2)
            AND ($3::text IS NULL OR lower(p.category) = lower($3))
            AND (NOT $4::boolean OR s.on_hand <= p.reorder_point)
            AND ($5::text IS NULL OR p.sku > $5)
          ORDER BY p.sku
          LIMIT $6`,
        [ctx.orgId, containsPattern(filter.search), filter.category ?? null, filter.lowOnly, filter.after, filter.limit + 1],
      );
      // How many active products are low in all, whatever the page, so the
      // model can say "7 products need reordering" from the first page.
      const low = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM products p
           JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
          WHERE p.org_id = $1 AND p.active AND s.on_hand <= p.reorder_point`,
        [ctx.orgId],
      );
      return { items: rows.slice(0, filter.limit), more: rows.length > filter.limit, low_count: low.rows[0]!.n };
    },
    { readOnly: true },
  );
}

// One product by SKU: stock, what's on order, every supplier's price, and its
// last ten movements.
export async function getProduct(
  ctx: TenantContext,
  sku: string,
): Promise<{ ok: true; product: ProductDetail; suppliers: SupplierPrice[]; movements: Movement[] } | Refusal> {
  return forTenant(
    ctx,
    async (db) => {
      const found = await db.query<ProductDetail & { product_id: string; preferred_supplier_id: string | null }>(
        `SELECT p.product_id, p.preferred_supplier_id, p.sku, p.name, p.unit, p.category, s.on_hand,
                p.reorder_point, p.reorder_qty, (s.on_hand <= p.reorder_point) AS low,
                sup.name AS preferred_supplier, p.active,
                coalesce((SELECT sum(l.quantity_ordered - l.quantity_received)
                            FROM purchase_order_lines l
                            JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                           WHERE l.org_id = p.org_id AND l.product_id = p.product_id
                             AND o.status IN ('approved', 'sent', 'partially_received')), 0)::int AS on_order
           FROM products p
           JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
           LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.supplier_id = p.preferred_supplier_id
          WHERE p.org_id = $1 AND p.sku = $2`,
        [ctx.orgId, sku],
      );
      const row = found.rows[0];
      if (!row) return notFoundProduct(sku);
      const { product_id, preferred_supplier_id: _preferred, ...product } = row;
      const suppliers = await db.query<SupplierPrice>(
        `SELECT s.name AS supplier, sp.unit_cost::float8 AS unit_cost, sp.min_order_qty, sp.supplier_sku,
                s.lead_time_days, (s.supplier_id = p.preferred_supplier_id) IS TRUE AS preferred
           FROM supplier_products sp
           JOIN suppliers s ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
           JOIN products p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
          WHERE sp.org_id = $1 AND sp.product_id = $2 AND s.active
          ORDER BY sp.unit_cost, s.name`,
        [ctx.orgId, product_id],
      );
      const movements = await db.query<Movement & { po: number | null }>(
        `SELECT ${ISO("m.created_at")} AS at, m.reason, m.quantity, o.po_number AS po, m.note
           FROM stock_movements m
           LEFT JOIN purchase_orders o ON o.org_id = m.org_id AND o.po_id = m.po_id
          WHERE m.org_id = $1 AND m.product_id = $2
          ORDER BY m.created_at DESC, m.movement_id DESC
          LIMIT 10`,
        [ctx.orgId, product_id],
      );
      return {
        ok: true as const,
        product,
        suppliers: suppliers.rows,
        movements: movements.rows.map(({ po, ...m }) => ({ ...m, po_number: po === null ? null : poLabel(po) })),
      };
    },
    { readOnly: true },
  );
}

const notFoundProduct = (sku: string): Refusal => ({
  ok: false,
  message: `No product with SKU ${sku} in this company. Check the SKU with list_stock (search by name works too).`,
});

// --- Recording a movement ----------------------------------------------------------

export interface MovementResult {
  sku: string;
  name: string;
  unit: string;
  reason: MovementReason;
  // Signed, as stored: a sale of 3 is -3. Zero for a count that matched.
  quantity: number;
  on_hand_before: number;
  on_hand_after: number;
  low: boolean;
  reorder_point: number;
  replayed: boolean;
}

// Records one movement for one product. `quantity` means, by reason:
//   sale, damage   how many went out (positive; stored as negative)
//   return         how many came back (positive)
//   adjustment     the correction, signed (+5 found, -2 missing)
//   count          the level counted on the shelf (0 or more); the movement
//                  stored is the difference from what the records say
// Stock can't go below zero: the product row is locked FOR UPDATE first, so
// two sales of the last unit at the same moment queue here and the second is
// refused instead of both going through.
// Idempotent by requestId: the same key again returns the first result.
export async function recordMovement(
  ctx: TenantContext,
  input: { sku: string; reason: MovementReason; quantity: number; note?: string; requestId: string },
): Promise<({ ok: true } & MovementResult) | Refusal> {
  return forTenant(ctx, async (db) => {
    const product = await db.query<{ product_id: string; sku: string; name: string; unit: string; reorder_point: number }>(
      "SELECT product_id, sku, name, unit, reorder_point FROM products WHERE org_id = $1 AND sku = $2 FOR UPDATE",
      [ctx.orgId, input.sku],
    );
    const p = product.rows[0];
    if (!p) return notFoundProduct(input.sku);
    const onHand = await currentOnHand(db, ctx.orgId, p.product_id);

    // A retry of the same action: answer as the first call did.
    const earlier = await db.query<{ product_id: string; reason: string; quantity: number }>(
      "SELECT product_id, reason, quantity FROM stock_movements WHERE org_id = $1 AND request_id = $2",
      [ctx.orgId, input.requestId],
    );
    if (earlier.rows.length > 0) {
      const same = earlier.rows.find((m) => m.product_id === p.product_id && m.reason === input.reason);
      if (!same || earlier.rows.length > 1) {
        return { ok: false, message: `request_id ${input.requestId} was already used for a different action. Use a new request_id for each new action.` };
      }
      return {
        ok: true,
        sku: p.sku,
        name: p.name,
        unit: p.unit,
        reason: input.reason,
        quantity: same.quantity,
        on_hand_before: onHand - same.quantity,
        on_hand_after: onHand,
        low: onHand <= p.reorder_point,
        reorder_point: p.reorder_point,
        replayed: true,
      };
    }
    // A count of what's already recorded leaves no movement and no key, so
    // its retry lands here again and gives the same answer.

    let delta: number;
    switch (input.reason) {
      case "sale":
      case "damage":
        delta = -Math.abs(input.quantity);
        break;
      case "return":
        delta = Math.abs(input.quantity);
        break;
      case "adjustment":
        delta = input.quantity;
        break;
      case "count":
        if (input.quantity < 0) return { ok: false, message: "A count is the quantity on the shelf, so it can't be negative." };
        delta = input.quantity - onHand;
        break;
    }
    if (delta === 0 && input.reason !== "count") {
      return { ok: false, message: "quantity can't be 0: nothing would change." };
    }
    if (onHand + delta < 0) {
      return {
        ok: false,
        message: `Refused: that would leave ${onHand + delta} ${p.unit} of ${p.sku} on hand, and stock can't go below zero. The records show ${onHand}. If the shelf really has more, record a count first (reason count, with the quantity counted).`,
      };
    }
    if (delta !== 0) {
      await db.query(
        `INSERT INTO stock_movements (org_id, product_id, quantity, reason, note, created_by, request_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ctx.orgId, p.product_id, delta, input.reason, input.note ?? null, ctx.userId, input.requestId],
      );
      await db.query("UPDATE products SET updated_at = now() WHERE org_id = $1 AND product_id = $2", [ctx.orgId, p.product_id]);
    }
    const after = onHand + delta;
    return {
      ok: true,
      sku: p.sku,
      name: p.name,
      unit: p.unit,
      reason: input.reason,
      quantity: delta,
      on_hand_before: onHand,
      on_hand_after: after,
      low: after <= p.reorder_point,
      reorder_point: p.reorder_point,
      replayed: false,
    };
  });
}

async function currentOnHand(db: Db, orgId: string, productId: string): Promise<number> {
  const { rows } = await db.query<{ on_hand: number }>(
    "SELECT coalesce(sum(quantity), 0)::int AS on_hand FROM stock_movements WHERE org_id = $1 AND product_id = $2",
    [orgId, productId],
  );
  return rows[0]!.on_hand;
}

// --- Suppliers ---------------------------------------------------------------------

export const SupplierPosition = z.object({ name: z.string() });

export async function listSuppliers(
  ctx: TenantContext,
  filter: { search?: string; includeInactive: boolean; limit: number; after: string | null },
): Promise<{ suppliers: Supplier[]; more: boolean }> {
  return forTenant(
    ctx,
    async (db) => {
      const { rows } = await db.query<Supplier & { sort_key: string }>(
        `SELECT s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes, s.active, lower(s.name) AS sort_key,
                (SELECT count(*)::int FROM supplier_products sp WHERE sp.org_id = s.org_id AND sp.supplier_id = s.supplier_id) AS products_priced,
                (SELECT count(*)::int FROM purchase_orders o WHERE o.org_id = s.org_id AND o.supplier_id = s.supplier_id
                   AND ${PO_STATUS_SQL} IN ('awaiting_approval', 'approved', 'sent', 'partially_received')) AS open_orders
           FROM suppliers s
          WHERE s.org_id = $1
            AND ($2::boolean OR s.active)
            AND ($3::text IS NULL OR s.name ILIKE $3)
            AND ($4::text IS NULL OR lower(s.name) > $4)
          ORDER BY lower(s.name)
          LIMIT $5`,
        [ctx.orgId, filter.includeInactive, containsPattern(filter.search), filter.after, filter.limit + 1],
      );
      const page = rows.slice(0, filter.limit).map(({ sort_key: _key, ...s }) => s);
      return { suppliers: page, more: rows.length > filter.limit };
    },
    { readOnly: true },
  );
}

// The supplier's row by name, for the tools that act on one.
async function findSupplier(db: Db, orgId: string, name: string) {
  const { rows } = await db.query<{
    supplier_id: string;
    name: string;
    email: string | null;
    phone: string | null;
    lead_time_days: number | null;
    payment_terms: string | null;
    notes: string | null;
    active: boolean;
  }>(
    "SELECT supplier_id, name, email, phone, lead_time_days, payment_terms, notes, active FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, name.trim()],
  );
  return rows[0] ?? null;
}

export const notFoundSupplier = (name: string): Refusal => ({
  ok: false,
  message: `No supplier named ${JSON.stringify(name)} in this company. Check the name with list_suppliers.`,
});

export interface SupplierFields {
  email?: string | null;
  phone?: string | null;
  lead_time_days?: number | null;
  payment_terms?: string | null;
  notes?: string | null;
}

export async function addSupplier(ctx: TenantContext, input: { name: string } & SupplierFields): Promise<{ ok: true; supplier: Supplier } | Refusal> {
  return forTenant(ctx, async (db) => {
    if (await findSupplier(db, ctx.orgId, input.name)) {
      return { ok: false, message: `This company already has a supplier named ${JSON.stringify(input.name)}. To change it, use update_supplier.` };
    }
    await db.query(
      `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [ctx.orgId, input.name.trim(), input.email ?? null, input.phone ?? null, input.lead_time_days ?? null, input.payment_terms ?? null, input.notes ?? null, ctx.userId],
    );
    return { ok: true as const, supplier: (await supplierSummary(db, ctx.orgId, input.name))! };
  });
}

async function supplierSummary(db: Db, orgId: string, name: string): Promise<Supplier | null> {
  const { rows } = await db.query<Supplier>(
    `SELECT s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes, s.active,
            (SELECT count(*)::int FROM supplier_products sp WHERE sp.org_id = s.org_id AND sp.supplier_id = s.supplier_id) AS products_priced,
            (SELECT count(*)::int FROM purchase_orders o WHERE o.org_id = s.org_id AND o.supplier_id = s.supplier_id
               AND ${PO_STATUS_SQL} IN ('awaiting_approval', 'approved', 'sent', 'partially_received')) AS open_orders
       FROM suppliers s WHERE s.org_id = $1 AND lower(s.name) = lower($2)`,
    [orgId, name.trim()],
  );
  return rows[0] ?? null;
}

// The supplier as it is now, for update_supplier's before-and-after.
export async function getSupplier(ctx: TenantContext, name: string): Promise<Supplier | null> {
  return forTenant(ctx, (db) => supplierSummary(db, ctx.orgId, name), { readOnly: true });
}

export async function updateSupplier(
  ctx: TenantContext,
  name: string,
  change: SupplierFields & { new_name?: string; active?: boolean },
): Promise<{ ok: true; supplier: Supplier } | Refusal> {
  return forTenant(ctx, async (db) => {
    const s = await findSupplier(db, ctx.orgId, name);
    if (!s) return notFoundSupplier(name);
    if (change.new_name && change.new_name.trim().toLowerCase() !== s.name.toLowerCase() && (await findSupplier(db, ctx.orgId, change.new_name))) {
      return { ok: false, message: `This company already has a supplier named ${JSON.stringify(change.new_name)}.` };
    }
    // undefined: leave as it is. null: clear it (only for the optional fields).
    const pick = <K extends keyof typeof s>(key: K, value: (typeof s)[K] | undefined) => (value === undefined ? s[key] : value);
    await db.query(
      `UPDATE suppliers SET name = $3, email = $4, phone = $5, lead_time_days = $6, payment_terms = $7, notes = $8, active = $9, updated_at = now()
        WHERE org_id = $1 AND supplier_id = $2`,
      [
        ctx.orgId,
        s.supplier_id,
        change.new_name?.trim() ?? s.name,
        pick("email", change.email),
        pick("phone", change.phone),
        pick("lead_time_days", change.lead_time_days),
        pick("payment_terms", change.payment_terms),
        pick("notes", change.notes),
        pick("active", change.active),
      ],
    );
    return { ok: true as const, supplier: (await supplierSummary(db, ctx.orgId, change.new_name ?? s.name))! };
  });
}

// --- Products ----------------------------------------------------------------------

export interface ProductFields {
  name?: string;
  unit?: string;
  category?: string | null;
  reorder_point?: number;
  reorder_qty?: number;
  // A supplier's name; null clears it.
  preferred_supplier?: string | null;
  active?: boolean;
}

export async function addProduct(
  ctx: TenantContext,
  input: { sku: string; name: string } & Omit<ProductFields, "name" | "active">,
): Promise<{ ok: true; product: ProductDetail } | Refusal> {
  return forTenant(ctx, async (db) => {
    const existing = await db.query("SELECT 1 FROM products WHERE org_id = $1 AND sku = $2", [ctx.orgId, input.sku]);
    if (existing.rows.length > 0) {
      return { ok: false, message: `This company already has a product with SKU ${input.sku}. To change it, use update_product.` };
    }
    let supplierId: string | null = null;
    if (input.preferred_supplier) {
      const s = await findSupplier(db, ctx.orgId, input.preferred_supplier);
      if (!s) return notFoundSupplier(input.preferred_supplier);
      supplierId = s.supplier_id;
    }
    await db.query(
      `INSERT INTO products (org_id, sku, name, unit, category, reorder_point, reorder_qty, preferred_supplier_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [ctx.orgId, input.sku, input.name.trim(), input.unit?.trim() ?? "each", input.category?.trim() ?? null, input.reorder_point ?? 0, input.reorder_qty ?? 1, supplierId, ctx.userId],
    );
    return { ok: true as const, product: (await productSummary(db, ctx.orgId, input.sku))! };
  });
}

async function productSummary(db: Db, orgId: string, sku: string): Promise<ProductDetail | null> {
  const { rows } = await db.query<ProductDetail>(
    `SELECT p.sku, p.name, p.unit, p.category, s.on_hand, p.reorder_point, p.reorder_qty,
            (s.on_hand <= p.reorder_point) AS low, sup.name AS preferred_supplier, p.active,
            coalesce((SELECT sum(l.quantity_ordered - l.quantity_received)
                        FROM purchase_order_lines l
                        JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                       WHERE l.org_id = p.org_id AND l.product_id = p.product_id
                         AND o.status IN ('approved', 'sent', 'partially_received')), 0)::int AS on_order
       FROM products p
       JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.product_id
       LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.supplier_id = p.preferred_supplier_id
      WHERE p.org_id = $1 AND p.sku = $2`,
    [orgId, sku],
  );
  return rows[0] ?? null;
}

// The product as it is now, for update_product's before-and-after.
export async function getProductSummary(ctx: TenantContext, sku: string): Promise<ProductDetail | null> {
  return forTenant(ctx, (db) => productSummary(db, ctx.orgId, sku), { readOnly: true });
}

export async function updateProduct(ctx: TenantContext, sku: string, change: ProductFields): Promise<{ ok: true; product: ProductDetail } | Refusal> {
  return forTenant(ctx, async (db) => {
    const found = await db.query<{
      product_id: string;
      name: string;
      unit: string;
      category: string | null;
      reorder_point: number;
      reorder_qty: number;
      preferred_supplier_id: string | null;
      active: boolean;
    }>(
      "SELECT product_id, name, unit, category, reorder_point, reorder_qty, preferred_supplier_id, active FROM products WHERE org_id = $1 AND sku = $2 FOR UPDATE",
      [ctx.orgId, sku],
    );
    const p = found.rows[0];
    if (!p) return notFoundProduct(sku);
    let supplierId = p.preferred_supplier_id;
    if (change.preferred_supplier === null) supplierId = null;
    else if (change.preferred_supplier !== undefined) {
      const s = await findSupplier(db, ctx.orgId, change.preferred_supplier);
      if (!s) return notFoundSupplier(change.preferred_supplier);
      supplierId = s.supplier_id;
    }
    await db.query(
      `UPDATE products SET name = $3, unit = $4, category = $5, reorder_point = $6, reorder_qty = $7,
              preferred_supplier_id = $8, active = $9, updated_at = now()
        WHERE org_id = $1 AND product_id = $2`,
      [
        ctx.orgId,
        p.product_id,
        change.name?.trim() ?? p.name,
        change.unit?.trim() ?? p.unit,
        change.category === undefined ? p.category : (change.category?.trim() ?? null),
        change.reorder_point ?? p.reorder_point,
        change.reorder_qty ?? p.reorder_qty,
        supplierId,
        change.active ?? p.active,
      ],
    );
    return { ok: true as const, product: (await productSummary(db, ctx.orgId, sku))! };
  });
}

// --- Supplier prices ---------------------------------------------------------------

export interface PriceResult {
  supplier: string;
  sku: string;
  name: string;
  unit_cost: number;
  min_order_qty: number;
  supplier_sku: string | null;
  currency: string | null;
  // The price it replaced, or null for a new one.
  previous: { unit_cost: number; min_order_qty: number; supplier_sku: string | null } | null;
}

// The price a supplier charges now for a product, or null. For
// set_supplier_price's confirmation, which is asked only when a price would
// be replaced.
export async function getSupplierPrice(
  ctx: TenantContext,
  supplier: string,
  sku: string,
): Promise<{ ok: true; supplier: string; name: string; current: PriceResult["previous"] } | Refusal> {
  return forTenant(
    ctx,
    async (db) => {
      const s = await findSupplier(db, ctx.orgId, supplier);
      if (!s) return notFoundSupplier(supplier);
      const p = await db.query<{ product_id: string; name: string }>("SELECT product_id, name FROM products WHERE org_id = $1 AND sku = $2", [ctx.orgId, sku]);
      if (!p.rows[0]) return notFoundProduct(sku);
      const price = await db.query<{ unit_cost: number; min_order_qty: number; supplier_sku: string | null }>(
        "SELECT unit_cost::float8 AS unit_cost, min_order_qty, supplier_sku FROM supplier_products WHERE org_id = $1 AND supplier_id = $2 AND product_id = $3",
        [ctx.orgId, s.supplier_id, p.rows[0].product_id],
      );
      return { ok: true as const, supplier: s.name, name: p.rows[0].name, current: price.rows[0] ?? null };
    },
    { readOnly: true },
  );
}

// Adds or replaces one supplier's price for one product.
export async function setSupplierPrice(
  ctx: TenantContext,
  input: { supplier: string; sku: string; unit_cost: number; min_order_qty: number; supplier_sku?: string | null },
): Promise<({ ok: true } & PriceResult) | Refusal> {
  return forTenant(ctx, async (db) => {
    const s = await findSupplier(db, ctx.orgId, input.supplier);
    if (!s) return notFoundSupplier(input.supplier);
    if (!s.active) return { ok: false, message: `The supplier ${JSON.stringify(s.name)} is inactive. A manager can reactivate it with update_supplier first.` };
    const p = await db.query<{ product_id: string; name: string }>("SELECT product_id, name FROM products WHERE org_id = $1 AND sku = $2", [ctx.orgId, input.sku]);
    const product = p.rows[0];
    if (!product) return notFoundProduct(input.sku);
    const before = await db.query<{ unit_cost: number; min_order_qty: number; supplier_sku: string | null }>(
      "SELECT unit_cost::float8 AS unit_cost, min_order_qty, supplier_sku FROM supplier_products WHERE org_id = $1 AND supplier_id = $2 AND product_id = $3 FOR UPDATE",
      [ctx.orgId, s.supplier_id, product.product_id],
    );
    const previous = before.rows[0] ?? null;
    const supplierSku = input.supplier_sku === undefined ? (previous?.supplier_sku ?? null) : input.supplier_sku;
    await db.query(
      `INSERT INTO supplier_products (org_id, supplier_id, product_id, supplier_sku, unit_cost, min_order_qty, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (org_id, supplier_id, product_id) DO UPDATE
         SET supplier_sku = EXCLUDED.supplier_sku, unit_cost = EXCLUDED.unit_cost,
             min_order_qty = EXCLUDED.min_order_qty, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [ctx.orgId, s.supplier_id, product.product_id, supplierSku, input.unit_cost, input.min_order_qty, ctx.userId],
    );
    const settings = await readSettings(db, ctx.orgId);
    return {
      ok: true as const,
      supplier: s.name,
      sku: input.sku,
      name: product.name,
      unit_cost: input.unit_cost,
      min_order_qty: input.min_order_qty,
      supplier_sku: supplierSku,
      currency: settings?.currency ?? null,
      previous,
    };
  });
}
