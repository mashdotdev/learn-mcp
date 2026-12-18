// CSV IMPORTS: a supplier's price list, or a stock count (NOTES.md sections 3
// and 7).
//
// The design first queued these (step 12's Queues pattern). Building it
// showed a queue wasn't needed: the file reaches the server as a tool
// argument the model writes out, which caps it at CSV_LIMITS (500 rows,
// 50 KB), and that many rows are checked and written in one transaction in
// milliseconds. So an import is one call, with no background work:
//
//   1. Every row is checked: a fixed reason for each bad one, never a value
//      from the file (the reasons reach the model, which must not be handed
//      someone's CSV text to act on).
//   2. The good rows are written, and the import's record (imports) with
//      them, in ONE transaction: either all of that is saved or none of it,
//      so an import is never half done.
//   3. Idempotent by request_id: a retry with the same key and the same file
//      gets the first call's answer and writes nothing; the same key with a
//      different file, or for another kind of action, is refused.
//
// A price list adds or replaces this supplier's price for each product. A
// stock count sets each product's stock to the quantity counted, recorded as
// a "count" movement of the difference (stock_movements stays append-only),
// with every counted product locked first, so a sale at the same moment
// queues instead of being lost.
//
// Who may import (managers) and the plan's import rows are checked by the
// tool (src/index.ts), on this very request, before anything is written.
import { z } from "zod";
import type { CsvRow, ImportKind } from "./csv";
import { type Db, forTenant } from "./db";
import type { Refusal } from "./inventory";
import type { TenantContext } from "./tenant";

const MAX_QUANTITY = 1_000_000;

// Fixed sentences, exported for the tests.
export const IMPORT_REASONS = {
  columns: "The row doesn't have exactly one value per column.",
  sku: "sku isn't a SKU: letters, digits, dots, dashes or underscores, at most 40 characters.",
  duplicate: "This SKU appears more than once in the file; only its first row was used.",
  noProduct: "No product in the company has this SKU.",
  unitCost: "unit_cost isn't a plain number like 9.80, with at most 2 decimals.",
  minOrder: `min_order_qty isn't a whole number from 1 to ${MAX_QUANTITY}.`,
  supplierSku: "supplier_sku is longer than 40 characters.",
  counted: `counted isn't a whole number from 0 to ${MAX_QUANTITY}.`,
} as const;

export interface ImportFailure {
  reason: string;
  count: number;
  // Row numbers as short text: "2-4, 9". Row 1 is the first row after the header.
  rows: string;
}

export interface ImportResult {
  kind: ImportKind;
  total_rows: number;
  // Rows that changed a price or a stock level.
  changed_rows: number;
  // Rows that matched what was already stored, so nothing was written.
  unchanged_rows: number;
  failed_rows: number;
  failures: ImportFailure[];
  // True if this request_id was already used for this file: nothing was written now.
  replayed: boolean;
}

// Row numbers as short text: [2,3,4,9] -> "2-4, 9". `numbers` is in order.
export function rowRanges(numbers: number[], maxRanges = 20): string {
  const ranges: { from: number; to: number }[] = [];
  for (const n of numbers) {
    const last = ranges.at(-1);
    if (last && n === last.to + 1) last.to = n;
    else ranges.push({ from: n, to: n });
  }
  const shown = ranges.slice(0, maxRanges);
  const left = numbers.length - shown.reduce((sum, r) => sum + r.to - r.from + 1, 0);
  const text = shown.map((r) => (r.from === r.to ? `${r.from}` : `${r.from}-${r.to}`)).join(", ");
  return left > 0 ? `${text} and ${left} more` : text;
}

// Most common reason first.
function summarize(failed: { row: number; reason: string }[]): ImportFailure[] {
  const byReason = new Map<string, number[]>();
  for (const f of failed) byReason.set(f.reason, [...(byReason.get(f.reason) ?? []), f.row]);
  return [...byReason.entries()]
    .map(([reason, rows]) => ({ reason, count: rows.length, rows: rowRanges(rows.sort((a, b) => a - b)) }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

async function hashRows(rows: CsvRow[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(rows)));
  return Buffer.from(digest).toString("hex");
}

// --- Checking rows ---------------------------------------------------------------

const SKU = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const MONEY = /^[0-9]{1,10}(\.[0-9]{1,2})?$/; // fits numeric(12,2)
const WHOLE = /^[0-9]{1,7}$/;

type Failed = { row: number; reason: string };
type PriceRow = { row: number; sku: string; unitCost: string; minOrder: number | null; supplierSku: string | null | undefined };
type CountRow = { row: number; sku: string; counted: number };

// Shared first checks: the right number of values, a SKU, and each SKU once.
function checkSkus(rows: CsvRow[]): { ok: { row: number; sku: string; values: Record<string, string> }[]; failed: Failed[] } {
  const ok: { row: number; sku: string; values: Record<string, string> }[] = [];
  const failed: Failed[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if ("problem" in r) {
      failed.push({ row: r.row, reason: IMPORT_REASONS.columns });
      continue;
    }
    const sku = r.values.sku!.toUpperCase();
    if (!SKU.test(sku)) failed.push({ row: r.row, reason: IMPORT_REASONS.sku });
    else if (seen.has(sku)) failed.push({ row: r.row, reason: IMPORT_REASONS.duplicate });
    else {
      seen.add(sku);
      ok.push({ row: r.row, sku, values: r.values });
    }
  }
  return { ok, failed };
}

function checkPriceRows(rows: CsvRow[]): { valid: PriceRow[]; failed: Failed[] } {
  const { ok, failed } = checkSkus(rows);
  const valid: PriceRow[] = [];
  for (const { row, sku, values } of ok) {
    if (!MONEY.test(values.unit_cost!)) {
      failed.push({ row, reason: IMPORT_REASONS.unitCost });
      continue;
    }
    let minOrder: number | null = null;
    if (values.min_order_qty !== undefined && values.min_order_qty !== "") {
      minOrder = WHOLE.test(values.min_order_qty) ? Number(values.min_order_qty) : 0;
      if (minOrder < 1 || minOrder > MAX_QUANTITY) {
        failed.push({ row, reason: IMPORT_REASONS.minOrder });
        continue;
      }
    }
    // Absent column: keep what is stored. Present but empty: clear it.
    const supplierSku = values.supplier_sku === undefined ? undefined : values.supplier_sku === "" ? null : values.supplier_sku;
    if (supplierSku && supplierSku.length > 40) {
      failed.push({ row, reason: IMPORT_REASONS.supplierSku });
      continue;
    }
    valid.push({ row, sku, unitCost: values.unit_cost!, minOrder, supplierSku });
  }
  return { valid, failed };
}

function checkCountRows(rows: CsvRow[]): { valid: CountRow[]; failed: Failed[] } {
  const { ok, failed } = checkSkus(rows);
  const valid: CountRow[] = [];
  for (const { row, sku, values } of ok) {
    const counted = WHOLE.test(values.counted!) ? Number(values.counted) : -1;
    if (counted < 0 || counted > MAX_QUANTITY) failed.push({ row, reason: IMPORT_REASONS.counted });
    else valid.push({ row, sku, counted });
  }
  return { valid, failed };
}

// --- Running an import --------------------------------------------------------------

export const ImportRecord = z.object({
  kind: z.enum(["price_list", "stock_count"]),
  supplier_id: z.string().nullable(),
  file_hash: z.string(),
  total_rows: z.number().int(),
  changed_rows: z.number().int(),
  unchanged_rows: z.number().int(),
  failed_rows: z.number().int(),
  failures: z.array(z.object({ reason: z.string(), count: z.number().int(), rows: z.string() })),
});

export async function runImport(
  ctx: TenantContext,
  input: { kind: ImportKind; supplier?: string; rows: CsvRow[]; requestId: string },
): Promise<({ ok: true; supplier: string | null } & ImportResult) | Refusal> {
  const fileHash = await hashRows(input.rows);
  return forTenant(ctx, async (db) => {
    // One import at a time per company, for this transaction: a retry that
    // arrives while the first call is still writing waits here, then finds
    // the first call's record below instead of writing twice.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 21))", [`imports:${ctx.orgId}`]);

    let supplier: { supplier_id: string; name: string } | null = null;
    if (input.kind === "price_list") {
      const found = await db.query<{ supplier_id: string; name: string }>(
        "SELECT supplier_id, name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
        [ctx.orgId, (input.supplier ?? "").trim()],
      );
      supplier = found.rows[0] ?? null;
      if (!supplier) {
        return { ok: false, message: `No supplier named ${JSON.stringify(input.supplier ?? "")} in this company, so nothing was imported. Check the name with list_suppliers, or add the supplier with add_supplier first.` };
      }
    }

    // A retry of the same import: answer as the first call did.
    const earlier = await db.query<z.infer<typeof ImportRecord>>(
      `SELECT kind, supplier_id::text AS supplier_id, file_hash, total_rows, changed_rows, unchanged_rows, failed_rows, failures
         FROM imports WHERE org_id = $1 AND request_id = $2`,
      [ctx.orgId, input.requestId],
    );
    const before = earlier.rows[0];
    if (before) {
      if (before.kind !== input.kind || before.file_hash !== fileHash || before.supplier_id !== (supplier?.supplier_id ?? null)) {
        return { ok: false, message: `request_id ${input.requestId} was already used for a different import. Use a new request_id for each new file.` };
      }
      const { file_hash: _h, supplier_id: _s, ...result } = ImportRecord.parse(before);
      return { ok: true as const, supplier: supplier?.name ?? null, ...result, replayed: true };
    }
    // The same key used by record_stock_movement or receive_delivery.
    const used = await db.query("SELECT 1 FROM stock_movements WHERE org_id = $1 AND request_id = $2 LIMIT 1", [ctx.orgId, input.requestId]);
    if (used.rows.length > 0) {
      return { ok: false, message: `request_id ${input.requestId} was already used for a different action. Use a new request_id for each new file.` };
    }

    const result =
      input.kind === "price_list"
        ? await importPrices(db, ctx, supplier!.supplier_id, input.rows)
        : await importCount(db, ctx, input.rows);
    const record = await db.query<{ import_id: string }>(
      `INSERT INTO imports (org_id, kind, supplier_id, request_id, file_hash, total_rows, changed_rows, unchanged_rows, failed_rows, failures, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
       RETURNING import_id`,
      [
        ctx.orgId,
        input.kind,
        supplier?.supplier_id ?? null,
        input.requestId,
        fileHash,
        input.rows.length,
        result.changed,
        result.unchanged,
        result.failed.length,
        JSON.stringify(summarize(result.failed)),
        ctx.userId,
      ],
    );
    await result.write(record.rows[0]!.import_id, input.requestId);
    return {
      ok: true as const,
      supplier: supplier?.name ?? null,
      kind: input.kind,
      total_rows: input.rows.length,
      changed_rows: result.changed,
      unchanged_rows: result.unchanged,
      failed_rows: result.failed.length,
      failures: summarize(result.failed),
      replayed: false,
    };
  });
}

// What an import found, and the writes to make once its record exists (a
// count's movements point at the record).
interface Planned {
  changed: number;
  unchanged: number;
  failed: Failed[];
  write: (importId: string, requestId: string) => Promise<void>;
}

async function importPrices(db: Db, ctx: TenantContext, supplierId: string, rows: CsvRow[]): Promise<Planned> {
  const { valid, failed } = checkPriceRows(rows);
  // Each product, and this supplier's current price for it. Only this
  // company's products can be found.
  const found = await db.query<{ sku: string; product_id: string; unit_cost: string | null; min_order_qty: number | null; supplier_sku: string | null }>(
    `SELECT p.sku, p.product_id, sp.unit_cost::text AS unit_cost, sp.min_order_qty, sp.supplier_sku
       FROM products p
       LEFT JOIN supplier_products sp ON sp.org_id = p.org_id AND sp.product_id = p.product_id AND sp.supplier_id = $3
      WHERE p.org_id = $1 AND p.sku = ANY($2::text[])`,
    [ctx.orgId, valid.map((r) => r.sku), supplierId],
  );
  const bySku = new Map(found.rows.map((r) => [r.sku, r]));
  const changes: { productId: string; unitCost: string; minOrder: number; supplierSku: string | null }[] = [];
  let unchanged = 0;
  for (const r of valid) {
    const now = bySku.get(r.sku);
    if (!now) {
      failed.push({ row: r.row, reason: IMPORT_REASONS.noProduct });
      continue;
    }
    const next = {
      productId: now.product_id,
      unitCost: r.unitCost,
      minOrder: r.minOrder ?? now.min_order_qty ?? 1,
      supplierSku: r.supplierSku === undefined ? now.supplier_sku : r.supplierSku,
    };
    const same =
      now.unit_cost !== null && Number(now.unit_cost) === Number(next.unitCost) && now.min_order_qty === next.minOrder && now.supplier_sku === next.supplierSku;
    if (same) unchanged++;
    else changes.push(next);
  }
  return {
    changed: changes.length,
    unchanged,
    failed,
    write: async () => {
      if (changes.length === 0) return;
      // All rows in one statement, not one round trip each.
      await db.query(
        `INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost, min_order_qty, supplier_sku, updated_by)
         SELECT $1, $2, c.product_id, c.unit_cost, c.min_order_qty, c.supplier_sku, $7
           FROM unnest($3::bigint[], $4::numeric[], $5::int[], $6::text[]) AS c(product_id, unit_cost, min_order_qty, supplier_sku)
         ON CONFLICT (org_id, supplier_id, product_id) DO UPDATE
           SET unit_cost = excluded.unit_cost, min_order_qty = excluded.min_order_qty,
               supplier_sku = excluded.supplier_sku, updated_by = excluded.updated_by, updated_at = now()`,
        [
          ctx.orgId,
          supplierId,
          changes.map((c) => c.productId),
          changes.map((c) => c.unitCost),
          changes.map((c) => c.minOrder),
          changes.map((c) => c.supplierSku),
          ctx.userId,
        ],
      );
    },
  };
}

async function importCount(db: Db, ctx: TenantContext, rows: CsvRow[]): Promise<Planned> {
  const { valid, failed } = checkCountRows(rows);
  // Lock every counted product first, in one order (by ID), so a sale or
  // another count at the same moment waits, and two imports can't deadlock.
  const locked = await db.query<{ sku: string; product_id: string }>(
    `SELECT sku, product_id FROM products WHERE org_id = $1 AND sku = ANY($2::text[]) ORDER BY product_id FOR UPDATE`,
    [ctx.orgId, valid.map((r) => r.sku)],
  );
  const bySku = new Map(locked.rows.map((r) => [r.sku, r.product_id]));
  // Read after the locks, so these are the levels the counts replace.
  const levels = await db.query<{ product_id: string; on_hand: number }>(
    "SELECT product_id, on_hand FROM stock_on_hand WHERE org_id = $1 AND product_id = ANY($2::bigint[])",
    [ctx.orgId, [...bySku.values()]],
  );
  const onHand = new Map(levels.rows.map((r) => [r.product_id, r.on_hand]));
  const moves: { productId: string; delta: number }[] = [];
  let unchanged = 0;
  for (const r of valid) {
    const productId = bySku.get(r.sku);
    if (productId === undefined) {
      failed.push({ row: r.row, reason: IMPORT_REASONS.noProduct });
      continue;
    }
    const delta = r.counted - (onHand.get(productId) ?? 0);
    if (delta === 0) unchanged++;
    else moves.push({ productId, delta });
  }
  return {
    changed: moves.length,
    unchanged,
    failed,
    // The movements carry the import's request_id, so a later
    // record_stock_movement with the same key is refused as a different action.
    write: async (importId, requestId) => {
      if (moves.length === 0) return;
      await db.query(
        `INSERT INTO stock_movements (org_id, product_id, quantity, reason, import_id, note, created_by, request_id)
         SELECT $1, m.product_id, m.delta, 'count', $4, 'Stock count import', $5, $6
           FROM unnest($2::bigint[], $3::int[]) AS m(product_id, delta)`,
        [ctx.orgId, moves.map((m) => m.productId), moves.map((m) => m.delta), importId, ctx.userId, requestId],
      );
      await db.query("UPDATE products SET updated_at = now() WHERE org_id = $1 AND product_id = ANY($2::bigint[])", [ctx.orgId, moves.map((m) => m.productId)]);
    },
  };
}

