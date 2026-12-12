// PUBLISHING AND DELIVERING EVENTS (step 15): the events queue's consumer,
// and the sweeper that catches anything the queue missed.
//
// Two kinds of message travel on the events queue, both carrying the tenant
// envelope (company, user, request) of the change that caused the event:
//   publish  "outbox row <seq> is committed": give it its place in the
//            company's stream, then queue one delivery per webhook
//            subscriber whose filter it matches.
//   deliver  "send stream place <pubSeq> to subscription <id>": re-check
//            the subscriber may still have it, then POST it, signed.
// Splitting them means a slow or failing subscriber only delays its own
// deliveries: each is retried on its own, with backoff, while everyone else's
// arrive.
//
// AT LEAST ONCE. A message can arrive twice. Publishing twice gives the same
// place (src/outbox.ts); delivering twice sends the same eventId and the same
// webhook-id, which is how a receiver recognises the copy and drops it.
//
// WHO GETS WHAT. Deliveries come only from this company's object
// (CompanyEvents, named from the envelope's company) and read the event only
// from this company's database under row-level security, so an event can only
// reach subscribers in its own company. Before each delivery the subscriber's
// membership is read from D1 again: someone removed from the company since
// they subscribed gets nothing more, and their subscription is ended.
import { env, tracing } from "cloudflare:workers";
import { z } from "zod";
import { type CompanyEvents, companyEvents, type Subscription, watermark } from "./company-events";
import { forTenant } from "./db";
import { ORDER_CREATED, type OrderCreatedArguments, orderCreatedMatches, type OrderCreatedPayload } from "./events";
import { getMembership, listTenantIds } from "./members";
import {
  deleteExpired,
  encodeEventCursor,
  getPublished,
  kickPublish,
  publishEvent,
  PublishMessage,
  type StoredEvent,
  unpublished,
} from "./outbox";
import { OUTBOX_SWEEPER } from "./service-identity";
import { tenantForJob } from "./tenant";
import { controlId, type Network, postSigned, REAL_NETWORK, webhookId } from "./webhooks";

export const EVENTS_QUEUE = "learn-mcp-step-17-events";
export const EVENTS_DEAD_LETTER_QUEUE = "learn-mcp-step-17-events-dlq";
export const isEventsQueue = (queue: string) => queue === EVENTS_QUEUE || queue === EVENTS_DEAD_LETTER_QUEUE;

// 5 tries in all (wrangler.jsonc: max_retries 4), 30 s, 1, 2 and 4 minutes
// apart: about 8 minutes, inside the spec's advice of 3 to 5 attempts over
// at most 10 to 15 minutes. Then the dead-letter queue gives up on it.
const retryDelay = (attempts: number) => 30 * 2 ** (attempts - 1);

const Tenant = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() });
const DeliverMessage = z.object({
  v: z.literal(1),
  kind: z.literal("deliver"),
  tenant: Tenant,
  subscriptionId: z.string().min(1).max(100),
  pubSeq: z.number().int().positive(),
});
type DeliverMessage = z.infer<typeof DeliverMessage>;
const Message = z.discriminatedUnion("kind", [PublishMessage, DeliverMessage]);

type Outcome = "published" | "delivered" | "abandoned" | "terminated" | "no_subscription" | "not_found" | "duplicate" | "retry";

// The network, replaceable by tests. events/subscribe uses it too (its URL
// check and handshake), through currentNetwork().
let network: Network = REAL_NETWORK;
export const currentNetwork = (): Network => network;
export function useNetworkForTests(net: Network): () => void {
  network = net;
  return () => {
    network = REAL_NETWORK;
  };
}

// --- The queue handler ------------------------------------------------------------

export async function handleEventsQueue(batch: MessageBatch): Promise<void> {
  const isDeadLetter = batch.queue === EVENTS_DEAD_LETTER_QUEUE;
  for (const message of batch.messages) {
    const parsed = Message.safeParse(message.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "event_message", queue: batch.queue, messageId: message.id, outcome: "malformed" }));
      message.ack();
      continue;
    }
    const m = parsed.data;
    // Never a payload or a URL in the log: IDs and outcomes only.
    const line = {
      event: "event_message",
      queue: batch.queue,
      kind: m.kind,
      ...m.tenant,
      ...(m.kind === "deliver" ? { subscriptionId: m.subscriptionId, pubSeq: m.pubSeq } : { seq: m.seq }),
      attempt: message.attempts,
    };
    try {
      // Step 17: one span per message, named by what it does, never by a
      // value from the message body.
      const outcome: Outcome = await tracing.enterSpan(`queue.events.${m.kind}`, async (span) => {
        span.setAttributes({ "stockroom.org_id": m.tenant.orgId, "stockroom.attempt": message.attempts, ...(m.kind === "deliver" ? { "stockroom.subscription_id": m.subscriptionId } : {}) });
        if (isDeadLetter) return m.kind === "deliver" ? await giveUp(m) : "abandoned";
        return m.kind === "publish" ? await publish(m) : await deliver(m);
      });
      if (outcome === "retry") {
        console.log(JSON.stringify({ ...line, outcome }));
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      } else {
        console.log(JSON.stringify({ ...line, outcome }));
        message.ack();
      }
    } catch (err) {
      // Neon asleep, D1 down, a bug: try this message again later.
      console.error(JSON.stringify({ ...line, outcome: "error", error: (err as Error).name }));
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

// --- publish ---------------------------------------------------------------------------

async function publish(m: PublishMessage): Promise<Outcome> {
  const company = await tenantForJob(env.AUTH_DB, m.tenant.orgId);
  if (!company) return "not_found";
  const event = await forTenant(company, (db) => publishEvent(db, m.tenant.orgId, m.seq));
  if (!event) return "not_found";

  // Fan out: the subscriptions to this event type whose filter it matches.
  const stub = companyEvents(m.tenant.orgId);
  const matching = (await stub.subscribersOf(event.occurrence.name)).filter((s) => matches(s, event)).map((s) => s.id);
  if (matching.length === 0) return "published";
  const due = await stub.addPending(matching, event.pubSeq);
  await sendDeliveries(m.tenant, due, event.pubSeq);
  return "published";
}

// Whether an event passes a subscription's filter.
export function matches(sub: Pick<Subscription, "name" | "arguments">, event: StoredEvent): boolean {
  if (sub.name !== event.occurrence.name) return false;
  if (sub.name === ORDER_CREATED) {
    return orderCreatedMatches(sub.arguments as OrderCreatedArguments, event.occurrence.data as OrderCreatedPayload);
  }
  return true;
}

// Queues one delivery per subscription (at most 100 per batch, the queue's limit).
export async function sendDeliveries(tenant: DeliverMessage["tenant"], subscriptionIds: string[], pubSeq: number): Promise<void> {
  for (let i = 0; i < subscriptionIds.length; i += 100) {
    await env.EVENTS.sendBatch(
      subscriptionIds.slice(i, i + 100).map((subscriptionId) => ({
        body: { v: 1, kind: "deliver", tenant, subscriptionId, pubSeq } satisfies DeliverMessage,
      })),
    );
  }
}

// --- deliver --------------------------------------------------------------------------

async function deliver(m: DeliverMessage): Promise<Outcome> {
  const { orgId } = m.tenant;
  const stub = companyEvents(orgId);
  const sub = await stub.get(m.subscriptionId);
  // Unsubscribed or lapsed since: nothing to deliver to.
  if (!sub) return "no_subscription";
  // The object is per company, so this can't differ; checked anyway, because
  // sending one company's event to another's subscriber is the one thing
  // this code must never do.
  if (sub.orgId !== orgId) return "no_subscription";

  // Authority now, not when they subscribed: still a member of this company?
  const membership = await getMembership(env.AUTH_DB, sub.userId, orgId);
  if (!membership) {
    await terminate(stub, sub, "The subscriber is no longer a member of this company.");
    return "terminated";
  }

  // A duplicate message (queues deliver at least once): this place was
  // already delivered or given up on, so it is no longer pending. Skipped,
  // not sent again. Two copies running at the very same moment can still
  // both send; they carry the same webhook-id, so the receiver keeps one.
  if (!sub.pending.includes(m.pubSeq)) return "duplicate";

  const company = await tenantForJob(env.AUTH_DB, orgId);
  if (!company) return "not_found";
  const event = await forTenant(company, (db) => getPublished(db, orgId, m.pubSeq), { readOnly: true });
  if (!event) {
    // Past retention: nothing left to send.
    await stub.resolve(sub.id, m.pubSeq, { ok: false, error: "http_4xx" });
    return "abandoned";
  }

  // The occurrence, with the cursor the client can safely persist: before
  // anything still in flight, this delivery included.
  const body = JSON.stringify({ ...event.occurrence, cursor: encodeEventCursor({ orgId, userId: sub.userId }, sub.name, watermark(sub)) });
  const sent = await postSigned(
    sub.url,
    body,
    { webhookId: await webhookId(sub.id, event.occurrence.eventId), subscriptionId: sub.id, secrets: secretsOf(sub) },
    network,
  );
  if (sent.ok) {
    await stub.resolve(sub.id, m.pubSeq, { ok: true });
    return "delivered";
  }
  if (!sent.retryable) {
    await stub.resolve(sub.id, m.pubSeq, { ok: false, error: sent.error });
    return "abandoned";
  }
  await stub.noteFailure(sub.id, sent.error);
  // After the last try the queue moves it to the dead-letter queue by itself
  // (max_retries in wrangler.jsonc).
  return "retry";
}

// Out of retries: give up on this delivery, so the subscriber's cursor can
// move past it. Recoverable by the client with a replay from its cursor.
async function giveUp(m: DeliverMessage): Promise<Outcome> {
  await companyEvents(m.tenant.orgId).resolve(m.subscriptionId, m.pubSeq, { ok: false, error: "http_5xx" });
  return "abandoned";
}

// Ends a subscription the server may no longer serve, and tells its endpoint
// with a signed "terminated" message (once, best effort: the subscription is
// gone either way, and a later refresh is refused by the /mcp gate).
async function terminate(stub: DurableObjectStub<CompanyEvents>, sub: Subscription, reason: string): Promise<void> {
  await stub.terminate(sub.id);
  await postSigned(
    sub.url,
    JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason } } }),
    { webhookId: controlId("terminated"), subscriptionId: sub.id, secrets: secretsOf(sub) },
    network,
  ).catch(() => undefined);
}

// The secrets to sign with: the current one, and during a rotation's grace
// window the previous one too.
function secretsOf(sub: Subscription): string[] {
  return sub.previousSecret && sub.previousUntil > Date.now() ? [sub.secret, sub.previousSecret] : [sub.secret];
}

// --- The sweeper (every 5 minutes, by cron) ----------------------------------------------
//
// Runs with no person behind it, so it acts under its own service identity
// (book lesson 20.14, src/service-identity.ts) and does only two things,
// company by company, each inside that company's own transaction under
// row-level security:
//   - re-kicks events whose kick was lost (committed over a minute ago and
//     still unpublished), with the envelope stored on the row;
//   - deletes events past the retention period.
// Step 17: its transactions run as the stockroom_sweeper database role
// (migration 0017), which can read only those outbox columns and delete old
// rows, so the label is enforced, not just logged. It never delivers anything
// itself and never decides who may receive an event: publish and deliver do
// that, re-checking the subscriber, as for any other event.
export const SWEEPER = OUTBOX_SWEEPER.id;

export async function sweepOutbox(): Promise<void> {
  const started = Date.now();
  let kicked = 0;
  let deleted = 0;
  for (const orgId of await listTenantIds(env.AUTH_DB)) {
    try {
      const company = await tenantForJob(env.AUTH_DB, orgId);
      if (!company) continue;
      const { lost, removed } = await forTenant(
        company,
        async (db) => ({
          lost: await unpublished(db, orgId),
          removed: await deleteExpired(db, orgId),
        }),
        { as: OUTBOX_SWEEPER },
      );
      for (const { seq, envelope } of lost) await kickPublish(envelope, [seq]);
      kicked += lost.length;
      deleted += removed;
    } catch (err) {
      // One company's database being down mustn't stop the others.
      console.error(JSON.stringify({ event: "outbox_sweep", actor: SWEEPER, orgId, outcome: "error", error: (err as Error).name }));
    }
  }
  console.log(JSON.stringify({ event: "outbox_sweep", actor: SWEEPER, kicked, deleted, ms: Date.now() - started }));
}
