// CompanyEvents: one Durable Object per company (step 15), named org:<orgId>.
// It holds the company's WEBHOOK subscriptions: who subscribed, to what,
// where to deliver and with which secret, until when, and which deliveries
// are still in flight. Polls need no state on the server (the client brings
// its cursor), so they never touch it.
//
// WHY PER COMPANY, NOT PER USER (see NOTES.md for the whole trade-off).
// Events are company-wide: one new order may go to every member who
// subscribed. With one object per company, the publisher asks one place
// "who wants order.created?" and fans out from there. Per user, it would
// first need a list of which users had subscribed, kept somewhere else and in
// step with every user's object. The cost: this object holds every member's
// subscriptions, so it must keep them apart itself. It does: every
// subscription records its owner (userId), whose access is re-checked before
// each delivery, and a subscription's ID is derived from the owner, so one
// member can never refresh, read or cancel another's.
//
// "Last threshold sent" is NOT kept here: it lives in Neon, as the outbox
// row's dedupe_key, written in the same transaction as the order that
// crossed the target (src/outbox.ts).
//
// The same two rules as UserState (src/user-state.ts): everything that
// matters is in ctx.storage, and the object never calls Neon or the network,
// so its methods can't be interrupted half-way by another call. The queue
// consumer does the HTTP and the database work.
import { DurableObject, env } from "cloudflare:workers";
import type { EventName } from "./events";
import { tenantObjectName } from "./tenant";
import type { DeliveryError } from "./webhooks";

// A subscription's arguments, after their Zod check: flat, simple values
// (order.created's min_total is a number). Typed this way rather than
// `unknown` because values crossing a Durable Object call must be provably
// serializable: with `unknown` the stub's types turn Subscription into never,
// and a recursive JSON type is too deep for them.
export type EventArguments = { [key: string]: string | number | boolean | null };

export interface Subscription {
  id: string;
  orgId: string;
  // Who subscribed: their access is re-checked before every delivery.
  userId: string;
  name: EventName;
  arguments: EventArguments;
  url: string;
  // The current signing secret, and the one it replaced while a rotation's
  // grace window lasts (deliveries are signed with both).
  secret: string;
  previousSecret: string | null;
  previousUntil: number;
  createdAt: number;
  // When it lapses unless refreshed (ms since 1970).
  expiresAt: number;
  // The newest place in the company's stream handed to this subscription,
  // and the places still being delivered. The cursor a client may safely
  // persist is just before the oldest pending one: nothing at or before it
  // is still in flight.
  head: number;
  pending: number[];
  lastDeliveryAt: number | null;
  lastError: DeliveryError | null;
  failedSince: number | null;
}

export type UpsertResult =
  | { ok: true; subscription: Subscription; created: boolean }
  | { ok: false; reason: "limit" | "company_limit" };

const SUB = "sub:";
const VERIFIED = "verified:";

// Subscriptions per person, per company: enough for any real use, and a cap
// on what one member can make this object hold.
export const MAX_SUBSCRIPTIONS_PER_USER = 20;
// Step 17 (risk 3): and per company, so many members together can't turn the
// server into a large sender of webhooks either.
export const MAX_SUBSCRIPTIONS_PER_COMPANY = 100;
// A successful verification of (person, URL) is trusted this long.
const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;
// How long deliveries are signed with both secrets after a rotation.
const ROTATION_GRACE_MS = 10 * 60 * 1000;
// A subscription that never resolves its deliveries can't grow for ever.
const MAX_PENDING = 1000;

// The cursor position that is safe to persist (see `head` above).
export function watermark(sub: Pick<Subscription, "head" | "pending">): number {
  return sub.pending.length > 0 ? Math.min(...sub.pending) - 1 : sub.head;
}

export class CompanyEvents extends DurableObject<Env> {
  private subs(): Subscription[] {
    return [...this.ctx.storage.kv.list<Subscription>({ prefix: SUB })].map(([, s]) => s);
  }

  private save(sub: Subscription): void {
    this.ctx.storage.kv.put(SUB + sub.id, sub);
  }

  // A live subscription by ID, or null (missing, or lapsed).
  async get(id: string): Promise<Subscription | null> {
    const sub = this.ctx.storage.kv.get<Subscription>(SUB + id);
    return sub && sub.expiresAt > Date.now() ? sub : null;
  }

  async isVerified(userId: string, url: string): Promise<boolean> {
    const until = this.ctx.storage.kv.get<number>(`${VERIFIED}${userId}:${url}`);
    return until !== undefined && until > Date.now();
  }

  // Step 17 (risk 3): would a subscribe with this ID fit under the caps? A
  // refresh of a live subscription always fits. Asked BEFORE any DNS lookup
  // or verification request, so a caller at the cap can't make the server
  // send anything. upsert() checks again, which settles a race.
  async hasRoom(userId: string, id: string): Promise<{ ok: true } | { ok: false; reason: "limit" | "company_limit" }> {
    if (await this.get(id)) return { ok: true };
    const now = Date.now();
    const live = this.subs().filter((s) => s.expiresAt > now);
    if (live.filter((s) => s.userId === userId).length >= MAX_SUBSCRIPTIONS_PER_USER) return { ok: false, reason: "limit" };
    if (live.length >= MAX_SUBSCRIPTIONS_PER_COMPANY) return { ok: false, reason: "company_limit" };
    return { ok: true };
  }

  async markVerified(userId: string, url: string): Promise<void> {
    this.ctx.storage.kv.put(`${VERIFIED}${userId}:${url}`, Date.now() + VERIFIED_FOR_MS);
  }

  // Creates a subscription, or refreshes the one with the same ID (the same
  // owner, URL, event and arguments): the spec's idempotent subscribe. A
  // refresh replaces the secret (keeping the old one for a short grace
  // window) and grants a new expiry; nothing else about it changes.
  async upsert(input: {
    id: string;
    orgId: string;
    userId: string;
    name: EventName;
    arguments: EventArguments;
    url: string;
    secret: string;
    expiresAt: number;
    // Where a NEW subscription starts: the stream's head ("from now"), or
    // the client's cursor when it resumes, plus the places to replay from
    // there. Ignored on a refresh: a live subscription carries on.
    startAt: number;
    replay: number[];
  }): Promise<UpsertResult> {
    const now = Date.now();
    const existing = await this.get(input.id);
    if (existing) {
      const rotated = existing.secret !== input.secret;
      const refreshed: Subscription = {
        ...existing,
        secret: input.secret,
        previousSecret: rotated ? existing.secret : existing.previousSecret,
        previousUntil: rotated ? now + ROTATION_GRACE_MS : existing.previousUntil,
        expiresAt: input.expiresAt,
      };
      this.save(refreshed);
      await this.scheduleCleanup();
      return { ok: true, subscription: refreshed, created: false };
    }
    const live = this.subs().filter((s) => s.expiresAt > now);
    if (live.filter((s) => s.userId === input.userId).length >= MAX_SUBSCRIPTIONS_PER_USER) return { ok: false, reason: "limit" };
    if (live.length >= MAX_SUBSCRIPTIONS_PER_COMPANY) return { ok: false, reason: "company_limit" };
    const sub: Subscription = {
      id: input.id,
      orgId: input.orgId,
      userId: input.userId,
      name: input.name,
      arguments: input.arguments,
      url: input.url,
      secret: input.secret,
      previousSecret: null,
      previousUntil: 0,
      createdAt: now,
      expiresAt: input.expiresAt,
      head: Math.max(input.startAt, ...input.replay),
      pending: [...input.replay],
      lastDeliveryAt: null,
      lastError: null,
      failedSince: null,
    };
    this.save(sub);
    await this.scheduleCleanup();
    return { ok: true, subscription: sub, created: true };
  }

  // Removes one subscription, only if it is this owner's. True if it existed.
  async remove(id: string, userId: string): Promise<boolean> {
    const sub = this.ctx.storage.kv.get<Subscription>(SUB + id);
    if (!sub || sub.userId !== userId) return false;
    return this.ctx.storage.kv.delete(SUB + id);
  }

  // Ends a subscription whatever its owner (the server's decision: the owner
  // lost access). Returns it, so the consumer can tell the endpoint.
  async terminate(id: string): Promise<Subscription | null> {
    const sub = this.ctx.storage.kv.get<Subscription>(SUB + id) ?? null;
    if (sub) this.ctx.storage.kv.delete(SUB + id);
    return sub;
  }

  // The live subscriptions to one event type. The consumer applies each one's
  // filter, then calls addPending for those that match.
  async subscribersOf(name: EventName): Promise<Subscription[]> {
    const now = Date.now();
    return this.subs().filter((s) => s.name === name && s.expiresAt > now);
  }

  // Hands one event (its place in the stream) to these subscriptions. Returns
  // the IDs that still need it delivered: newly handed, or handed before and
  // still pending (a retried publish whose deliveries may not have been
  // queued). Those already delivered are left out, so a repeat never sends
  // a delivered event again.
  async addPending(ids: string[], pubSeq: number): Promise<string[]> {
    const due: string[] = [];
    for (const id of ids) {
      const sub = await this.get(id);
      if (!sub) continue;
      if (pubSeq > sub.head) {
        sub.head = pubSeq;
        sub.pending.push(pubSeq);
        // Too many in flight: the oldest is given up on (abandoned, as after
        // its last retry), so the cursor can move on.
        if (sub.pending.length > MAX_PENDING) sub.pending.shift();
        this.save(sub);
        due.push(id);
      } else if (sub.pending.includes(pubSeq)) {
        due.push(id);
      }
    }
    return due;
  }

  // One delivery is over: acknowledged by the endpoint, or abandoned (a final
  // refusal, or retries exhausted). Either way the cursor can move past it.
  async resolve(id: string, pubSeq: number, outcome: { ok: true } | { ok: false; error: DeliveryError }): Promise<void> {
    const sub = this.ctx.storage.kv.get<Subscription>(SUB + id);
    if (!sub) return;
    sub.pending = sub.pending.filter((p) => p !== pubSeq);
    this.recordOutcome(sub, outcome);
    this.save(sub);
  }

  // A delivery failed but will be retried: only the status changes.
  async noteFailure(id: string, error: DeliveryError): Promise<void> {
    const sub = this.ctx.storage.kv.get<Subscription>(SUB + id);
    if (!sub) return;
    this.recordOutcome(sub, { ok: false, error });
    this.save(sub);
  }

  private recordOutcome(sub: Subscription, outcome: { ok: true } | { ok: false; error: DeliveryError }): void {
    const now = Date.now();
    if (outcome.ok) {
      sub.lastDeliveryAt = now;
      sub.lastError = null;
      sub.failedSince = null;
    } else {
      sub.lastError = outcome.error;
      sub.failedSince ??= now;
    }
  }

  // --- Lapsed subscriptions ---------------------------------------------------
  // The alarm is set for the soonest expiry. Like UserState's, it checks
  // instead of trusting the alarm, because an alarm can arrive late or twice.
  // This object has no other alarm, so nothing else moves it.
  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const sub of this.subs()) if (sub.expiresAt <= now) this.ctx.storage.kv.delete(SUB + sub.id);
    for (const [key, until] of this.ctx.storage.kv.list<number>({ prefix: VERIFIED })) if (until <= now) this.ctx.storage.kv.delete(key);
    await this.scheduleCleanup();
  }

  private async scheduleCleanup(): Promise<void> {
    const next = Math.min(...this.subs().map((s) => s.expiresAt));
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
  }
}

// The company's object. Its name comes only from the verified company (the
// request's tenant context, or a queue message's re-checked envelope), never
// from anything a client sends.
export function companyEvents(orgId: string): DurableObjectStub<CompanyEvents> {
  return env.COMPANY_EVENTS.getByName(tenantObjectName({ orgId, userId: "-" }, "company"));
}
