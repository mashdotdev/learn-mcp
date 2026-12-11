// THE EVENT OUTBOX (step 15, migration 0016): writing events, publishing them
// and reading them back. Every function here takes a Db that is already
// inside forTenant's transaction for the event's company, so the company is
// set for row-level security, and every query names it too.
//
// The flow of one event:
//   1. WRITE   recordOrderEvents / recordThresholdReached, inside the same
//              transaction as the change (createOrder, an import's rows).
//   2. KICK    after that transaction commits, kickPublish puts a "publish"
//              message on the events queue. If the kick is lost, the
//              sweeper (src/event-consumer.ts) finds the row and kicks again.
//   3. PUBLISH the queue consumer calls publishEvent: the event gets its
//              place in the company's stream (pub_seq) and is fanned out to
//              webhook subscribers. Polls see it from then on.
import { env } from "cloudflare:workers";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db";
import {
  checkPayload,
  type EventName,
  type EventOccurrence,
  type EventPayloads,
  ORDER_CREATED,
  type OrderCreatedPayload,
  SALES_THRESHOLD_REACHED,
} from "./events";
import type { TenantEnvelope } from "./tenant";

// How long events are kept, for polls, replays and list_recent_events. Older
// rows are deleted by the sweeper; a cursor that points before them gets
// truncated: true.
export const RETENTION_DAYS = 7;

// --- 1. Writing ------------------------------------------------------------------

// Inserts one event, or nothing if the same thing (dedupe_key) was already
// recorded. Returns the row's seq, for the kick, or null.
async function insertEvent<N extends EventName>(
  db: Db,
  envelope: TenantEnvelope,
  name: N,
  data: EventPayloads[N],
  dedupeKey: string,
): Promise<number | null> {
  // Checked before it is stored: nothing malformed, nothing extra.
  const payload = checkPayload(name, data);
  const { rows } = await db.query<{ seq: string }>(
    `INSERT INTO event_outbox (org_id, name, data, user_id, request_id, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (org_id, dedupe_key) DO NOTHING
     RETURNING seq`,
    [envelope.orgId, name, JSON.stringify(payload), envelope.userId, envelope.requestId, dedupeKey],
  );
  return rows[0] ? Number(rows[0].seq) : null;
}

// The company's currency, or null if it hasn't set one.
async function currencyOf(db: Db, orgId: string): Promise<string | null> {
  const { rows } = await db.query<{ currency: string }>("SELECT currency FROM company_settings WHERE org_id = $1", [orgId]);
  return rows[0]?.currency ?? null;
}

// A new order's events: order.created, and sales.threshold_reached if this
// order took its month to the target. Call it inside the transaction that
// saved the order, after its lines: the month's total must include them.
export async function recordOrderEvents(
  db: Db,
  envelope: TenantEnvelope,
  order: { order_no: string; order_date: string; customer: string; total: number },
): Promise<number[]> {
  const data: OrderCreatedPayload = {
    order_no: order.order_no,
    order_date: order.order_date,
    total: order.total,
    currency: await currencyOf(db, envelope.orgId),
    // The payload's limit; a customer's name is never anywhere near it.
    customer: order.customer.slice(0, 200),
  };
  const seqs = [await insertEvent(db, envelope, ORDER_CREATED, data, `order:${order.order_no}`)];
  seqs.push(await recordThresholdReached(db, envelope, order.order_date.slice(0, 7)));
  return seqs.filter((s): s is number => s !== null);
}

// sales.threshold_reached for one month (YYYY-MM), if the month's revenue is
// at or above the company's monthly revenue target and it hasn't fired for
// that month yet. The once-per-month record is the outbox row itself (its
// dedupe_key), written in the same transaction as the order that crossed:
// state kept anywhere else could be saved without the order, or the order
// without it.
//
// Two orders crossing at once both see the total over the target; the second
// insert waits for the first transaction, then does nothing.
export async function recordThresholdReached(db: Db, envelope: TenantEnvelope, month: string): Promise<number | null> {
  const { rows } = await db.query<{ threshold: number; currency: string | null; total: number }>(
    `SELECT p.monthly_revenue_target::float8 AS threshold, s.currency,
            (SELECT round(coalesce(sum(i.quantity * i.unit_price), 0), 2)::float8
               FROM orders o
               JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
              WHERE o.org_id = $1
                AND o.order_date >= $2::date
                AND o.order_date < ($2::date + interval '1 month')) AS total
     FROM company_playbook p
     LEFT JOIN company_settings s ON s.org_id = p.org_id
     WHERE p.org_id = $1`,
    [envelope.orgId, `${month}-01`],
  );
  const r = rows[0];
  // No playbook, no target, no event.
  if (!r || r.total < r.threshold) return null;
  return insertEvent(
    db,
    envelope,
    SALES_THRESHOLD_REACHED,
    { month, total: r.total, threshold: r.threshold, currency: r.currency },
    `threshold:${month}`,
  );
}

// --- 2. The kick ---------------------------------------------------------------------

// What travels on the events queue. Every message carries the tenant
// envelope; the consumer re-checks it before it touches anything.
export const PublishMessage = z.object({
  v: z.literal(1),
  kind: z.literal("publish"),
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  // The outbox row's write number (seq), never seen by clients.
  seq: z.number().int().positive(),
});
export type PublishMessage = z.infer<typeof PublishMessage>;

// After the transaction that wrote the events commits: ask the consumer to
// publish them. Never throws. If the queue can't be reached, the rows are
// still in the outbox and the sweeper publishes them within minutes, so the
// tool call succeeds either way and no event is lost.
export async function kickPublish(envelope: TenantEnvelope, seqs: number[]): Promise<void> {
  if (seqs.length === 0) return;
  try {
    await env.EVENTS.sendBatch(seqs.map((seq) => ({ body: { v: 1, kind: "publish", tenant: envelope, seq } satisfies PublishMessage })));
  } catch (err) {
    console.error(JSON.stringify({ event: "event_kick", ...envelope, seqs, outcome: "failed", error: (err as Error).name }));
  }
}

// --- 3. Publishing ----------------------------------------------------------------------

export interface StoredEvent {
  pubSeq: number;
  occurrence: EventOccurrence;
}

interface Row {
  pub_seq: string;
  event_id: string;
  name: EventName;
  data: EventOccurrence["data"];
  occurred_at: Date;
}

const toStored = (r: Row): StoredEvent => ({
  pubSeq: Number(r.pub_seq),
  occurrence: { eventId: r.event_id, name: r.name, timestamp: r.occurred_at.toISOString(), data: r.data },
});

const COLUMNS = "pub_seq, event_id, name, data, occurred_at";

// Gives the event its place in the company's stream, once. A second call for
// the same row (a retried message, or the sweeper and the kick both) returns
// the place it already has. null if the row is gone (past retention).
//
// The lock is per company and lasts until this transaction commits, so the
// next pub_seq is only given after this one is visible: readers can never see
// pub_seq 12 before 11.
export async function publishEvent(db: Db, orgId: string, seq: number): Promise<StoredEvent | null> {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('events:' || $1::text))", [orgId]);
  const { rows } = await db.query<Row>(
    `UPDATE event_outbox
        SET pub_seq = (SELECT coalesce(max(pub_seq), 0) + 1 FROM event_outbox WHERE org_id = $1),
            published_at = now()
      WHERE org_id = $1 AND seq = $2 AND pub_seq IS NULL
      RETURNING ${COLUMNS}`,
    [orgId, seq],
  );
  if (rows[0]) return toStored(rows[0]);
  const already = await db.query<Row>(`SELECT ${COLUMNS} FROM event_outbox WHERE org_id = $1 AND seq = $2`, [orgId, seq]);
  return already.rows[0]?.pub_seq ? toStored(already.rows[0]) : null;
}

// One published event, by its place in the stream (for a webhook delivery).
export async function getPublished(db: Db, orgId: string, pubSeq: number): Promise<StoredEvent | null> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM event_outbox WHERE org_id = $1 AND pub_seq = $2`, [orgId, pubSeq]);
  return rows[0] ? toStored(rows[0]) : null;
}

// The company's latest place in the stream: "now", for a new poll or
// subscription that starts from now. 0 before its first event.
export async function streamHead(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ head: string }>(
    "SELECT coalesce(max(pub_seq), 0) AS head FROM event_outbox WHERE org_id = $1",
    [orgId],
  );
  return Number(rows[0]!.head);
}

// --- 4. Reading the stream ------------------------------------------------------------------

export interface StreamPage {
  events: StoredEvent[];
  // The last place read, matched or not: where the next read starts.
  lastRead: number;
  hasMore: boolean;
  // Events after `after` that can no longer be served (deleted by retention,
  // or older than maxAgeMs): the reader must be told with truncated: true.
  truncated: boolean;
}

// Published events of one kind after a place in the stream, oldest first.
// `limit` rows are read; `matches` (the subscription's filter) decides which
// are returned, so a filtered stream still moves forward.
export async function readStream(
  db: Db,
  orgId: string,
  name: EventName,
  after: number,
  options: { limit: number; maxAgeMs?: number; matches?: (e: StoredEvent) => boolean },
): Promise<StreamPage> {
  const floor = options.maxAgeMs === undefined ? null : new Date(Date.now() - options.maxAgeMs).toISOString();
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM event_outbox
      WHERE org_id = $1 AND name = $2 AND pub_seq > $3
      ORDER BY pub_seq
      LIMIT $4`,
    [orgId, name, after, options.limit + 1],
  );
  // Anything between `after` and the oldest row still kept was deleted.
  const oldest = await db.query<{ first: string | null }>(
    "SELECT min(pub_seq) AS first FROM event_outbox WHERE org_id = $1 AND pub_seq IS NOT NULL",
    [orgId],
  );
  const first = oldest.rows[0]?.first ? Number(oldest.rows[0].first) : null;
  let truncated = first !== null && after < first - 1;

  const read = rows.slice(0, options.limit).map(toStored);
  const events: StoredEvent[] = [];
  for (const e of read) {
    if (floor !== null && e.occurrence.timestamp < floor) {
      truncated = true;
      continue;
    }
    if (!options.matches || options.matches(e)) events.push(e);
  }
  return { events, lastRead: read.at(-1)?.pubSeq ?? after, hasMore: rows.length > options.limit, truncated };
}

// The newest published events, for list_recent_events: newest first, `before`
// a place for the next page.
export async function readRecent(
  db: Db,
  orgId: string,
  options: { name?: EventName; before?: number; limit: number },
): Promise<{ events: StoredEvent[]; hasMore: boolean }> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM event_outbox
      WHERE org_id = $1 AND pub_seq IS NOT NULL
        AND ($2::text IS NULL OR name = $2)
        AND ($3::bigint IS NULL OR pub_seq < $3)
        AND occurred_at > now() - make_interval(days => $4)
      ORDER BY pub_seq DESC
      LIMIT $5`,
    [orgId, options.name ?? null, options.before ?? null, RETENTION_DAYS, options.limit + 1],
  );
  return { events: rows.slice(0, options.limit).map(toStored), hasMore: rows.length > options.limit };
}

// --- 5. Housekeeping, for the sweeper --------------------------------------------------------

// Rows written over a minute ago and still not published: their kick was
// lost. Their envelope comes back too, so the new kick carries it.
export async function unpublished(db: Db, orgId: string): Promise<{ seq: number; envelope: TenantEnvelope }[]> {
  const { rows } = await db.query<{ seq: string; user_id: string; request_id: string }>(
    `SELECT seq, user_id, request_id FROM event_outbox
      WHERE org_id = $1 AND pub_seq IS NULL AND occurred_at < now() - interval '1 minute'
      ORDER BY seq
      LIMIT 100`,
    [orgId],
  );
  return rows.map((r) => ({ seq: Number(r.seq), envelope: { orgId, userId: r.user_id, requestId: r.request_id } }));
}

// Deletes events past retention. Returns how many.
export async function deleteExpired(db: Db, orgId: string): Promise<number> {
  const { rowCount } = await db.query(
    "DELETE FROM event_outbox WHERE org_id = $1 AND occurred_at < now() - make_interval(days => $2)",
    [orgId, RETENTION_DAYS],
  );
  return rowCount ?? 0;
}

// --- Cursors ----------------------------------------------------------------------------------

// A place in one person's stream of one event type. It is bound to whose it
// is, so one made for someone else is recognised; the server treats that as
// "start from now" with truncated: true, never as an error that tells
// anything about the other.
//
// Step 16 (risk 3): the cursor goes to webhook receivers, outside Stockroom,
// so it no longer CARRIES the company and user IDs (version 1 did, in
// readable base64 JSON). It holds the event type, the place and a tag: an
// HMAC of the company, user, type and place under the server's
// REQUEST_STATE_KEY. Only the server can make a valid one, and a receiver
// learns nothing from it. A version 1 cursor reads as not ours: start from
// now, truncated.
const EventCursor = z.object({
  v: z.literal(2),
  n: z.string().min(1).max(64),
  s: z.number().int().min(0),
  t: z.string().length(22),
});

function cursorTag(owner: { orgId: string; userId: string }, name: string, place: number): string {
  return createHmac("sha256", env.REQUEST_STATE_KEY)
    .update(`stockroom.event-cursor.v2|${owner.orgId}|${owner.userId}|${name}|${place}`)
    .digest("base64url")
    .slice(0, 22); // 128 bits
}

function encodeKeyed(owner: { orgId: string; userId: string }, name: string, place: number): string {
  const cursor: z.infer<typeof EventCursor> = { v: 2, n: name, s: place, t: cursorTag(owner, name, place) };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

export function encodeEventCursor(owner: TenantEnvelope | { orgId: string; userId: string }, name: EventName, pubSeq: number): string {
  return encodeKeyed(owner, name, pubSeq);
}

// list_recent_events' page cursor: the same kind of cursor, read backwards,
// keyed "recent:<event name or all>" so it can't be used as a poll cursor.
export function encodeRecentCursor(owner: { orgId: string; userId: string }, name: EventName | undefined, before: number): string {
  return encodeKeyed(owner, `recent:${name ?? "all"}`, before);
}

export function decodeRecentCursor(owner: { orgId: string; userId: string }, name: EventName | undefined, cursor: string): number | null {
  return decodeKeyed(owner, `recent:${name ?? "all"}`, cursor);
}

// The place, or null for a cursor that isn't ours, isn't this person's or is
// for another event type.
export function decodeEventCursor(owner: { orgId: string; userId: string }, name: EventName, cursor: string): number | null {
  return decodeKeyed(owner, name, cursor);
}

function decodeKeyed(owner: { orgId: string; userId: string }, name: string, cursor: string): number | null {
  let parsed;
  try {
    parsed = EventCursor.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    return null;
  }
  if (!parsed.success) return null;
  const { n, s, t } = parsed.data;
  if (n !== name) return null;
  // Constant-time, so the tag can't be guessed a character at a time.
  const expected = Buffer.from(cursorTag(owner, n, s));
  const given = Buffer.from(t);
  return expected.length === given.length && timingSafeEqual(expected, given) ? s : null;
}
