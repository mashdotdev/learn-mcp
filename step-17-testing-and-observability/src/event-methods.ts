// THE EVENTS EXTENSION'S METHODS (step 15): events/list, events/poll,
// events/subscribe and events/unsubscribe, registered on each request's
// server like tasks/* (src/report-tasks.ts), so every handler closes over
// that request's verified tenant context. The SDK has no Events runtime, so
// this file speaks the wire format itself
// (spec: https://github.com/modelcontextprotocol/ext-events).
//
// WHO MAY SUBSCRIBE. Any member of the company, to either event: the same
// people who can see orders and sales through the tools. The company and the
// subscriber come only from the token, never from the request. Every
// events/* request passes the /mcp gate, which re-reads membership, so a
// removed member's poll or refresh is refused there; webhook deliveries
// re-check it themselves (src/event-consumer.ts).
//
// Unlike tasks/*, these methods don't require the client to declare the
// extension: the spec only says a client MAY, and ChatGPT's webhook client
// (built on the draft spec) may not.
import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { companyEvents, type EventArguments, type Subscription, watermark } from "./company-events";
import { forTenant } from "./db";
import { currentNetwork, sendDeliveries, matches } from "./event-consumer";
import { checkArguments, EVENTS_EXTENSION, eventDescriptors, type EventName, isEventName } from "./events";
import { decodeEventCursor, encodeEventCursor, readStream, streamHead } from "./outbox";
import { type TenantContext, tenantEnvelope } from "./tenant";
import { checkAddresses, checkCallbackUrl, secretBytes, verifyEndpoint } from "./webhooks";

// The spec's error codes (its Error Handling table).
// (Forbidden, -32024, is sent to webhooks in a "terminated" message by
// src/event-consumer.ts; here the /mcp gate refuses non-members first.)
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
// ChatGPT's draft-era page says -32015; the final spec says -32027.
const CALLBACK_ENDPOINT_ERROR = -32027;

// How often a poller should come back, and the most events one poll returns.
const NEXT_POLL_MS = 30_000;
const DEFAULT_MAX_EVENTS = 50;
const MAX_EVENTS = 100;

// Webhook subscription lifetimes. Default a day, the spec's recommended
// ceiling for a finite grant; at most 7 days, even for a client that asks for
// no expiry (refreshBefore: null), so an abandoned subscription is always
// cleaned up; at least 5 minutes, so nobody can make us handle a refresh
// every second.
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 7 * DEFAULT_TTL_MS;
const MIN_TTL_MS = 5 * 60 * 1000;
// A resuming subscriber gets at most this many events replayed at once.
const MAX_REPLAY = 100;

// --- What the client sends -----------------------------------------------------------
const Name = z.string().min(1).max(100);
const Args = z.record(z.string(), z.unknown()).optional();
const Cursor = z.string().max(500).nullable().optional();
const MaxAge = z.number().int().positive().optional();

const ListParams = z.object({ cursor: z.string().max(500).optional() }).optional();
const PollParams = z.object({
  name: Name,
  arguments: Args,
  cursor: Cursor,
  maxAgeMs: MaxAge,
  maxEvents: z.number().int().positive().optional(),
});
const SubscribeParams = z.object({
  name: Name,
  arguments: Args,
  delivery: z.object({ mode: z.string().max(20), url: z.string().max(2000), secret: z.string().max(200) }),
  cursor: Cursor,
  maxAgeMs: MaxAge,
  // A suggestion, in milliseconds; null asks for no expiry.
  ttlMs: z.number().int().positive().nullable().optional(),
});
const UnsubscribeParams = z.object({
  name: Name,
  arguments: Args,
  delivery: z.object({ mode: z.string().max(20).optional(), url: z.string().max(2000) }),
});

// --- Subscription identity ---------------------------------------------------------------

// JSON with keys in a fixed order, so {a, b} and {b, a} are the same
// arguments.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// The spec's derived ID: the same (subscriber, URL, event, arguments) always
// gives the same ID, and anything else a different one. The subscriber is
// part of it, so one member can never address another's subscription, and
// knowing an ID grants nothing: no method accepts one.
export async function subscriptionId(userId: string, url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical([userId, url, name, args])));
  return `sub_${[...new Uint8Array(hash)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// The grant for a suggested lifetime (see the limits above).
export function grantTtl(suggested: number | null | undefined): number {
  // Omitted: the default. null (no expiry): the longest we grant.
  if (suggested === undefined) return DEFAULT_TTL_MS;
  if (suggested === null) return MAX_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, suggested));
}

// --- Registration ----------------------------------------------------------------------------

export function registerEventMethods(server: McpServer, ctx: TenantContext): void {
  const log = (method: string, outcome: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event: "events_call", method, orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, outcome, ...extra }));
  const fail = (code: number, message: string, data?: unknown) => new ProtocolError(code, message, data);
  // A subscription cap reached: the user's own, or the company's.
  const tooMany = (reason: "limit" | "company_limit") =>
    reason === "limit"
      ? fail(RESOURCE_EXHAUSTED, "You have too many event subscriptions. Remove one with events/unsubscribe first.", { limit: "subscriptions" })
      : fail(RESOURCE_EXHAUSTED, "This company has as many event subscriptions as it may have. Ask a colleague to remove one they no longer need.", { limit: "company_subscriptions" });
  const handle =
    <P>(method: string, work: (params: P) => Promise<Record<string, unknown>>) =>
    async (params: P) => {
      try {
        return { resultType: "complete", ...(await work(params)) };
      } catch (err) {
        if (err instanceof ProtocolError) {
          log(method, "refused", { code: err.code });
          throw err;
        }
        log(method, "failed", { error: (err as Error).name });
        throw fail(ProtocolErrorCode.InternalError, "Events are unavailable because of a temporary server problem. Try again shortly.");
      }
    };

  // The event type and its arguments, or the spec's error.
  const resolveType = (name: string, rawArgs: unknown): { name: EventName; args: EventArguments } => {
    if (!isEventName(name)) throw fail(NOT_FOUND, `No event type named ${JSON.stringify(name)}. events/list shows the available ones.`, { kind: "event" });
    const checked = checkArguments(name, rawArgs);
    if (!checked.ok) throw fail(ProtocolErrorCode.InvalidParams, `Invalid arguments for ${name}: ${checked.problem}`);
    return { name, args: checked.args };
  };

  // --- events/list ---
  server.server.setRequestHandler(
    "events/list",
    { params: ListParams },
    handle("events/list", async () => {
      log("events/list", "ok");
      return { events: eventDescriptors() };
    }),
  );

  // --- events/poll ---
  // No state on the server: the cursor says where this person is in this
  // event type's stream. A cursor that isn't theirs (another person's, another
  // company's, another event's, or made up) is not an error: they start from
  // now and are told events may have been skipped.
  server.server.setRequestHandler(
    "events/poll",
    { params: PollParams },
    handle("events/poll", async (p: z.infer<typeof PollParams>) => {
      const { name, args } = resolveType(p.name, p.arguments);
      const limit = Math.min(p.maxEvents ?? DEFAULT_MAX_EVENTS, MAX_EVENTS);
      const result = await forTenant(
        ctx,
        async (db) => {
          const head = await streamHead(db, ctx.orgId);
          if (p.cursor === null || p.cursor === undefined) {
            return { events: [], cursor: head, truncated: false, hasMore: false };
          }
          const from = decodeEventCursor(ctx, name, p.cursor);
          if (from === null || from > head) return { events: [], cursor: head, truncated: true, hasMore: false };
          const page = await readStream(db, ctx.orgId, name, from, {
            limit,
            ...(p.maxAgeMs ? { maxAgeMs: p.maxAgeMs } : {}),
            matches: (e) => matches({ name, arguments: args }, e),
          });
          return { events: page.events.map((e) => e.occurrence), cursor: page.lastRead, truncated: page.truncated, hasMore: page.hasMore };
        },
        { readOnly: true },
      );
      log("events/poll", "ok", { name, events: result.events.length, truncated: result.truncated });
      return {
        events: result.events,
        cursor: encodeEventCursor(ctx, name, result.cursor),
        truncated: result.truncated,
        hasMore: result.hasMore,
        nextPollMs: NEXT_POLL_MS,
      };
    }),
  );

  // --- events/subscribe (webhook) ---
  server.server.setRequestHandler(
    "events/subscribe",
    { params: SubscribeParams },
    handle("events/subscribe", async (p: z.infer<typeof SubscribeParams>) => {
      if (p.delivery.mode !== "webhook") {
        throw fail(UNSUPPORTED, "events/subscribe is for webhook delivery. For poll, call events/poll; push isn't offered.", {
          feature: "deliveryMode",
          value: p.delivery.mode,
        });
      }
      const { name, args } = resolveType(p.name, p.arguments);
      if (!secretBytes(p.delivery.secret)) {
        throw fail(ProtocolErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes.");
      }
      // The callback address: checked here, and again before every delivery.
      const url = checkCallbackUrl(p.delivery.url);
      if (!url.ok) throw fail(ProtocolErrorCode.InvalidParams, url.problem);
      const callback = url.url.href;
      const id = await subscriptionId(ctx.userId, callback, name, args);
      const stub = companyEvents(ctx.orgId);
      // Step 17 (risk 3): the caps first, so a caller at a cap makes the
      // server send nothing at all: no DNS lookup, no verification POST.
      const room = await stub.hasRoom(ctx.userId, id);
      if (!room.ok) throw tooMany(room.reason);
      const addresses = await checkAddresses(url.url, currentNetwork());
      if (!addresses.ok) {
        if (addresses.reason === "private") throw fail(ProtocolErrorCode.InvalidParams, "delivery.url must not point to a private, local or reserved address.");
        throw fail(CALLBACK_ENDPOINT_ERROR, "The callback URL's host couldn't be resolved.", { reason: "connection_refused" });
      }

      // Before any delivery: prove the endpoint wants them (once per person
      // and URL a day).
      if (!(await stub.isVerified(ctx.userId, callback))) {
        const verified = await verifyEndpoint(callback, id, p.delivery.secret, currentNetwork());
        if (!verified.ok) {
          throw fail(CALLBACK_ENDPOINT_ERROR, "The callback endpoint didn't confirm it wants these deliveries.", { reason: verified.error });
        }
        await stub.markVerified(ctx.userId, callback);
      }

      // Where a new subscription starts, and what it must catch up on.
      const existing = await stub.get(id);
      const start = await forTenant(
        ctx,
        async (db) => {
          const head = await streamHead(db, ctx.orgId);
          if (existing || p.cursor === null || p.cursor === undefined) return { startAt: head, replay: [] as number[], truncated: false };
          const from = decodeEventCursor(ctx, name, p.cursor);
          if (from === null || from > head) return { startAt: head, replay: [], truncated: true };
          const page = await readStream(db, ctx.orgId, name, from, {
            limit: MAX_REPLAY,
            ...(p.maxAgeMs ? { maxAgeMs: p.maxAgeMs } : {}),
            matches: (e) => matches({ name, arguments: args }, e),
          });
          // More than one batch behind: start after what is replayed and say
          // the rest was skipped.
          return { startAt: page.lastRead, replay: page.events.map((e) => e.pubSeq), truncated: page.truncated || page.hasMore };
        },
        { readOnly: true },
      );

      const ttl = grantTtl(p.ttlMs);
      const saved = await stub.upsert({
        id,
        orgId: ctx.orgId,
        userId: ctx.userId,
        name,
        arguments: args,
        url: callback,
        secret: p.delivery.secret,
        expiresAt: Date.now() + ttl,
        startAt: start.startAt,
        replay: start.replay,
      });
      if (!saved.ok) throw tooMany(saved.reason);
      // A new subscription resuming from a cursor: queue what it missed.
      if (saved.created) {
        for (const pubSeq of start.replay) await sendDeliveries(tenantEnvelope(ctx), [id], pubSeq);
      }
      log("events/subscribe", saved.created ? "created" : "refreshed", { name, subscriptionId: id, replayed: start.replay.length });
      return {
        id,
        refreshBefore: new Date(saved.subscription.expiresAt).toISOString(),
        cursor: encodeEventCursor(ctx, name, watermark(saved.subscription)),
        truncated: start.truncated,
        ...(saved.created ? {} : { deliveryStatus: deliveryStatus(saved.subscription) }),
      };
    }),
  );

  // --- events/unsubscribe ---
  // Idempotent: removing a subscription that isn't there (already removed,
  // lapsed, or never made) answers the same, so it tells nothing.
  server.server.setRequestHandler(
    "events/unsubscribe",
    { params: UnsubscribeParams },
    handle("events/unsubscribe", async (p: z.infer<typeof UnsubscribeParams>) => {
      const { name, args } = resolveType(p.name, p.arguments);
      const url = checkCallbackUrl(p.delivery.url);
      const callback = url.ok ? url.url.href : p.delivery.url;
      const removed = await companyEvents(ctx.orgId).remove(await subscriptionId(ctx.userId, callback, name, args), ctx.userId);
      log("events/unsubscribe", removed ? "removed" : "not_found", { name });
      return {};
    }),
  );

  // The extension, in server/discover's capabilities. ChatGPT's page (written
  // for the draft spec) looks for a top-level `events` key instead; the SDK's
  // type doesn't know that key, so it is added past the type.
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} }, ...({ events: {} } as object) });
}

function deliveryStatus(sub: Subscription) {
  return {
    active: true,
    lastDeliveryAt: sub.lastDeliveryAt ? new Date(sub.lastDeliveryAt).toISOString() : null,
    lastError: sub.lastError,
    ...(sub.failedSince ? { failedSince: new Date(sub.failedSince).toISOString() } : {}),
  };
}
