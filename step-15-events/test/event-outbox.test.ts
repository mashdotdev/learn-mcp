// Events end to end (step 15), against your step-15-dev branch, through /mcp
// the way a client calls it:
//   - create_order writes order.created in the order's own transaction, and
//     a refused order writes nothing;
//   - sales.threshold_reached fires once, when a month crosses the target;
//   - events/poll reads only the caller's company, and a cursor from another
//     company is useless;
//   - webhook subscriptions are checked (mode, URL, private addresses),
//     verified with a challenge, delivered signed, the same webhook-id on a
//     duplicate delivery, and ended when the subscriber leaves the company.
// The network is a fake (no real webhook is ever called). The queue messages
// are handed to the consumer directly, so the tests don't wait on the queue.
// Skipped without a DATABASE_URL (see vitest.config.ts).
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { companyEvents } from "../src/company-events";
import { handleEventsQueue, useNetworkForTests } from "../src/event-consumer";
import { EVENTS_EXTENSION } from "../src/events";
import { sign, type Network } from "../src/webhooks";
import { callMethod, callTool } from "./mcp";
import { connectNewUser, removeMember, type Connection } from "./oauth";
import { withOwnerDb } from "./owner-db";

const HOOK = "https://hooks.stockroom-test.example/mcp-events";
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(42)))}`;
const PLAYBOOK = {
  product_terms: ["Olive oil: minimum order 12 bottles"],
  sign_off_steps: ["Orders over 20000: finance lead"],
};

interface Occurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor?: string;
}
interface Posted {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  raw: string;
}

// A receiver that answers every challenge and records every POST. The
// hooks.stockroom-test.example name resolves to a public address; any other
// host is private (10.0.0.9), so the URL check refuses it.
function fakeNetwork(posted: Posted[], answer: (p: Posted) => Response = () => new Response("ok")): Network {
  return {
    resolve: async (host) => (host === "hooks.stockroom-test.example" ? ["93.184.215.14"] : host.endsWith(".example") ? ["10.0.0.9"] : null),
    fetch: async (input, init) => {
      const raw = String(init?.body ?? "");
      const p: Posted = {
        url: String(input),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: JSON.parse(raw) as Record<string, unknown>,
        raw,
      };
      posted.push(p);
      if (p.body.type === "verification") return Response.json({ challenge: p.body.challenge });
      return answer(p);
    },
  };
}

// One queue message, handed straight to the events consumer.
async function runEventsMessage(body: unknown): Promise<"ack" | "retry"> {
  let outcome: "ack" | "retry" = "ack";
  const message = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: () => {
      outcome = "ack";
    },
    retry: () => {
      outcome = "retry";
    },
  };
  await handleEventsQueue({
    queue: "learn-mcp-step-15-events",
    messages: [message],
    ackAll: () => undefined,
    retryAll: () => undefined,
  } as unknown as MessageBatch);
  return outcome;
}

const outboxOf = (orgId: string) =>
  withOwnerDb(async (db) => {
    const { rows } = await db.query<{ seq: string; pub_seq: string | null; name: string; data: Record<string, unknown>; event_id: string }>(
      "SELECT seq, pub_seq, name, data, event_id FROM event_outbox WHERE org_id = $1 ORDER BY seq",
      [orgId],
    );
    return rows;
  });

// Publishes every unpublished event of a company, the way the consumer does
// after the kick (the real queue may get there first: publishing is
// idempotent).
async function publishAll(c: Connection) {
  for (const row of await outboxOf(c.orgId)) {
    await runEventsMessage({ v: 1, kind: "publish", tenant: { orgId: c.orgId, userId: c.userId, requestId: "test" }, seq: Number(row.seq) });
  }
}

const orderFor = (c: Connection, product = "Saffron 1g", quantity = 1) =>
  callTool(c.token, "create_order", { customer_email: "orders@bluebaydeli.com", items: [{ product, quantity }] });

describe.skipIf(!env.DATABASE_URL)("events", () => {
  let alice: Connection;
  let bob: Connection;
  const made: Connection[] = [];
  const newCompany = async (name: string, withData = true) => {
    const c = await connectNewUser(name);
    made.push(c);
    if (withData) {
      await withOwnerDb(async (db) => {
        await db.query("BEGIN");
        await copyDemoData(db, c.orgId);
        await db.query("COMMIT");
      });
    }
    return c;
  };

  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  beforeAll(async () => {
    alice = await newCompany("Alice Events");
    bob = await newCompany("Bob Events");
  });

  afterAll(async () => {
    const orgs = made.map((c) => c.orgId);
    await withOwnerDb(async (db) => {
      for (const table of ["event_outbox", "company_playbook", "orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  it("advertises the Events extension and lists both event types", async () => {
    const discover = await callMethod<{ capabilities: { extensions?: Record<string, unknown>; events?: unknown } }>(alice.token, "server/discover");
    expect(discover.result?.capabilities.extensions?.[EVENTS_EXTENSION]).toEqual({});
    // ChatGPT's draft-era client looks for a top-level `events` key instead.
    expect(discover.result?.capabilities.events).toEqual({});

    const list = await callMethod<{ events: { name: string; delivery: string[] }[] }>(alice.token, "events/list");
    expect(list.result?.events.map((e) => e.name).sort()).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of list.result?.events ?? []) expect(e.delivery).toEqual(["poll", "webhook"]);
  });

  it("writes one order.created with the order, and nothing for a refused order", async () => {
    // A target far away: no threshold yet.
    expect((await callTool(alice.token, "update_company_playbook", { ...PLAYBOOK, monthly_revenue_target: 9_999_999 })).result?.isError).toBeFalsy();
    const before = await outboxOf(alice.orgId);

    const reply = await orderFor(alice);
    expect(reply.result?.isError).toBeFalsy();
    const order = reply.result?.structuredContent as { order_no: string; order_date: string; total: number };

    const after = await outboxOf(alice.orgId);
    expect(after).toHaveLength(before.length + 1);
    const row = after.at(-1)!;
    expect(row.name).toBe("order.created");
    // Small and actionable: the order's number, date, total, currency and
    // customer name; no email, no lines.
    expect(Object.keys(row.data).sort()).toEqual(["currency", "customer", "order_date", "order_no", "total"]);
    expect(row.data).toMatchObject({ order_no: order.order_no, order_date: order.order_date, total: order.total, customer: expect.any(String) });
    expect(JSON.stringify(row.data)).not.toContain("@");

    // Refused (an unknown product): no order, so no event.
    const refused = await callTool(alice.token, "create_order", {
      customer_email: "orders@bluebaydeli.com",
      items: [{ product: "Saffron 1g", quantity: 1 }, { product: "Gold Bars", quantity: 1 }],
    });
    expect(refused.result?.isError).toBe(true);
    expect(await outboxOf(alice.orgId)).toHaveLength(after.length);
  });

  it("fires sales.threshold_reached once, when the month crosses the target", async () => {
    // Lower the target under what the month has already sold: the next order
    // crosses it.
    await callTool(alice.token, "update_company_playbook", { ...PLAYBOOK, monthly_revenue_target: 0.01 });
    const first = await orderFor(alice);
    const month = (first.result?.structuredContent as { order_date: string }).order_date.slice(0, 7);
    await orderFor(alice);

    const thresholds = (await outboxOf(alice.orgId)).filter((r) => r.name === "sales.threshold_reached");
    expect(thresholds).toHaveLength(1);
    expect(thresholds[0]!.data).toMatchObject({ month, threshold: 0.01 });
    expect(thresholds[0]!.data.total as number).toBeGreaterThan(0);
  });

  it("polls only the caller's company, from now, and refuses another company's cursor quietly", async () => {
    type Poll = { events: Occurrence[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };
    await publishAll(alice);
    const start = await callMethod<Poll>(alice.token, "events/poll", { name: "order.created", cursor: null });
    expect(start.result).toMatchObject({ events: [], truncated: false, nextPollMs: 30000 });

    const reply = await orderFor(alice);
    const orderNo = (reply.result?.structuredContent as { order_no: string }).order_no;
    await publishAll(alice);

    const next = await callMethod<Poll>(alice.token, "events/poll", { name: "order.created", cursor: start.result!.cursor });
    expect(next.result?.events.map((e) => e.data.order_no)).toEqual([orderNo]);
    expect(next.result?.events[0]).toMatchObject({ name: "order.created", eventId: expect.stringMatching(/^[0-9a-f-]{36}$/) });

    // A filter: nothing under a minimum total this high.
    const filtered = await callMethod<Poll>(alice.token, "events/poll", {
      name: "order.created",
      arguments: { min_total: 1_000_000 },
      cursor: start.result!.cursor,
    });
    expect(filtered.result?.events).toEqual([]);

    // Bob, with Alice's cursor: no events, told he starts from now.
    const stolen = await callMethod<Poll>(bob.token, "events/poll", { name: "order.created", cursor: start.result!.cursor });
    expect(stolen.result).toMatchObject({ events: [], truncated: true });
    // And Bob's own stream never holds Alice's order.
    const bobs = await callMethod<Poll>(bob.token, "events/poll", { name: "order.created", cursor: stolen.result!.cursor });
    expect(JSON.stringify(bobs.result?.events)).not.toContain(orderNo);
    // Many round trips to Neon from a laptop.
  }, 120_000);

  it("list_recent_events: newest first, with follow-ups, a page at a time, and only the caller's own cursor", async () => {
    type Recent = { events: { name: string; data: Record<string, unknown>; follow_ups: { tool: string; needs_user_ok: boolean }[] }[]; next_cursor: string | null };
    await publishAll(alice);
    const reply = await callTool(alice.token, "list_recent_events", { limit: 2 });
    expect(reply.result?.isError).toBeFalsy();
    const first = reply.result?.structuredContent as Recent;
    expect(first.events).toHaveLength(2);
    expect(first.next_cursor).not.toBeNull();
    for (const e of first.events) {
      expect(e.follow_ups.length).toBeGreaterThan(0);
      if (e.name === "order.created") expect(e.follow_ups[0]).toMatchObject({ tool: "list_orders", needs_user_ok: false });
    }
    // The text quotes the data, so a customer name reads as data.
    expect(reply.result?.content[0]?.text).toContain('"order_no":');

    const next = await callTool(alice.token, "list_recent_events", { limit: 2, cursor: first.next_cursor });
    const second = next.result?.structuredContent as Recent;
    expect(second.events.length).toBeGreaterThan(0);
    // No overlap between pages.
    const ids = (r: Recent) => r.events.map((e) => JSON.stringify(e.data));
    expect(ids(second).some((id) => ids(first).includes(id))).toBe(false);

    // Only order.created, when asked.
    const orders = (await callTool(alice.token, "list_recent_events", { name: "order.created" })).result?.structuredContent as Recent;
    expect(orders.events.every((e) => e.name === "order.created")).toBe(true);

    // Alice's cursor is no use to Bob; his own list has none of her events.
    const stolen = await callTool(bob.token, "list_recent_events", { limit: 2, cursor: first.next_cursor });
    expect(stolen.result?.isError).toBe(true);
    const bobs = (await callTool(bob.token, "list_recent_events", {})).result?.structuredContent as Recent;
    for (const e of first.events) expect(JSON.stringify(bobs.events)).not.toContain(e.data.order_no as string);
  }, 120_000);

  it("refuses a bad subscription: another mode, plain http, a private address", async () => {
    const posted: Posted[] = [];
    restore = useNetworkForTests(fakeNetwork(posted));
    const subscribe = (delivery: Record<string, unknown>) =>
      callMethod(alice.token, "events/subscribe", { name: "order.created", delivery: { secret: SECRET, ...delivery } });

    expect((await subscribe({ mode: "push", url: HOOK })).error?.code).toBe(-32026);
    expect((await subscribe({ mode: "webhook", url: "http://hooks.stockroom-test.example/x" })).error?.code).toBe(-32602);
    expect((await subscribe({ mode: "webhook", url: "https://intranet.example/x" })).error?.code).toBe(-32602);
    expect((await subscribe({ mode: "webhook", url: "https://169.254.169.254/latest" })).error?.code).toBe(-32602);
    expect((await subscribe({ mode: "webhook", url: HOOK, secret: "hunter2" })).error?.code).toBe(-32602);
    // Nothing was ever sent to any of them.
    expect(posted).toEqual([]);
  });

  it("verifies the endpoint, delivers signed, and sends a duplicate with the same webhook-id", async () => {
    const posted: Posted[] = [];
    restore = useNetworkForTests(fakeNetwork(posted));

    const sub = await callMethod<{ id: string; refreshBefore: string; cursor: string }>(alice.token, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: HOOK, secret: SECRET },
    });
    expect(sub.error).toBeUndefined();
    expect(sub.result?.id).toMatch(/^sub_/);
    expect(posted.filter((p) => p.body.type === "verification")).toHaveLength(1);

    // Subscribing again refreshes the same subscription, with no second challenge.
    const again = await callMethod<{ id: string }>(alice.token, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: HOOK, secret: SECRET },
    });
    expect(again.result?.id).toBe(sub.result?.id);
    expect(posted.filter((p) => p.body.type === "verification")).toHaveLength(1);

    const reply = await orderFor(alice);
    const orderNo = (reply.result?.structuredContent as { order_no: string }).order_no;
    const row = (await outboxOf(alice.orgId)).find((r) => r.data.order_no === orderNo)!;
    const tenant = { orgId: alice.orgId, userId: alice.userId, requestId: "test" };
    await runEventsMessage({ v: 1, kind: "publish", tenant, seq: Number(row.seq) });
    const pubSeq = Number((await outboxOf(alice.orgId)).find((r) => r.seq === row.seq)!.pub_seq);

    // The same delivery message twice, as an at-least-once queue may do.
    const deliver = { v: 1, kind: "deliver", tenant, subscriptionId: sub.result!.id, pubSeq };
    await runEventsMessage(deliver);
    const deliveries = posted.filter((p) => p.body.eventId === row.event_id);
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
    // Once delivered, a duplicate message sends nothing more...
    await runEventsMessage(deliver);
    await runEventsMessage(deliver);
    expect(posted.filter((p) => p.body.eventId === row.event_id)).toHaveLength(deliveries.length);
    // ...and a duplicate publish (the sweeper and the kick both, say) keeps
    // the event's place and queues no delivery for it again.
    await runEventsMessage({ v: 1, kind: "publish", tenant, seq: Number(row.seq) });
    expect(Number((await outboxOf(alice.orgId)).find((r) => r.seq === row.seq)!.pub_seq)).toBe(pubSeq);
    expect(await companyEvents(alice.orgId).addPending([sub.result!.id], pubSeq)).toEqual([]);
    // Any copy that did go out (two at the very same moment, say) is the
    // same message to the receiver: same webhook-id and eventId, so it keeps
    // the first and ignores the rest.
    expect(new Set(deliveries.map((p) => p.headers["webhook-id"])).size).toBe(1);
    for (const p of deliveries) {
      expect(p.url).toBe(HOOK);
      expect(p.headers["x-mcp-subscription-id"]).toBe(sub.result!.id);
      expect(p.body).toMatchObject({ name: "order.created", data: { order_no: orderNo } });
      // Signed with the subscriber's secret, over id.timestamp.body.
      const expected = await sign(SECRET, p.headers["webhook-id"]!, Number(p.headers["webhook-timestamp"]), p.raw);
      expect(p.headers["webhook-signature"]!.split(" ")).toContain(expected);
    }

    // Unsubscribed: nothing more is delivered, and unsubscribing again is fine.
    const off = { name: "order.created", delivery: { mode: "webhook", url: HOOK } };
    // An empty result ({} plus the protocol's own resultType and _meta).
    for (let i = 0; i < 2; i++) {
      const reply = await callMethod<Record<string, unknown>>(alice.token, "events/unsubscribe", off);
      expect(reply.error).toBeUndefined();
      expect(Object.keys(reply.result ?? {}).filter((k) => k !== "resultType" && k !== "_meta")).toEqual([]);
    }
    const count = posted.length;
    await runEventsMessage(deliver);
    expect(posted).toHaveLength(count);
  }, 120_000);

  it("never delivers to another company's subscriber", async () => {
    const posted: Posted[] = [];
    restore = useNetworkForTests(fakeNetwork(posted));
    // Bob subscribes; Alice orders.
    const sub = await callMethod<{ id: string }>(bob.token, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: `${HOOK}/bob`, secret: SECRET },
    });
    expect(sub.error).toBeUndefined();
    const reply = await orderFor(alice);
    const orderNo = (reply.result?.structuredContent as { order_no: string }).order_no;
    await publishAll(alice);
    expect(posted.some((p) => p.raw.includes(orderNo))).toBe(false);

    // A delivery message naming Bob's subscription but Alice's company finds
    // no such subscription in Alice's company object.
    const row = (await outboxOf(alice.orgId)).find((r) => r.data.order_no === orderNo)!;
    await runEventsMessage({
      v: 1,
      kind: "deliver",
      tenant: { orgId: alice.orgId, userId: alice.userId, requestId: "test" },
      subscriptionId: sub.result!.id,
      pubSeq: Number(row.pub_seq),
    });
    expect(posted.some((p) => p.raw.includes(orderNo))).toBe(false);
  });

  it("ends a subscription when its owner leaves the company", async () => {
    const posted: Posted[] = [];
    restore = useNetworkForTests(fakeNetwork(posted));
    const carol = await newCompany("Carol Leaves", false);
    const sub = await callMethod<{ id: string }>(carol.token, "events/subscribe", {
      name: "sales.threshold_reached",
      delivery: { mode: "webhook", url: `${HOOK}/carol`, secret: SECRET },
    });
    expect(sub.error).toBeUndefined();

    await removeMember(carol);
    const deliver = {
      v: 1,
      kind: "deliver",
      tenant: { orgId: carol.orgId, userId: carol.userId, requestId: "test" },
      subscriptionId: sub.result!.id,
      pubSeq: 1,
    };
    await runEventsMessage(deliver);
    const terminated = posted.filter((p) => p.body.type === "terminated");
    expect(terminated).toHaveLength(1);
    expect(terminated[0]!.body).toMatchObject({ error: { code: -32024 } });

    // Gone: a later delivery sends nothing at all.
    const count = posted.length;
    await runEventsMessage(deliver);
    expect(posted).toHaveLength(count);
  });
});
