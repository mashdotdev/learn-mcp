// list_orders: the company's orders, newest first, one page at a time.
//
// Why pages: a company can have thousands of orders, and a tool result goes
// straight into the model's context. A page of at most 50 short rows keeps
// each reply small; the model asks for the next page only if it needs it.
//
// Why a cursor and not OFFSET: "skip 1,000 rows" makes Postgres read and throw
// away 1,000 rows on every page, and if an order is added between two calls,
// OFFSET shifts and a row is shown twice or skipped. Keyset pagination
// remembers where the last page ended (its date and order_id) and asks for
// rows strictly after that point, which the (org_id, order_date) index finds
// directly. The cursor is that position, base64url-encoded so the model
// treats it as an opaque token and passes it back unchanged.
//
// A cursor is input like any other: it is decoded and checked, and it only
// ever moves the start position. The company still comes from the verified
// token ($1), so a forged cursor can't reach another company's orders.
//
// It also records whose list it is: the company and the person (book lesson
// 18.12, rule 4). A cursor handed to anyone else, even a colleague in the same
// company, is refused, and they start again from page one. Nothing would leak
// without this (the query is scoped by $1 and row-level security), but a page
// handle that works for someone else is a handle nobody can reason about.
import { z } from "zod";
import type { Db } from "./db";
import { recordOrderEvents } from "./outbox";
import type { TenantEnvelope } from "./tenant";

export interface OrderFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
}

export interface OrderRow {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

// Where a page ended: the last order's date and its database id (the
// tie-breaker, because many orders share a date).
const Position = z.object({
  d: z.iso.date(),
  id: z.number().int().positive(),
});
type Position = z.infer<typeof Position>;

// What a cursor holds: version 2 (step 6's had no owner), the company and
// person it was made for, and the position.
const Cursor = Position.extend({
  v: z.literal(2),
  o: z.string().min(1),
  u: z.string().min(1),
});

// Whose list a cursor belongs to, from the request's tenant context.
export interface CursorOwner {
  orgId: string;
  userId: string;
}

export function encodeCursor(owner: CursorOwner, position: Position): string {
  const cursor: z.infer<typeof Cursor> = { v: 2, o: owner.orgId, u: owner.userId, ...position };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

// "invalid" for a cursor that isn't one of ours (or an old step 6 one), and
// "not_yours" for one made for another company or person, so the tool can
// answer with a recoverable error instead of guessing.
export function decodeCursor(
  owner: CursorOwner,
  cursor: string,
): { ok: true; position: Position } | { ok: false; reason: "invalid" | "not_yours" } {
  let parsed;
  try {
    parsed = Cursor.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const { o, u, d, id } = parsed.data;
  if (o !== owner.orgId || u !== owner.userId) return { ok: false, reason: "not_yours" };
  return { ok: true, position: { d, id } };
}

// Text from the model becomes an ILIKE "contains" pattern. %, _ and \ would
// be wildcards or escapes in a pattern, so they are escaped to match literally.
function containsPattern(text: string | undefined): string | null {
  if (!text) return null;
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// One page of orders. $1 is always the caller's company. Every filter is a
// parameter that is either NULL (no filter) or a value; the SQL never changes.
const PAGE_SQL = `
  WITH page AS (
    SELECT o.order_id, o.order_no, o.order_date, c.name AS customer, c.city
    FROM orders o
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
      AND ($4::text IS NULL OR c.name ILIKE $4 ESCAPE '\\' OR c.email ILIKE $4 ESCAPE '\\')
      AND ($5::text IS NULL OR EXISTS (
            SELECT 1 FROM order_items i
            JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
            WHERE i.org_id = o.org_id AND i.order_id = o.order_id
              AND p.name ILIKE $5 ESCAPE '\\'))
      -- The cursor: only orders after the last one shown, newest first.
      AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $8
  )
  SELECT page.order_id, page.order_no, page.order_date::text AS order_date,
         page.customer, page.city,
         count(i.line_no)::int AS lines,
         coalesce(sum(i.quantity), 0)::int AS units,
         coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS total
  FROM page
  LEFT JOIN order_items i ON i.org_id = $1 AND i.order_id = page.order_id
  GROUP BY page.order_id, page.order_no, page.order_date, page.customer, page.city
  ORDER BY page.order_date DESC, page.order_id DESC`;

export async function listOrders(
  db: Db,
  owner: CursorOwner,
  filters: OrderFilters,
  limit: number,
  after: Position | undefined,
): Promise<{ orders: OrderRow[]; nextCursor: string | null }> {
  // Ask for one extra row: if it comes back, there is another page.
  const { rows } = await db.query<OrderRow & { order_id: number }>(PAGE_SQL, [
    owner.orgId,
    filters.from ?? null,
    filters.to ?? null,
    containsPattern(filters.customer),
    containsPattern(filters.product),
    after?.d ?? null,
    after?.id ?? null,
    limit + 1,
  ]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    // order_id is the database's own key: it goes into the cursor, not to the model.
    orders: page.map(({ order_id: _id, ...order }) => order),
    nextCursor: hasMore && last ? encodeCursor(owner, { d: last.order_date, id: last.order_id }) : null,
  };
}

// --- create_order: one new order and its lines, all or nothing --------------
//
// The model names the customer by email and the products by name, never by
// database id: those are what the user knows. Both are looked up inside the
// caller's company only ($1), so a customer or product of another company is
// simply "not found", with the same message as one that doesn't exist.
//
// The price on each line is copied from products.list_price at this moment,
// as designed in step 5: it is a fact about this sale, and later catalog
// price changes must never rewrite it. The model can't set a price.

export interface NewOrderInput {
  customerEmail: string;
  orderDate: string;
  items: { product: string; quantity: number }[];
  // The draft this order comes from (submit_draft). One draft makes at most
  // one order: a second call with the same ID returns the first one's order.
  draftId?: string;
}

export interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: { line_no: number; product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
}

// Either the order, or a reason the model can act on. Validation failures are
// answers, not exceptions, so nothing is written and the transaction ends
// cleanly.
// alreadyRecorded: this draft's order was saved by an earlier call.
// events: the outbox rows this transaction wrote (step 15), to be published
// once it commits. None for an order that was already recorded.
export type CreateOrderResult =
  | { ok: true; order: CreatedOrder; alreadyRecorded: boolean; events: number[] }
  | { ok: false; reason: string };

// One order-creating transaction at a time per company, until this one ends (a
// transaction-level lock, which Hyperdrive supports).
async function lockOrderNumbers(db: Db, orgId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('order_no:' || $1::text))", [orgId]);
}

// The next order number, the n in SO-<n>, per company. Two orders created at
// the same moment would compute the same number, so take a lock for this
// company's numbering first. (Taking a lock we already hold is harmless.)
// Step 17 (risk 9): what the model is told when a database rule refuses an
// order, by Postgres error code: the kind of problem and what to check. Never
// the rule's name, which describes the schema, or the error's detail, which
// quotes row values.
export function ruleRefusal(code: string): string {
  const what =
    code === "23505"
      ? "it would duplicate something that already exists"
      : code === "23503"
        ? "it refers to a customer or product that doesn't exist"
        : code === "23514" || code === "23502"
          ? "a value is missing or out of range"
          : "it broke a data rule";
  return `The database refused this order because ${what}, so nothing was saved. Check the customer, products, quantities and date with the user and try again.`;
}

export async function nextOrderNumber(db: Db, orgId: string): Promise<number> {
  await lockOrderNumbers(db, orgId);
  const next = await db.query<{ n: number }>(
    `SELECT coalesce(max(substring(order_no FROM '^SO-([0-9]+)$')::int), 10000) + 1 AS n
     FROM orders WHERE org_id = $1`,
    [orgId],
  );
  return next.rows[0]!.n;
}

const totalOf = (lines: CreatedOrder["lines"]) => Math.round(lines.reduce((sum, l) => sum + l.amount * 100, 0)) / 100;

// The order already saved from a draft, if there is one.
async function orderFromDraft(db: Db, orgId: string, draftId: string): Promise<CreatedOrder | undefined> {
  const { rows } = await db.query<{ order_id: number; order_no: string; order_date: string; customer: string; city: string }>(
    `SELECT o.order_id, o.order_no, o.order_date::text AS order_date, c.name AS customer, c.city
     FROM orders o
     JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.draft_id = $2`,
    [orgId, draftId],
  );
  const found = rows[0];
  if (!found) return undefined;
  const { order_id, ...order } = found;
  const lines = await db.query<CreatedOrder["lines"][number]>(
    `SELECT i.line_no::int AS line_no, p.name AS product, i.quantity,
            i.unit_price::float8 AS unit_price,
            round(i.quantity * i.unit_price, 2)::float8 AS amount
     FROM order_items i
     JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 AND i.order_id = $2
     ORDER BY i.line_no`,
    [orgId, order_id],
  );
  return { ...order, lines: lines.rows, total: totalOf(lines.rows) };
}

// Must run inside one transaction for the caller's company (forTenant in db.ts).
// The envelope says whose request this is: its company is the order's, and
// the events the order causes carry all three (step 15).
export async function createOrder(db: Db, envelope: TenantEnvelope, input: NewOrderInput): Promise<CreateOrderResult> {
  const { orgId } = envelope;
  if (input.draftId) {
    // Before anything else, and under the lock: a first attempt still running
    // is waited for, so two submits at once can't both find nothing. And a
    // product renamed since then can't turn a saved order into a refusal.
    await lockOrderNumbers(db, orgId);
    const saved = await orderFromDraft(db, orgId, input.draftId);
    // Its events were written with it the first time.
    if (saved) return { ok: true, order: saved, alreadyRecorded: true, events: [] };
  }

  const customer = await db.query<{ customer_id: number; name: string; city: string }>(
    "SELECT customer_id, name, city FROM customers WHERE org_id = $1 AND email = $2",
    [orgId, input.customerEmail],
  );
  const buyer = customer.rows[0];
  if (!buyer) {
    return {
      ok: false,
      reason: `No customer with the email ${input.customerEmail} in your company. Check the address with the user (list_orders with the customer's name shows their orders and name). This tool only records orders for existing customers.`,
    };
  }

  // Names are matched without regard to case, so "olive oil" isn't refused
  // for "Olive Oil"; the stored spelling is used from here on.
  const wanted = input.items.map((i) => i.product.toLowerCase());
  const found = await db.query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [orgId, wanted],
  );
  const byName = new Map(found.rows.map((p) => [p.name.toLowerCase(), p]));
  const missing = input.items.filter((i) => !byName.has(i.product.toLowerCase())).map((i) => i.product);
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `No product named ${missing.map((m) => `'${m}'`).join(", ")} in your company. Use exact product names: answer_business_question with question slow_moving_products lists every product. Nothing was saved.`,
    };
  }

  const orderNo = `SO-${await nextOrderNumber(db, orgId)}`;

  const order = await db.query<{ order_id: number }>(
    `INSERT INTO orders (org_id, order_no, customer_id, order_date, draft_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING order_id`,
    [orgId, orderNo, buyer.customer_id, input.orderDate, input.draftId ?? null],
  );
  const orderId = order.rows[0]!.order_id;

  // All lines in one statement, numbered in the order the user gave them,
  // each with the product's current list price copied into unit_price.
  const productIds = input.items.map((i) => byName.get(i.product.toLowerCase())!.product_id);
  const quantities = input.items.map((i) => i.quantity);
  const lines = await db.query<{ line_no: number; product: string; quantity: number; unit_price: number; amount: number }>(
    `WITH added AS (
       INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, $2, x.line_no, p.product_id, x.quantity, p.list_price
       FROM unnest($3::int[], $4::int[]) WITH ORDINALITY AS x(product_id, quantity, line_no)
       JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
       RETURNING line_no, product_id, quantity, unit_price
     )
     SELECT a.line_no::int AS line_no, p.name AS product, a.quantity,
            a.unit_price::float8 AS unit_price,
            round(a.quantity * a.unit_price, 2)::float8 AS amount
     FROM added a JOIN products p ON p.org_id = $1 AND p.product_id = a.product_id
     ORDER BY a.line_no`,
    [orgId, orderId, productIds, quantities],
  );
  if (lines.rows.length !== input.items.length) {
    // Can't happen unless a product vanished mid-transaction. Throwing rolls
    // the whole order back, so no half-written order is left behind.
    throw new Error("Not every order line was inserted.");
  }

  const created: CreatedOrder = {
    order_no: orderNo,
    order_date: input.orderDate,
    customer: buyer.name,
    city: buyer.city,
    lines: lines.rows,
    total: totalOf(lines.rows),
  };
  // Step 15: the order's events, in this same transaction (the outbox). If
  // anything after this point fails, they roll back with the order.
  const events = await recordOrderEvents(db, envelope, created);
  return { ok: true, alreadyRecorded: false, order: created, events };
}
