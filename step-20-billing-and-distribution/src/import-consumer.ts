// Bulk order imports (step 12): the consumer's half. Cloudflare calls
// handleQueue with a few messages at a time, each up to 50 rows of one import.
//
// AT LEAST ONCE. A message can arrive twice: rarely by accident, and always
// when we saved its rows but crashed before saying so. So a repeat must change
// nothing. Each message is one transaction that saves the orders AND records
// their rows in import_rows (key: import ID + row number). Both are saved or
// neither is, so a row that is in import_rows is done, and is skipped.
//
// RETRY OR NOT. Retry only what might work next time:
//   - a bad row (wrong date, unknown customer): never. Recorded as failed.
//   - the user lost the right to import: never. The import is refused.
//   - a message that is malformed, or whose import isn't theirs: never. Logged.
//   - anything thrown (Neon asleep, D1 down, a bug): yes, that message only.
// "Never retry" means ack: the message is dealt with, so the queue forgets it.
import { env, tracing } from "cloudflare:workers";
import { z } from "zod";
import type { CsvRow } from "./csv";
import { type Db, forTenant } from "./db";
import { getMembership } from "./members";
import { PLAN_LAPSED_REASON, planStillActive } from "./plan-check";
import { ORDER_LIMITS } from "./order-limits";
import { nextOrderNumber } from "./orders";
import { kickPublish, recordTargetReached } from "./outbox";
import { tenantForJob } from "./tenant";

// Queue names are environment-specific (dev/staging/production), so match
// by suffix instead of hardcoding. Every step-20 queue ends with one of
// these suffixes, and the DLQ suffix is checked first so it isn't mistaken
// for the main queue.
const ORDER_IMPORTS_SUFFIX = "-order-imports";
const ORDER_IMPORTS_DLQ_SUFFIX = "-order-imports-dlq";

// A message is input like any other, so it is checked before it is used.
// It mirrors ImportMessage (src/imports.ts).
const Message = z.object({
  v: z.literal(1),
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  importId: z.uuid(),
  rows: z
    .array(
      z.union([
        z.object({
          row: z.number().int().positive(),
          values: z.object({
            customer_email: z.string(),
            order_date: z.string(),
            product: z.string(),
            quantity: z.string(),
            unit_price: z.string(),
          }),
        }),
        z.object({ row: z.number().int().positive(), problem: z.literal("wrong_columns") }),
      ]),
    )
    .min(1),
});
type Message = z.infer<typeof Message>;

// What became of a message, for the log.
type Outcome = "saved" | "marked_failed" | "refused" | "not_running" | "not_found";

// --- The queue handler ----------------------------------------------------------

export async function handleQueue(batch: MessageBatch): Promise<void> {
  const isDeadLetter = batch.queue.endsWith(ORDER_IMPORTS_DLQ_SUFFIX);
  // Throwing retries the whole batch, so a misnamed queue loses nothing.
  if (!isDeadLetter && !batch.queue.endsWith(ORDER_IMPORTS_SUFFIX)) throw new Error(`No consumer for queue ${batch.queue}.`);

  for (const message of batch.messages) {
    const parsed = Message.safeParse(message.body);
    if (!parsed.success) {
      // It will be just as malformed next time.
      console.error(JSON.stringify({ event: "import_message", queue: batch.queue, messageId: message.id, outcome: "malformed" }));
      message.ack();
      continue;
    }
    const { tenant, importId, rows } = parsed.data;
    // Never a row's values: logs must not hold a company's data.
    const line = { event: "import_message", queue: batch.queue, ...tenant, importId, rows: rows.length, attempt: message.attempts };
    // Step 18: one span per message, so a slow or failing batch shows up
    // against the import it belongs to, not just the queue as a whole.
    try {
      const outcome = await tracing.enterSpan(`queue.${batch.queue}`, async (span) => {
        span.setAttributes({ "stockroom.org_id": tenant.orgId, "stockroom.import_id": importId, "stockroom.rows": rows.length, "stockroom.attempt": message.attempts });
        return isDeadLetter ? await giveUpOnRows(parsed.data) : await saveRows(parsed.data);
      });
      console.log(JSON.stringify({ ...line, outcome }));
      // One at a time, so a later message's failure can't bring this one back.
      message.ack();
    } catch (err) {
      const e = err as { name?: string; code?: string; constraint?: string };
      console.error(JSON.stringify({ ...line, outcome: "retry", error: e.name ?? "Error", code: e.code ?? null, constraint: e.constraint ?? null }));
      // Imports wait 30, 60, then 120 seconds, to give Neon time to recover.
      // Dead letters wait their queue's retry_delay (wrangler.jsonc).
      message.retry(isDeadLetter ? undefined : { delaySeconds: 30 * 2 ** (message.attempts - 1) });
    }
  }
}

// --- Saving a message's rows ----------------------------------------------------

// Locks the import until this transaction ends, so two copies of a message take
// turns and the second finds the first one's work done. It must be this
// company's import AND the one this user started.
async function lockImport(db: Db, { tenant, importId }: Message): Promise<{ status: string } | undefined> {
  const { rows } = await db.query<{ status: string }>(
    "SELECT status FROM imports WHERE org_id = $1 AND import_id = $2 AND started_by = $3 FOR UPDATE",
    [tenant.orgId, importId, tenant.userId],
  );
  return rows[0];
}

async function saveRows(message: Message): Promise<Outcome> {
  const { tenant, importId } = message;
  const company = await tenantForJob(env.AUTH_DB, tenant.orgId);
  if (!company) return "not_found";
  // Step 15: the events these rows cause, written in the same transaction,
  // published once it commits.
  const events: number[] = [];
  const outcome = await forTenant(company, async (db): Promise<Outcome> => {
    const found = await lockImport(db, message);
    if (!found) return "not_found";
    if (found.status !== "running") return "not_running";

    // Minutes may have passed since the user asked. Are they still allowed?
    // Read now, after any wait for the lock, right before writing.
    const membership = await getMembership(env.AUTH_DB, tenant.userId, tenant.orgId);
    if (membership?.role !== "admin") {
      await db.query("UPDATE imports SET status = 'refused', reason = $3 WHERE org_id = $1 AND import_id = $2", [
        tenant.orgId,
        importId,
        membership
          ? "The person who started it is no longer a company admin."
          : "The person who started it is no longer in the company.",
      ]);
      return "refused";
    }
    // Step 20: and does the company still have a plan that lets it work? A
    // cancellation while the import was queued stops it here.
    if (!(await planStillActive(tenant))) {
      await db.query("UPDATE imports SET status = 'refused', reason = $3 WHERE org_id = $1 AND import_id = $2", [tenant.orgId, importId, PLAN_LAPSED_REASON]);
      return "refused";
    }

    const rows = await rowsNotDone(db, message);
    const results = await saveOrders(db, tenant.orgId, rows);
    await recordRows(db, message, results);

    // Imported orders count toward each month's revenue target, so check
    // every month they landed in. They send no order.created of their own:
    // one import can save 500 orders (see src/events.ts).
    const saved = new Set(results.filter((r) => "orderNo" in r).map((r) => r.row));
    const months = new Set(
      rows.flatMap((r) => (saved.has(r.row) && "values" in r ? [r.values.order_date.slice(0, 7)] : [])),
    );
    for (const month of [...months].sort()) {
      const seq = await recordTargetReached(db, tenant, month);
      if (seq !== null) events.push(seq);
    }
    return "saved";
  });
  await kickPublish(tenant, events);
  return outcome;
}

// --- The dead-letter queue --------------------------------------------------------

// These rows ran out of tries, so record them as failed and let the import
// finish. No role check: it saves no order, and only writes down what happened.
async function giveUpOnRows(message: Message): Promise<Outcome> {
  const company = await tenantForJob(env.AUTH_DB, message.tenant.orgId);
  if (!company) return "not_found";
  return forTenant(company, async (db): Promise<Outcome> => {
    const found = await lockImport(db, message);
    if (!found) return "not_found";
    if (found.status !== "running") return "not_running";
    // A row whose last try did save it, unnoticed, is already done.
    const rows = await rowsNotDone(db, message);
    await recordRows(db, message, rows.map(({ row }) => ({ row, reason: REASONS.gaveUp })));
    return "marked_failed";
  });
}

// --- Rows -----------------------------------------------------------------------

// Fixed sentences, never a value from the file: they reach the model, which
// must not be given someone's CSV text to act on.
export const REASONS = {
  columns: "The row doesn't have exactly one value per column.",
  email: "customer_email isn't a valid email address.",
  date: "order_date isn't a real date like 2026-11-30.",
  dateRange: "order_date is in the future or before 2000.",
  product: "product is empty or longer than 100 characters.",
  quantity: `quantity isn't a whole number from 1 to ${ORDER_LIMITS.maxQuantity}.`,
  price: "unit_price isn't a plain number like 9.80, with at most 2 decimals.",
  noCustomer: "No customer in the company has this email.",
  noProduct: "No product in the company has this name.",
  gaveUp: "The row couldn't be saved after several tries, because of a server problem.",
} as const;

// What happened to one row: the order it became, or why it didn't.
type RowResult = { row: number; orderNo: string } | { row: number; reason: string };

interface OrderRow {
  row: number;
  email: string;
  date: string;
  product: string;
  quantity: number;
  price: string; // text, so the exact amount reaches Postgres
}

function checkRow(input: CsvRow): OrderRow | { row: number; reason: string } {
  const { row } = input;
  if ("problem" in input) return { row, reason: REASONS.columns };
  const { values } = input;
  const email = values.customer_email.toLowerCase();
  if (email.length > 254 || !z.email().safeParse(email).success) return { row, reason: REASONS.email };
  const date = values.order_date;
  if (!z.iso.date().safeParse(date).success) return { row, reason: REASONS.date };
  if (date < "2000-01-01" || date > new Date().toISOString().slice(0, 10)) return { row, reason: REASONS.dateRange };
  const product = values.product;
  if (product === "" || product.length > 100) return { row, reason: REASONS.product };
  const quantity = /^[0-9]{1,6}$/.test(values.quantity) ? Number(values.quantity) : 0;
  if (quantity < 1 || quantity > ORDER_LIMITS.maxQuantity) return { row, reason: REASONS.quantity };
  // Fits the database's numeric(10,2).
  if (!/^[0-9]{1,8}(\.[0-9]{1,2})?$/.test(values.unit_price)) return { row, reason: REASONS.price };
  return { row, email, date, product, quantity, price: values.unit_price };
}

async function rowsNotDone(db: Db, { tenant, importId, rows }: Message): Promise<CsvRow[]> {
  const done = await db.query<{ row_no: number }>(
    "SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])",
    [tenant.orgId, importId, rows.map((r) => r.row)],
  );
  const doneNumbers = new Set(done.rows.map((r) => r.row_no));
  return rows.filter((r) => !doneNumbers.has(r.row));
}

// Saves every valid row as an order, and says what became of each row.
//
// All rows at once, not createOrder for each: that would be hundreds of round
// trips to Neon while holding the company's order-number lock, and a
// create_order call waiting for it would time out.
async function saveOrders(db: Db, orgId: string, rows: CsvRow[]): Promise<RowResult[]> {
  const results: RowResult[] = [];
  const valid: OrderRow[] = [];
  for (const row of rows) {
    const checked = checkRow(row);
    if ("reason" in checked) results.push(checked);
    else valid.push(checked);
  }
  if (valid.length === 0) return results;

  // Only this company's customers and products can be found.
  const customers = await db.query<{ customer_id: number; email: string }>(
    "SELECT customer_id, email FROM customers WHERE org_id = $1 AND email = ANY($2::text[])",
    [orgId, valid.map((r) => r.email)],
  );
  const products = await db.query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [orgId, valid.map((r) => r.product.toLowerCase())],
  );
  const customerIds = new Map(customers.rows.map((c) => [c.email, c.customer_id]));
  const productIds = new Map(products.rows.map((p) => [p.name.toLowerCase(), p.product_id]));

  const orders: (OrderRow & { customerId: number; productId: number })[] = [];
  for (const r of valid) {
    const customerId = customerIds.get(r.email);
    const productId = productIds.get(r.product.toLowerCase());
    if (customerId === undefined) results.push({ row: r.row, reason: REASONS.noCustomer });
    else if (productId === undefined) results.push({ row: r.row, reason: REASONS.noProduct });
    else orders.push({ ...r, customerId, productId });
  }
  if (orders.length === 0) return results;

  const first = await nextOrderNumber(db, orgId);
  const orderNos = orders.map((_, i) => `SO-${first + i}`);
  // One order with one line per row. The price is the file's, the one charged
  // at the time, not today's list price.
  const saved = await db.query<{ order_no: string }>(
    `WITH given AS (
       SELECT * FROM unnest($2::text[], $3::int[], $4::date[], $5::int[], $6::int[], $7::numeric[])
         AS g(order_no, customer_id, order_date, product_id, quantity, unit_price)
     ), new_orders AS (
       INSERT INTO orders (org_id, order_no, customer_id, order_date)
       SELECT c.org_id, g.order_no, c.customer_id, g.order_date
       FROM given g JOIN customers c ON c.org_id = $1 AND c.customer_id = g.customer_id
       RETURNING order_id, order_no
     ), new_lines AS (
       INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT p.org_id, o.order_id, 1, p.product_id, g.quantity, g.unit_price
       FROM new_orders o
       JOIN given g ON g.order_no = o.order_no
       JOIN products p ON p.org_id = $1 AND p.product_id = g.product_id
       RETURNING order_id
     )
     SELECT o.order_no FROM new_orders o JOIN new_lines l ON l.order_id = o.order_id`,
    [
      orgId,
      orderNos,
      orders.map((o) => o.customerId),
      orders.map((o) => o.date),
      orders.map((o) => o.productId),
      orders.map((o) => o.quantity),
      orders.map((o) => o.price),
    ],
  );
  // Only if a customer or product vanished this instant. Throwing undoes it all.
  if (saved.rows.length !== orders.length) throw new Error("Not every order was inserted.");
  orders.forEach((o, i) => results.push({ row: o.row, orderNo: orderNos[i]! }));
  return results;
}

// Records each row's result, and finishes the import if that was the last.
async function recordRows(db: Db, { tenant, importId }: Message, results: RowResult[]): Promise<void> {
  if (results.length > 0) {
    // No ON CONFLICT: if a row were somehow recorded already, this fails and
    // takes the orders with it, rather than leave a duplicate order.
    await db.query(
      `INSERT INTO import_rows (org_id, import_id, row_no, status, order_no, reason)
       SELECT i.org_id, i.import_id, r.row_no, CASE WHEN r.order_no IS NULL THEN 'failed' ELSE 'imported' END, r.order_no, r.reason
       FROM imports i, unnest($3::int[], $4::text[], $5::text[]) AS r(row_no, order_no, reason)
       WHERE i.org_id = $1 AND i.import_id = $2`,
      [
        tenant.orgId,
        importId,
        results.map((r) => r.row),
        results.map((r) => ("orderNo" in r ? r.orderNo : null)),
        results.map((r) => ("reason" in r ? r.reason : null)),
      ],
    );
  }
  await db.query(
    `UPDATE imports SET status = 'finished', finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'running'
       AND total_rows = (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = $2)`,
    [tenant.orgId, importId],
  );
}
