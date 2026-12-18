// Plans and payment (step 20, prompt 3): Stripe Checkout started on the
// server for the signed-in company, and Stripe's webhook as the only thing
// that changes a company's plan.
//
// No test talks to Stripe. Checkout uses a fake Stripe client with the same
// shape; the webhook tests sign their own events with the test webhook
// secret (vitest.config.ts), exactly as Stripe signs real ones, and post
// them to /stripe/webhook.
//
// The first block needs no database. The rest use your step-20-dev branch.
import { env, exports } from "cloudflare:workers";
import Stripe from "stripe";
import { afterAll, describe, expect, it } from "vitest";
import { checkTestKey, getCompanyPlan, startCheckout, type StripeApi, useStripeForTests } from "../src/billing";
import { PLANS } from "../src/plans";
import { withConnectorNoTenant } from "./connector-db";
import { callTool } from "./mcp";
import { ALL_SCOPES, connectNewUser, joinCompany, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";

const rand = () => crypto.randomUUID().replace(/-/g, "");
const now = () => Math.floor(Date.now() / 1000);

// --- Stripe-shaped events, signed like Stripe signs them ---------------------------

function stripeEvent(type: string, object: Record<string, unknown>, created = now()) {
  return {
    id: `evt_${rand()}`,
    object: "event",
    api_version: "2026-11-18.endive",
    created,
    type,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: { object },
  };
}

function checkoutSession(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    subscription: `sub_${rand()}`,
    customer: `cus_${rand()}`,
    metadata: {},
    client_reference_id: null,
    ...extra,
  };
}

function subscription(id: string, lookupKey: string, status = "active", periodEnd = now() + 30 * 86400) {
  return {
    id,
    object: "subscription",
    status,
    items: { object: "list", data: [{ id: `si_${rand()}`, object: "subscription_item", price: { id: `price_${rand()}`, lookup_key: lookupKey }, current_period_end: periodEnd }] },
  };
}

async function deliver(event: object, { secret = env.STRIPE_WEBHOOK_SECRET, timestamp, body }: { secret?: string; timestamp?: number; body?: string } = {}) {
  const payload = JSON.stringify(event);
  const header = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret, timestamp, cryptoProvider: Stripe.createSubtleCryptoProvider() });
  const response = await exports.default.fetch("http://example.com/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": header },
    // `body` sends different bytes from the ones signed: a tampered request.
    body: body ?? payload,
  });
  const text = await response.text();
  return { status: response.status, outcome: response.status === 200 ? (JSON.parse(text) as { outcome: string }).outcome : null, text };
}

// --- A fake Stripe client for Checkout --------------------------------------------

function fakeStripe() {
  const calls = { checkouts: [] as Record<string, unknown>[], expired: [] as string[], portals: [] as Record<string, unknown>[] };
  const api = {
    prices: { list: async ({ lookup_keys }: { lookup_keys: string[] }) => ({ data: [{ id: `price_${lookup_keys[0]}`, lookup_key: lookup_keys[0] }] }) },
    checkout: {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          calls.checkouts.push(params);
          const id = `cs_test_${rand()}`;
          return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
        },
        expire: async (id: string) => {
          calls.expired.push(id);
          return { id };
        },
      },
    },
    subscriptions: { retrieve: async (id: string) => ({ id, items: { data: [{ id: "si_current" }] } }) },
    billingPortal: {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          calls.portals.push(params);
          return { url: "https://billing.stripe.com/p/session/test_portal" };
        },
      },
    },
  };
  // A fake with only the calls billing.ts makes, so the cast is deliberate.
  return { stripe: api as unknown as StripeApi, calls };
}

// ===================================================================================

describe("the Stripe webhook's front door (no database)", () => {
  it("answers only POST", async () => {
    const response = await exports.default.fetch("http://example.com/stripe/webhook");
    expect(response.status).toBe(405);
  });

  it("refuses a request with no signature, a wrong secret, an old timestamp, or changed bytes, before reading anything", async () => {
    const event = stripeEvent("checkout.session.completed", checkoutSession(`cs_test_${rand()}`));
    const unsigned = await exports.default.fetch("http://example.com/stripe/webhook", { method: "POST", body: JSON.stringify(event) });
    expect(unsigned.status).toBe(400);
    expect((await deliver(event, { secret: "whsec_someoneelsessecret0000000000" })).status).toBe(400);
    // Older than the 5-minute tolerance: a captured request replayed later.
    expect((await deliver(event, { timestamp: now() - 3600 })).status).toBe(400);
    // Signed one thing, sent another.
    const tampered = JSON.stringify({ ...event, data: { object: { ...event.data.object, payment_status: "no_payment_required" } } });
    const refused = await deliver(event, { body: tampered });
    expect(refused.status).toBe(400);
    // Says nothing about why.
    expect(refused.text).toBe("Invalid signature.");
  });

  it("acknowledges an event type it doesn't act on, so Stripe doesn't retry it", async () => {
    const reply = await deliver(stripeEvent("invoice.paid", { id: `in_${rand()}`, object: "invoice" }));
    expect(reply).toMatchObject({ status: 200, outcome: "ignored" });
  });
});

describe("test mode only (no database)", () => {
  it("refuses a live key and a missing one, and accepts a test key", () => {
    expect(() => checkTestKey("sk_live_0123456789abcdef")).toThrow(/test-mode key/);
    expect(() => checkTestKey("rk_live_0123456789abcdef")).toThrow(/test-mode key/);
    expect(() => checkTestKey(undefined)).toThrow(/not set/);
    expect(() => checkTestKey("replace-with-your-stripe-test-secret-key")).toThrow(/not set/);
    expect(checkTestKey("sk_test_0123456789abcdef")).toBe("sk_test_0123456789abcdef");
  });
});

describe("the plans page (no database)", () => {
  it("shows every plan with its price and limits, and no checkout", async () => {
    const response = await exports.default.fetch("http://example.com/plans");
    expect(response.status).toBe(200);
    const html = await response.text();
    for (const plan of Object.values(PLANS)) {
      expect(html).toContain(plan.name);
      expect(html).toContain(`$${plan.priceCents / 100} a month`);
      expect(html).toContain(plan.limits.toolCalls.toLocaleString("en-US"));
    }
    // Payment never starts from a page anyone can open (lesson 20.15).
    expect(html).not.toMatch(/checkout\.stripe\.com|<form/i);
    expect((await exports.default.fetch("http://example.com/billing/done")).status).toBe(200);
  });
});

// ===================================================================================

describe.skipIf(!env.DATABASE_URL)("plans and payment, on Neon", () => {
  const made: string[] = [];
  const company = () => {
    const orgId = `test-billing-${rand()}`;
    made.push(orgId);
    return { orgId, userId: `user-${rand()}`.slice(0, 40) };
  };
  const owner = <T>(sql: string, params: unknown[] = []) => withOwnerDb(async (db) => (await db.query(sql, params)).rows as T[]);
  // A Checkout the server recorded for a company, as startCheckout does.
  const recordSession = async (orgId: string, planId: string) => {
    const sessionId = `cs_test_${rand()}`;
    await owner("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, 'test-admin')", [orgId, sessionId, planId]);
    return sessionId;
  };
  // A company whose Checkout completed: what the webhook would have stored.
  const subscribed = async (orgId: string, planId: string, status = "active", lastEventCreated = 0) => {
    const subId = `sub_${rand()}`;
    await owner(
      `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_created)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, planId, status, `cus_${rand()}`, subId, lastEventCreated],
    );
    return subId;
  };

  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const table of ["stripe_events", "checkout_sessions", "company_plans"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [made]);
      }
    });
  });

  it("keeps the same three plans in Neon as in src/plans.ts", async () => {
    const rows = await owner<Record<string, unknown>>(
      "SELECT plan_id, name, price_cents, stripe_lookup_key, trial_days, tool_calls, ai_searches, report_months, import_rows, dedicated_database FROM plans ORDER BY price_cents",
    );
    expect(rows).toEqual(
      Object.values(PLANS).map((p) => ({
        plan_id: p.id,
        name: p.name,
        price_cents: p.priceCents,
        stripe_lookup_key: p.stripeLookupKey,
        trial_days: p.trialDays,
        tool_calls: p.limits.toolCalls,
        ai_searches: p.limits.aiSearches,
        report_months: p.limits.reportMonths,
        import_rows: p.limits.importRows,
        dedicated_database: p.dedicatedDatabase,
      })),
    );
  });

  describe("starting a Checkout", () => {
    it("creates the session on the server and records it against the signed-in company, with the trial once", async () => {
      const ctx = company();
      const { stripe, calls } = fakeStripe();
      const start = await startCheckout(ctx, "starter", stripe);
      expect(start).toMatchObject({ kind: "checkout", trialDays: 14, plan: { id: "starter" } });
      expect(calls.checkouts).toHaveLength(1);
      const params = calls.checkouts[0]!;
      expect(params).toMatchObject({
        mode: "subscription",
        line_items: [{ price: "price_stockroom_starter_monthly", quantity: 1 }],
        subscription_data: { trial_period_days: 14 },
        success_url: `${env.BETTER_AUTH_URL}/billing/done`,
        cancel_url: `${env.BETTER_AUTH_URL}/plans`,
      });
      // Nothing that a webhook could later mistake for the company.
      expect(params).not.toHaveProperty("metadata");
      expect(params).not.toHaveProperty("client_reference_id");
      const recorded = await owner<{ org_id: string; plan_id: string; created_by: string }>(
        "SELECT org_id, plan_id, created_by FROM checkout_sessions WHERE session_id = $1",
        [start.kind === "checkout" ? start.url.split("/").pop() : ""],
      );
      expect(recorded).toEqual([{ org_id: ctx.orgId, plan_id: "starter", created_by: ctx.userId }]);
    });

    it("offers no second trial to a company that has used one", async () => {
      const ctx = company();
      await owner("INSERT INTO company_plans (org_id, plan_id, status, trial_used) VALUES ($1, 'starter', 'canceled', true)", [ctx.orgId]);
      const { stripe, calls } = fakeStripe();
      const start = await startCheckout(ctx, "starter", stripe);
      expect(start).toMatchObject({ kind: "checkout", trialDays: 0 });
      expect(calls.checkouts[0]).not.toHaveProperty("subscription_data");
    });

    it("sends a company with a subscription to Stripe's portal to confirm a change, instead of a second subscription", async () => {
      const ctx = company();
      const subId = await subscribed(ctx.orgId, "starter");
      const { stripe, calls } = fakeStripe();
      const start = await startCheckout(ctx, "team", stripe);
      expect(start).toMatchObject({ kind: "portal", plan: { id: "team" }, from: { id: "starter" } });
      expect(calls.checkouts).toHaveLength(0);
      expect(calls.portals[0]).toMatchObject({
        flow_data: { type: "subscription_update_confirm", subscription_update_confirm: { subscription: subId, items: [{ id: "si_current", price: "price_stockroom_team_monthly" }] } },
      });
    });

    it("starts nothing for the plan the company is already on", async () => {
      const ctx = company();
      await subscribed(ctx.orgId, "team");
      const { stripe, calls } = fakeStripe();
      expect(await startCheckout(ctx, "team", stripe)).toMatchObject({ kind: "already", status: "active" });
      expect(calls.checkouts).toHaveLength(0);
      expect(calls.portals).toHaveLength(0);
    });
  });

  describe("the webhook", () => {
    it("applies the plan recorded with the session to the company that created it, never the one in metadata", async () => {
      const a = company();
      const b = company();
      const sessionId = await recordSession(a.orgId, "team");
      // Whoever made the session tried to point it at company B, on Enterprise.
      const event = stripeEvent("checkout.session.completed", checkoutSession(sessionId, { metadata: { orgId: b.orgId, plan: "enterprise" }, client_reference_id: b.orgId }));
      expect(await deliver(event)).toMatchObject({ status: 200, outcome: "applied" });
      expect(await getCompanyPlan(a)).toMatchObject({ planId: "team", status: "active", trialUsed: false });
      expect(await getCompanyPlan(b)).toBeNull();
    });

    it("records a trial when Checkout took no payment", async () => {
      const ctx = company();
      const sessionId = await recordSession(ctx.orgId, "starter");
      expect(await deliver(stripeEvent("checkout.session.completed", checkoutSession(sessionId, { payment_status: "no_payment_required" })))).toMatchObject({ outcome: "applied" });
      expect(await getCompanyPlan(ctx)).toMatchObject({ planId: "starter", status: "trialing", trialUsed: true });
    });

    it("changes nothing for a session this server didn't create", async () => {
      const reply = await deliver(stripeEvent("checkout.session.completed", checkoutSession(`cs_test_${rand()}`)));
      expect(reply).toMatchObject({ status: 200, outcome: "unknown_session" });
    });

    it("processes each event once, however many times Stripe sends it", async () => {
      const ctx = company();
      const sessionId = await recordSession(ctx.orgId, "team");
      const event = stripeEvent("checkout.session.completed", checkoutSession(sessionId));
      const replies = await Promise.all([deliver(event), deliver(event), deliver(event)]);
      expect(replies.map((r) => r.outcome).sort()).toEqual(["applied", "duplicate", "duplicate"]);
      const stored = await owner("SELECT 1 FROM stripe_events WHERE event_id = $1", [event.id]);
      expect(stored).toHaveLength(1);
    });

    it("follows the subscription: a plan change by price, then a cancellation", async () => {
      const ctx = company();
      const subId = await subscribed(ctx.orgId, "starter");
      const t = now();
      expect(await deliver(stripeEvent("customer.subscription.updated", subscription(subId, "stockroom_team_monthly", "active", t + 86400), t))).toMatchObject({ outcome: "applied" });
      expect(await getCompanyPlan(ctx)).toMatchObject({ planId: "team", status: "active", currentPeriodEnd: new Date((t + 86400) * 1000).toISOString() });
      expect(await deliver(stripeEvent("customer.subscription.deleted", subscription(subId, "stockroom_team_monthly", "canceled"), t + 1))).toMatchObject({ outcome: "applied" });
      expect(await getCompanyPlan(ctx)).toMatchObject({ planId: "team", status: "canceled" });
    });

    it("ignores an event older than the change already applied", async () => {
      const ctx = company();
      const subId = await subscribed(ctx.orgId, "team");
      const t = now();
      await deliver(stripeEvent("customer.subscription.updated", subscription(subId, "stockroom_team_monthly", "past_due"), t));
      // Sent earlier, delivered later: Stripe doesn't promise order.
      const late = await deliver(stripeEvent("customer.subscription.updated", subscription(subId, "stockroom_team_monthly", "active"), t - 60));
      expect(late.outcome).toBe("stale");
      expect(await getCompanyPlan(ctx)).toMatchObject({ status: "past_due" });
    });

    it("ignores a subscription that isn't a company's current one, and a price that isn't a plan", async () => {
      const ctx = company();
      const subId = await subscribed(ctx.orgId, "team");
      expect((await deliver(stripeEvent("customer.subscription.updated", subscription(`sub_${rand()}`, "stockroom_enterprise_monthly")))).outcome).toBe("unknown_subscription");
      expect((await deliver(stripeEvent("customer.subscription.updated", subscription(subId, "someone_elses_price")))).outcome).toBe("unknown_price");
      expect(await getCompanyPlan(ctx)).toMatchObject({ planId: "team", status: "active" });
    });
  });

  // Step 20, prompt 5: only an owner or admin pays for the company. Through
  // /mcp, with real sign-ins, so the role comes from the database as in use.
  describe("who may upgrade", () => {
    it("refuses a member, and an admin demoted to member, before anything reaches Stripe", async () => {
      const boss = await connectNewUser("Olga Owner", ALL_SCOPES, { plan: null });
      made.push(boss.orgId);
      const member = await joinCompany(await connectNewUser("Mo Member"), boss, "member");
      const demoted = await joinCompany(await connectNewUser("Dee Demoted"), boss, "admin");
      await setRole(demoted, "member");
      const { stripe, calls } = fakeStripe();
      const restore = useStripeForTests(stripe);
      try {
        for (const who of [member, demoted]) {
          const reply = await callTool(who.token, "upgrade_plan", { plan: "enterprise" });
          expect(reply.result?.isError).toBe(true);
          expect(reply.result?.content[0]?.text).toContain("only company admins can change the company's plan");
        }
        // Nothing was started, nothing recorded, and the plan is unchanged.
        expect(calls.checkouts).toHaveLength(0);
        expect(await owner<{ n: number }>("SELECT count(*)::int AS n FROM checkout_sessions WHERE org_id = $1", [boss.orgId])).toEqual([{ n: 0 }]);
        expect(await getCompanyPlan(boss)).toBeNull();
        // The owner (an admin) may.
        expect((await callTool(boss.token, "upgrade_plan", { plan: "enterprise" })).result?.structuredContent).toMatchObject({ kind: "checkout" });
        expect(calls.checkouts).toHaveLength(1);
      } finally {
        restore();
      }
    });
  });

  describe("the webhook's narrow lookup (stockroom_billing)", () => {
    it("sees only the one session or subscription it was given, only its company, and can change nothing", async () => {
      const a = company();
      const b = company();
      const sessionA = await recordSession(a.orgId, "team");
      await recordSession(b.orgId, "starter");
      const subB = await subscribed(b.orgId, "starter");
      await withConnectorNoTenant(async (db) => {
        const asBilling = async <T>(key: string, sql: string) => {
          await db.query("BEGIN READ ONLY");
          try {
            await db.query("SET LOCAL ROLE stockroom_billing");
            await db.query("SELECT set_config('app.lookup_key', $1, true)", [key]);
            return (await db.query(sql)).rows as T[];
          } finally {
            await db.query("ROLLBACK");
          }
        };
        // Everything it can see, with no WHERE at all: just the one row.
        expect(await asBilling(sessionA, "SELECT org_id, session_id FROM checkout_sessions")).toEqual([{ org_id: a.orgId, session_id: sessionA }]);
        expect(await asBilling(subB, "SELECT org_id FROM company_plans")).toEqual([{ org_id: b.orgId }]);
        // No key, no rows.
        expect(await asBilling("", "SELECT org_id FROM checkout_sessions")).toEqual([]);
        // Not the plan, who created the session, or anything else.
        await expect(asBilling(sessionA, "SELECT plan_id FROM checkout_sessions")).rejects.toMatchObject({ code: "42501" });
        await expect(asBilling(subB, "SELECT status FROM company_plans")).rejects.toMatchObject({ code: "42501" });
        await expect(asBilling(sessionA, "SELECT 1 FROM stripe_events")).rejects.toMatchObject({ code: "42501" });
        // And the connector on its own, with no company, sees none of it.
        expect((await db.query("SELECT org_id FROM checkout_sessions")).rows).toEqual([]);
      });
    });
  });
});
