// Two sample companies' inventory, for demos, the tests and the evals:
// Harbor Hardware (a hardware shop) and Green Basket Grocers (a small grocer).
//
// seedSampleCompany() writes one of them into a company that already exists
// in the auth database (you sign up first; see scripts/seed-sample-company.ts).
// The data is the same for every company that gets it, and every row carries
// that company's org_id, so two companies seeded with the same sample still
// share nothing: each has its own PO-0001, its own HH-SCR-35 and so on.
//
// It runs as the database owner, in the caller's transaction, so it writes
// rows the connector can't (a received order with its dates in the past). It
// is idempotent: a company that already has products is left alone, so a
// second run can't double the stock.
//
// Dates are relative to now (an order "sent 14 days ago"), so the overdue and
// on-time orders stay that way whenever the seed runs.
//
// Kept free of Node and Workers APIs: the seed script (Node) and the tests
// (the Workers runtime) both import it.

export interface Queryable {
  // The pg Client's query, as much of it as the seed needs.
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export type SampleKey = "harbor" | "green";

interface SampleCompany {
  name: string;
  settings: { currency: string; approval_threshold: number; default_lead_time_days: number };
  suppliers: { name: string; email: string; phone: string; lead_time_days: number | null; payment_terms: string; notes: string | null }[];
  // supplier: the preferred supplier's name; opening: the first stock count,
  // 30 days ago.
  products: { sku: string; name: string; unit: string; category: string; reorder_point: number; reorder_qty: number; supplier: string; opening: number }[];
  prices: { supplier: string; sku: string; unit_cost: number; min_order_qty: number; supplier_sku?: string }[];
  sales: { sku: string; quantity: number; daysAgo: number }[];
  // received: delivered in full; sent: with the supplier (overdue if
  // sentDaysAgo is more than its lead time); awaiting_approval: at or above
  // the threshold, waiting for a manager.
  orders: { supplier: string; status: "received" | "sent" | "awaiting_approval"; createdDaysAgo: number; lines: { sku: string; quantity: number }[]; note?: string }[];
}

export const SAMPLES: Record<SampleKey, SampleCompany> = {
  harbor: {
    name: "Harbor Hardware",
    settings: { currency: "USD", approval_threshold: 1000, default_lead_time_days: 7 },
    suppliers: [
      { name: "Coastal Fasteners Ltd", email: "orders@coastal-fasteners.example", phone: "+1 555 0101", lead_time_days: 5, payment_terms: "Net 30", notes: "Free delivery on orders over 300 USD." },
      { name: "Brightline Electrical Supply", email: "sales@brightline.example", phone: "+1 555 0144", lead_time_days: 10, payment_terms: "Net 45", notes: null },
      { name: "Ridge Tools Co", email: "trade@ridgetools.example", phone: "+1 555 0177", lead_time_days: null, payment_terms: "Net 30", notes: "Ask for Dana for trade pricing." },
    ],
    products: [
      { sku: "HH-SCR-35", name: "Wood screws 3.5 x 35 mm (box of 200)", unit: "box", category: "Fasteners", reorder_point: 20, reorder_qty: 50, supplier: "Coastal Fasteners Ltd", opening: 30 },
      { sku: "HH-NAIL-50", name: "Galvanised nails 50 mm (1 kg)", unit: "bag", category: "Fasteners", reorder_point: 15, reorder_qty: 40, supplier: "Coastal Fasteners Ltd", opening: 10 },
      { sku: "HH-ANC-8", name: "Wall anchors 8 mm (pack of 50)", unit: "pack", category: "Fasteners", reorder_point: 10, reorder_qty: 30, supplier: "Coastal Fasteners Ltd", opening: 14 },
      { sku: "HH-BLT-M10", name: "Hex bolts M10 x 60 (pack of 10)", unit: "pack", category: "Fasteners", reorder_point: 12, reorder_qty: 24, supplier: "Coastal Fasteners Ltd", opening: 40 },
      { sku: "HH-LED-9W", name: "LED bulb 9 W E27 warm white", unit: "each", category: "Electrical", reorder_point: 40, reorder_qty: 100, supplier: "Brightline Electrical Supply", opening: 70 },
      { sku: "HH-EXT-4", name: "Extension lead 4-way 2 m", unit: "each", category: "Electrical", reorder_point: 8, reorder_qty: 20, supplier: "Brightline Electrical Supply", opening: 9 },
      { sku: "HH-TAPE-19", name: "PVC insulating tape 19 mm", unit: "roll", category: "Electrical", reorder_point: 25, reorder_qty: 60, supplier: "Brightline Electrical Supply", opening: 70 },
      { sku: "HH-HAM-16", name: "Claw hammer 16 oz", unit: "each", category: "Tools", reorder_point: 5, reorder_qty: 12, supplier: "Ridge Tools Co", opening: 14 },
      { sku: "HH-TMS-5", name: "Tape measure 5 m", unit: "each", category: "Tools", reorder_point: 6, reorder_qty: 18, supplier: "Ridge Tools Co", opening: 8 },
      { sku: "HH-DRL-SET", name: "HSS drill bit set (19 pieces)", unit: "set", category: "Tools", reorder_point: 4, reorder_qty: 10, supplier: "Ridge Tools Co", opening: 11 },
    ],
    prices: [
      { supplier: "Coastal Fasteners Ltd", sku: "HH-SCR-35", unit_cost: 6.4, min_order_qty: 10, supplier_sku: "CF-WS35-200" },
      { supplier: "Coastal Fasteners Ltd", sku: "HH-NAIL-50", unit_cost: 4.1, min_order_qty: 10, supplier_sku: "CF-GN50-1K" },
      { supplier: "Coastal Fasteners Ltd", sku: "HH-ANC-8", unit_cost: 3.25, min_order_qty: 10 },
      { supplier: "Coastal Fasteners Ltd", sku: "HH-BLT-M10", unit_cost: 5.8, min_order_qty: 6 },
      { supplier: "Brightline Electrical Supply", sku: "HH-LED-9W", unit_cost: 1.95, min_order_qty: 50 },
      { supplier: "Brightline Electrical Supply", sku: "HH-EXT-4", unit_cost: 7.5, min_order_qty: 10 },
      { supplier: "Brightline Electrical Supply", sku: "HH-TAPE-19", unit_cost: 0.85, min_order_qty: 20 },
      { supplier: "Ridge Tools Co", sku: "HH-HAM-16", unit_cost: 11.2, min_order_qty: 6 },
      { supplier: "Ridge Tools Co", sku: "HH-TMS-5", unit_cost: 4.6, min_order_qty: 6 },
      { supplier: "Ridge Tools Co", sku: "HH-DRL-SET", unit_cost: 9.9, min_order_qty: 5 },
      // A second source for screws, dearer but with a smaller minimum.
      { supplier: "Ridge Tools Co", sku: "HH-SCR-35", unit_cost: 6.9, min_order_qty: 5 },
    ],
    sales: [
      { sku: "HH-SCR-35", quantity: 22, daysAgo: 12 },
      { sku: "HH-SCR-35", quantity: 14, daysAgo: 4 },
      { sku: "HH-NAIL-50", quantity: 18, daysAgo: 9 },
      { sku: "HH-NAIL-50", quantity: 12, daysAgo: 2 },
      { sku: "HH-ANC-8", quantity: 6, daysAgo: 6 },
      { sku: "HH-LED-9W", quantity: 36, daysAgo: 8 },
      { sku: "HH-EXT-4", quantity: 4, daysAgo: 3 },
      { sku: "HH-TAPE-19", quantity: 11, daysAgo: 5 },
      { sku: "HH-HAM-16", quantity: 3, daysAgo: 7 },
      { sku: "HH-TMS-5", quantity: 4, daysAgo: 1 },
    ],
    orders: [
      { supplier: "Coastal Fasteners Ltd", status: "received", createdDaysAgo: 20, lines: [{ sku: "HH-SCR-35", quantity: 50 }, { sku: "HH-NAIL-50", quantity: 40 }] },
      { supplier: "Brightline Electrical Supply", status: "sent", createdDaysAgo: 14, lines: [{ sku: "HH-LED-9W", quantity: 100 }] },
      { supplier: "Ridge Tools Co", status: "awaiting_approval", createdDaysAgo: 1, lines: [{ sku: "HH-HAM-16", quantity: 60 }, { sku: "HH-DRL-SET", quantity: 40 }], note: "Stock up before the spring DIY season." },
      { supplier: "Coastal Fasteners Ltd", status: "sent", createdDaysAgo: 2, lines: [{ sku: "HH-ANC-8", quantity: 30 }] },
    ],
  },
  green: {
    name: "Green Basket Grocers",
    settings: { currency: "USD", approval_threshold: 500, default_lead_time_days: 3 },
    suppliers: [
      { name: "Valley Fresh Produce", email: "orders@valleyfresh.example", phone: "+1 555 0202", lead_time_days: 1, payment_terms: "Net 7", notes: "Order by 2 pm for next-day delivery." },
      { name: "Mill Street Dry Goods", email: "accounts@millstreet.example", phone: "+1 555 0233", lead_time_days: 4, payment_terms: "Net 30", notes: null },
      { name: "Northern Dairy Co-op", email: "dispatch@northerndairy.example", phone: "+1 555 0266", lead_time_days: 2, payment_terms: "Net 14", notes: "Chilled delivery only before 9 am." },
    ],
    products: [
      { sku: "GB-APL-GAL", name: "Gala apples (1 kg bag)", unit: "bag", category: "Produce", reorder_point: 30, reorder_qty: 80, supplier: "Valley Fresh Produce", opening: 30 },
      { sku: "GB-BAN-KG", name: "Bananas (per kg)", unit: "kg", category: "Produce", reorder_point: 40, reorder_qty: 100, supplier: "Valley Fresh Produce", opening: 25 },
      { sku: "GB-TOM-VINE", name: "Vine tomatoes (500 g)", unit: "pack", category: "Produce", reorder_point: 25, reorder_qty: 60, supplier: "Valley Fresh Produce", opening: 50 },
      { sku: "GB-RICE-5", name: "Basmati rice 5 kg", unit: "bag", category: "Dry goods", reorder_point: 12, reorder_qty: 30, supplier: "Mill Street Dry Goods", opening: 20 },
      { sku: "GB-OATS-1", name: "Rolled oats 1 kg", unit: "bag", category: "Dry goods", reorder_point: 15, reorder_qty: 40, supplier: "Mill Street Dry Goods", opening: 18 },
      { sku: "GB-OIL-1L", name: "Sunflower oil 1 L", unit: "bottle", category: "Dry goods", reorder_point: 20, reorder_qty: 48, supplier: "Mill Street Dry Goods", opening: 36 },
      { sku: "GB-MILK-2L", name: "Whole milk 2 L", unit: "bottle", category: "Dairy", reorder_point: 30, reorder_qty: 72, supplier: "Northern Dairy Co-op", opening: 40 },
      { sku: "GB-YOG-500", name: "Natural yoghurt 500 g", unit: "tub", category: "Dairy", reorder_point: 20, reorder_qty: 48, supplier: "Northern Dairy Co-op", opening: 26 },
      { sku: "GB-BUT-250", name: "Salted butter 250 g", unit: "pack", category: "Dairy", reorder_point: 15, reorder_qty: 36, supplier: "Northern Dairy Co-op", opening: 22 },
      { sku: "GB-EGG-12", name: "Free-range eggs (dozen)", unit: "box", category: "Dairy", reorder_point: 25, reorder_qty: 60, supplier: "Northern Dairy Co-op", opening: 30 },
    ],
    prices: [
      { supplier: "Valley Fresh Produce", sku: "GB-APL-GAL", unit_cost: 1.4, min_order_qty: 20 },
      { supplier: "Valley Fresh Produce", sku: "GB-BAN-KG", unit_cost: 0.95, min_order_qty: 25 },
      { supplier: "Valley Fresh Produce", sku: "GB-TOM-VINE", unit_cost: 1.1, min_order_qty: 20 },
      { supplier: "Mill Street Dry Goods", sku: "GB-RICE-5", unit_cost: 7.8, min_order_qty: 10, supplier_sku: "MS-BAS-5" },
      { supplier: "Mill Street Dry Goods", sku: "GB-OATS-1", unit_cost: 1.6, min_order_qty: 20 },
      { supplier: "Mill Street Dry Goods", sku: "GB-OIL-1L", unit_cost: 2.3, min_order_qty: 12 },
      { supplier: "Northern Dairy Co-op", sku: "GB-MILK-2L", unit_cost: 1.55, min_order_qty: 24 },
      { supplier: "Northern Dairy Co-op", sku: "GB-YOG-500", unit_cost: 1.2, min_order_qty: 12 },
      { supplier: "Northern Dairy Co-op", sku: "GB-BUT-250", unit_cost: 2.05, min_order_qty: 12 },
      { supplier: "Northern Dairy Co-op", sku: "GB-EGG-12", unit_cost: 2.6, min_order_qty: 30 },
    ],
    sales: [
      { sku: "GB-APL-GAL", quantity: 45, daysAgo: 10 },
      { sku: "GB-APL-GAL", quantity: 38, daysAgo: 3 },
      { sku: "GB-BAN-KG", quantity: 52, daysAgo: 9 },
      { sku: "GB-BAN-KG", quantity: 41, daysAgo: 2 },
      { sku: "GB-TOM-VINE", quantity: 18, daysAgo: 4 },
      { sku: "GB-RICE-5", quantity: 6, daysAgo: 6 },
      { sku: "GB-OATS-1", quantity: 9, daysAgo: 5 },
      { sku: "GB-MILK-2L", quantity: 22, daysAgo: 1 },
      { sku: "GB-YOG-500", quantity: 11, daysAgo: 2 },
      { sku: "GB-EGG-12", quantity: 7, daysAgo: 1 },
    ],
    orders: [
      { supplier: "Valley Fresh Produce", status: "received", createdDaysAgo: 12, lines: [{ sku: "GB-APL-GAL", quantity: 80 }, { sku: "GB-BAN-KG", quantity: 100 }] },
      { supplier: "Northern Dairy Co-op", status: "sent", createdDaysAgo: 6, lines: [{ sku: "GB-MILK-2L", quantity: 72 }, { sku: "GB-YOG-500", quantity: 48 }] },
      { supplier: "Mill Street Dry Goods", status: "awaiting_approval", createdDaysAgo: 1, lines: [{ sku: "GB-RICE-5", quantity: 60 }, { sku: "GB-OATS-1", quantity: 40 }], note: "Bulk buy for the Ramadan rush." },
      { supplier: "Valley Fresh Produce", status: "sent", createdDaysAgo: 0, lines: [{ sku: "GB-TOM-VINE", quantity: 60 }] },
    ],
  },
};

// Who the seed's rows say made them: not a person, so not a user ID.
export const SEED_ACTOR = "stockroom-seed";

export interface SeedResult {
  skipped: boolean;
  suppliers: number;
  products: number;
  movements: number;
  orders: number;
}

const ago = (days: number) => `now() - make_interval(days => ${Math.trunc(days)})`;

// Writes the sample into one company. Runs in the caller's transaction.
export async function seedSampleCompany(db: Queryable, orgId: string, key: SampleKey): Promise<SeedResult> {
  const sample = SAMPLES[key];
  const existing = await db.query("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing.rows.length > 0) return { skipped: true, suppliers: 0, products: 0, movements: 0, orders: 0 };

  // The company's own settings win if it has them already.
  await db.query(
    `INSERT INTO company_settings (org_id, currency, approval_threshold, default_lead_time_days, updated_by)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id) DO NOTHING`,
    [orgId, sample.settings.currency, sample.settings.approval_threshold, sample.settings.default_lead_time_days, SEED_ACTOR],
  );
  const settings = (await db.query("SELECT default_lead_time_days FROM company_settings WHERE org_id = $1", [orgId])).rows[0]!;
  const defaultLead = Number(settings.default_lead_time_days);

  const supplierIds = new Map<string, { id: unknown; lead: number }>();
  for (const s of sample.suppliers) {
    const { rows } = await db.query(
      `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${ago(40)}) RETURNING supplier_id`,
      [orgId, s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes, SEED_ACTOR],
    );
    supplierIds.set(s.name, { id: rows[0]!.supplier_id, lead: s.lead_time_days ?? defaultLead });
  }

  const productIds = new Map<string, unknown>();
  let movements = 0;
  for (const p of sample.products) {
    const { rows } = await db.query(
      `INSERT INTO products (org_id, sku, name, unit, category, reorder_point, reorder_qty, preferred_supplier_id, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${ago(40)}) RETURNING product_id`,
      [orgId, p.sku, p.name, p.unit, p.category, p.reorder_point, p.reorder_qty, supplierIds.get(p.supplier)!.id, SEED_ACTOR],
    );
    productIds.set(p.sku, rows[0]!.product_id);
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, quantity, reason, note, created_by, created_at, request_id)
       VALUES ($1, $2, $3, 'count', 'Opening stock count', $4, ${ago(30)}, $5)`,
      [orgId, rows[0]!.product_id, p.opening, SEED_ACTOR, `seed-open-${movements}`],
    );
    movements++;
  }

  for (const price of sample.prices) {
    await db.query(
      `INSERT INTO supplier_products (org_id, supplier_id, product_id, supplier_sku, unit_cost, min_order_qty, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [orgId, supplierIds.get(price.supplier)!.id, productIds.get(price.sku), price.supplier_sku ?? null, price.unit_cost, price.min_order_qty, SEED_ACTOR],
    );
  }

  for (const [i, sale] of sample.sales.entries()) {
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, quantity, reason, created_by, created_at, request_id)
       VALUES ($1, $2, $3, 'sale', $4, ${ago(sale.daysAgo)}, $5)`,
      [orgId, productIds.get(sale.sku), -sale.quantity, SEED_ACTOR, `seed-sale-${i}`],
    );
    movements++;
  }

  const costOf = new Map(sample.prices.map((p) => [`${p.supplier}|${p.sku}`, p.unit_cost]));
  let n = Number((await db.query("SELECT next_po_number FROM company_settings WHERE org_id = $1", [orgId])).rows[0]!.next_po_number);
  for (const [i, o] of sample.orders.entries()) {
    const s = supplierIds.get(o.supplier)!;
    const sent = o.status !== "awaiting_approval";
    // A received order arrived after its lead time; its stock went in then.
    const arrivedDaysAgo = Math.max(o.createdDaysAgo - s.lead, 0);
    const { rows } = await db.query(
      `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, note, created_by, created_at, sent_at, expected_by, closed_at, request_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${ago(o.createdDaysAgo)},
               ${sent ? ago(o.createdDaysAgo) : "NULL"},
               ${sent ? `(${ago(o.createdDaysAgo)})::date + ${s.lead}` : "NULL"},
               ${o.status === "received" ? ago(arrivedDaysAgo) : "NULL"},
               $7, now())
       RETURNING po_id`,
      [orgId, n, s.id, o.status, o.note ?? null, SEED_ACTOR, `seed-po-${i + 1}`],
    );
    const poId = rows[0]!.po_id;
    for (const [j, line] of o.lines.entries()) {
      const received = o.status === "received" ? line.quantity : 0;
      await db.query(
        `INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity_ordered, unit_cost, quantity_received)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [orgId, poId, j + 1, productIds.get(line.sku), line.quantity, costOf.get(`${o.supplier}|${line.sku}`), received],
      );
      if (received > 0) {
        await db.query(
          `INSERT INTO stock_movements (org_id, product_id, quantity, reason, po_id, created_by, created_at, request_id)
           VALUES ($1, $2, $3, 'receive', $4, $5, ${ago(arrivedDaysAgo)}, $6)`,
          [orgId, productIds.get(line.sku), received, poId, SEED_ACTOR, `seed-po-${i + 1}-in`],
        );
        movements++;
      }
    }
    n++;
  }
  await db.query("UPDATE company_settings SET next_po_number = $2 WHERE org_id = $1", [orgId, n]);

  return { skipped: false, suppliers: sample.suppliers.length, products: sample.products.length, movements, orders: sample.orders.length };
}
