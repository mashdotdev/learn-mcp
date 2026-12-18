// The plan check on every tool call, monthly usage, get_my_plan and the
// upgrade link (step 20, src/plan-check.ts, src/company-usage.ts).
//
// Payment itself (Checkout, the webhook, processing each event once) is
// tested in test/billing.test.ts; this file is about what a company's plan
// lets it do, and how the server says so.
import { env, exports } from "cloudflare:workers";
import Stripe from "stripe";
import { afterAll, describe, expect, it } from "vitest";
import { type StripeApi, useStripeForTests } from "../src/billing";
import { LINK_KEY } from "../src/confirm";
import { checkAmounts, companyUsage, monthOf, resetsOn } from "../src/company-usage";
import { isLargeShare } from "../src/plan-check";
import { PLANS } from "../src/plans";
import { callTool, type ToolReply } from "./mcp";
import { ALL_SCOPES, type Connection, connectNewUser, givePlan } from "./oauth";
import { withOwnerDb } from "./owner-db";

const PROTOCOL_VERSION = "2026-07-28";
const FORM_CLIENT = { elicitation: { form: {} } };
const URL_CLIENT = { elicitation: { url: {} } };
const rand = () => crypto.randomUUID().replace(/-/g, "");
const textOf = (r: ToolReply | Raw) => r.result?.content?.map((c) => c.text).join("\n") ?? "";

interface Raw {
  result?: {
    resultType?: string;
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    inputRequests?: Record<string, { method: string; params: { mode?: string; message: string; url?: string; requestedSchema?: unknown } }>;
    requestState?: string;
  };
}

// One raw tools/call, so a test controls the capabilities and the retry.
let nextId = 1;
async function call(token: string, name: string, args: Record<string, unknown>, capabilities: Record<string, unknown>, retry: { inputResponses?: Record<string, unknown>; requestState?: string } = {}): Promise<Raw> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": capabilities },
        name,
        arguments: args,
        ...retry,
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return JSON.parse(json ?? "{}") as Raw;
}

// A Stripe stand-in that counts the Checkout sessions it makes.
function fakeStripe() {
  const made: string[] = [];
  const api = {
    prices: { list: async ({ lookup_keys }: { lookup_keys: string[] }) => ({ data: [{ id: `price_${lookup_keys[0]}`, lookup_key: lookup_keys[0] }] }) },
    checkout: {
      sessions: {
        create: async () => {
          const id = `cs_test_${rand()}`;
          made.push(id);
          return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
        },
        expire: async (id: string) => ({ id }),
      },
    },
  };
  // A fake with only the calls billing.ts makes, so the cast is deliberate.
  return { stripe: api as unknown as StripeApi, made };
}

// =====================================================================================

describe("the monthly limit rule (no database)", () => {
  const limits = PLANS.starter.limits;
  const none = { toolCalls: 0, aiSearches: 0, reportMonths: 0, importRows: 0 };

  it("counts what fits, refuses what doesn't, and counts all or nothing", () => {
    expect(checkAmounts({ ...none, toolCalls: 2_999 }, limits, { toolCalls: 1 })).toEqual({ ok: true, used: { ...none, toolCalls: 3_000 } });
    expect(checkAmounts({ ...none, toolCalls: 3_000 }, limits, { toolCalls: 1 })).toEqual({ ok: false, meter: "toolCalls", used: 3_000, limit: 3_000, amount: 1 });
    // The call fits, the search doesn't: neither is counted.
    expect(checkAmounts({ ...none, aiSearches: 300 }, limits, { toolCalls: 1, aiSearches: 1 })).toMatchObject({ ok: false, meter: "aiSearches" });
  });

  it("counts calendar months in UTC and resets on the 1st", () => {
    expect(monthOf(Date.UTC(2026, 11, 31, 23, 59))).toBe("2026-12");
    expect(resetsOn("2026-12")).toBe("2027-01-01");
    expect(resetsOn("2027-01")).toBe("2027-02-01");
  });

  it("calls an action large when it uses over a quarter of the plan's monthly limit", () => {
    expect(isLargeShare("team", "reportMonths", 12)).toBe(true); // 12 of 36
    expect(isLargeShare("team", "reportMonths", 9)).toBe(false); // exactly a quarter
    expect(isLargeShare("enterprise", "reportMonths", 12)).toBe(false);
  });
});

describe.skipIf(!env.DATABASE_URL)("the plan check on every tool call, on Neon", () => {
  const made: string[] = [];
  const company = async (name: string, plan: Parameters<typeof connectNewUser>[2] = {}) => {
    const c = await connectNewUser(name, ALL_SCOPES, plan);
    made.push(c.orgId);
    return c;
  };
  const myPlan = async (c: Connection) => (await callTool(c.token, "get_my_plan", {})).result?.structuredContent as {
    plan: { id: string } | null;
    usable: boolean;
    meters: { meter: string; used: number; limit: number | null }[];
  };
  const used = async (c: Connection, meter: string) => (await myPlan(c)).meters.find((m) => m.meter === meter)?.used;

  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const t of ["stripe_events", "checkout_sessions", "company_plans", "reports"]) {
        await db.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [made]);
      }
    });
  });

  it("refuses every tool but three for a company with no plan, before the tool runs, and counts nothing", async () => {
    const c = await company("No Plan", { plan: null });
    const refused = await callTool(c.token, "list_orders", {});
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.structuredContent).toMatchObject({ plan_required: true, status: null, plans_url: `${env.BETTER_AUTH_URL}/plans` });
    expect(textOf(refused)).toContain("list_orders did nothing");
    expect(textOf(refused)).toContain("upgrade_plan");

    // The three that always work.
    expect((await callTool(c.token, "list_my_companies", {})).result?.isError).toBeFalsy();
    const plan = await myPlan(c);
    expect(plan).toMatchObject({ plan: null, usable: false });
    expect(plan.meters.every((m) => m.used === 0 && m.limit === null)).toBe(true);
    const { stripe } = fakeStripe();
    const restore = useStripeForTests(stripe);
    try {
      expect((await callTool(c.token, "upgrade_plan", { plan: "team" })).result?.structuredContent).toMatchObject({ kind: "checkout", plan: "team" });
    } finally {
      restore();
    }
  });

  it("counts each call, and at the month's limit refuses with when it resets and where to upgrade", async () => {
    const c = await company("Starter at the limit", { plan: "starter" });
    expect(await used(c, "toolCalls")).toBe(0); // get_my_plan itself is free
    // Use up all but two of Starter's 3,000 calls.
    await companyUsage(c).take({ toolCalls: 2_998 });
    expect((await callTool(c.token, "list_orders", {})).result?.isError).toBeFalsy();
    expect((await callTool(c.token, "list_orders", {})).result?.isError).toBeFalsy();

    const refused = await callTool(c.token, "list_orders", {});
    expect(refused.result?.isError).toBe(true);
    const month = monthOf(Date.now());
    expect(refused.result?.structuredContent).toEqual({
      limit_reached: "toolCalls",
      plan: "starter",
      used: 3_000,
      limit: 3_000,
      needed: 1,
      resets_on: resetsOn(month),
      plans_url: `${env.BETTER_AUTH_URL}/plans`,
    });
    expect(textOf(refused)).toContain(`has used all 3,000 of its tool calls for ${month}`);
    expect(textOf(refused)).toContain(`resets on ${resetsOn(month)}`);

    // Still free: see the plan, and change it.
    const plan = await myPlan(c);
    expect(plan.meters.find((m) => m.meter === "toolCalls")).toEqual({ meter: "toolCalls", label: "tool calls", used: 3_000, limit: 3_000 });
  });

  it("stops tools when the subscription lapses, and keeps them working while Stripe retries the card", async () => {
    const c = await company("Lapsed", { plan: "team" });
    await givePlan(c.orgId, "team", "canceled");
    const refused = await callTool(c.token, "list_orders", {});
    expect(refused.result?.structuredContent).toMatchObject({ plan_required: true, status: "canceled" });
    expect(textOf(refused)).toContain("its subscription is canceled");
    await givePlan(c.orgId, "team", "past_due");
    expect((await callTool(c.token, "list_orders", {})).result?.isError).toBeFalsy();
  });

  it("changes the plan only when Stripe's webhook says so, and the very next call sees it", async () => {
    const c = await company("Pays", { plan: null });
    // Refused, and the company's usage object now remembers "no plan".
    expect((await callTool(c.token, "list_orders", {})).result?.isError).toBe(true);

    const sessionId = `cs_test_${rand()}`;
    await withOwnerDb((db) => db.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, 'team', $3)", [c.orgId, sessionId, c.userId]));
    const payload = JSON.stringify({
      id: `evt_${rand()}`,
      object: "event",
      created: Math.floor(Date.now() / 1000),
      type: "checkout.session.completed",
      data: { object: { id: sessionId, object: "checkout.session", mode: "subscription", status: "complete", payment_status: "paid", subscription: `sub_${rand()}`, customer: `cus_${rand()}`, metadata: {}, client_reference_id: null } },
    });
    const header = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: env.STRIPE_WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
    const response = await exports.default.fetch("http://example.com/stripe/webhook", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
    expect(await response.json()).toEqual({ received: true, outcome: "applied" });

    // No waiting for the copy to expire: the webhook dropped it.
    expect((await callTool(c.token, "list_orders", {})).result?.isError).toBeFalsy();
    expect((await myPlan(c)).plan?.id).toBe("team");
  });

  it("counts each company's usage in its own object: one at its limit never stops another", async () => {
    const [a, b] = await Promise.all([company("Usage A", { plan: "starter" }), company("Usage B", { plan: "starter" })]);
    await callTool(a.token, "get_my_plan", {});
    await companyUsage(a).take({ toolCalls: 3_000 });
    expect((await callTool(a.token, "list_orders", {})).result?.isError).toBe(true);
    expect((await callTool(b.token, "list_orders", {})).result?.isError).toBeFalsy();
    expect(await used(b, "toolCalls")).toBe(1);
    expect(await used(a, "toolCalls")).toBe(3_000);
  });

  // Step 20, prompt 5: the company's object takes one call at a time, with
  // no await between checking and counting, so a burst can't slip past.
  it("lets twenty calls at once use only what is left: exactly ten of them, with ten left", async () => {
    const c = await company("Burst", { plan: "starter" });
    await companyUsage(c).take({ toolCalls: 2_990 });
    const replies = await Promise.all(Array.from({ length: 20 }, () => callTool(c.token, "get_company_settings", {})));
    const passed = replies.filter((r) => !r.result?.isError);
    const limited = replies.filter((r) => r.result?.structuredContent?.limit_reached === "toolCalls");
    expect(passed).toHaveLength(10);
    expect(limited).toHaveLength(10);
    expect(await used(c, "toolCalls")).toBe(3_000);
  });

  it("counts a burst exactly in the object itself, whatever order the calls land in", async () => {
    const c = await company("Burst object", { plan: "starter" });
    await callTool(c.token, "get_my_plan", {});
    await companyUsage(c).take({ toolCalls: 2_990 });
    const results = await Promise.all(Array.from({ length: 20 }, () => companyUsage(c).take({ toolCalls: 1 })));
    expect(results.filter((r) => r.kind === "ok")).toHaveLength(10);
    expect(results.filter((r) => r.kind === "limit")).toHaveLength(10);
    expect((await companyUsage(c).usage()).used.toolCalls).toBe(3_000);
  });

  describe("a large share of the plan", () => {
    it("refuses a report bigger than what is left this month, before starting anything", async () => {
      const c = await company("Starter report", { plan: "starter" });
      const refused = await callTool(c.token, "start_sales_report", {});
      expect(refused.result?.structuredContent).toMatchObject({ limit_reached: "reportMonths", limit: 6, needed: 12 });
      expect(textOf(refused)).toContain("has 6 of its 6 report-months left");
      expect(await used(c, "reportMonths")).toBe(0);
    });

    it("asks first, saying how much of the month's limit a year-long report uses, and counts it only once confirmed", async () => {
      const c = await company("Team report", { plan: "team" });
      // A host with forms: form-mode elicitation, stating the share.
      const asked = await call(c.token, "start_sales_report", {}, FORM_CLIENT);
      expect(asked.result?.resultType).toBe("input_required");
      const question = asked.result?.inputRequests?.confirm;
      expect(question?.params.mode).toBe("form");
      expect(question?.params.message).toContain("12 of the 36 report-months left this month (33% of the Team plan's monthly 36)");
      // A host without forms: the two-call fallback says the same.
      const fallback = await callTool(c.token, "start_sales_report", {}, undefined, { confirm: false });
      expect(fallback.result?.structuredContent).toMatchObject({ confirmation_required: true });
      expect(String(fallback.result?.structuredContent?.summary)).toContain("33% of the Team plan's monthly 36");
      expect(await used(c, "reportMonths")).toBe(0);

      // Confirmed: started and counted. The same report again is already
      // running, so it isn't counted twice.
      const started = await callTool(c.token, "start_sales_report", {});
      expect(started.result?.structuredContent).toMatchObject({ outcome: "started" });
      expect(await used(c, "reportMonths")).toBe(12);
      const again = await callTool(c.token, "start_sales_report", {});
      expect(again.result?.structuredContent).toMatchObject({ outcome: "already_running" });
      expect(await used(c, "reportMonths")).toBe(12);
    });

    it("says in the import confirmation how many of the month's import rows it uses", async () => {
      const c = await company("Starter import", { plan: "starter" });
      const csv = "customer_email,order_date,product,quantity,unit_price\nnobody@example.com,2026-01-05,Nothing,1,1.00";
      const asked = await callTool(c.token, "bulk_import_orders", { csv }, undefined, { confirm: false });
      expect(String(asked.result?.structuredContent?.summary)).toContain("1 of the 2,000 import rows left this month");
      expect(await used(c, "importRows")).toBe(0);
    });
  });

  describe("upgrading from the chat", () => {
    it("asks the host to open Stripe's page (URL mode, never a form), and takes the answer only as 'opened'", async () => {
      const c = await company("Upgrades", { plan: null });
      const { stripe, made: sessions } = fakeStripe();
      const restore = useStripeForTests(stripe);
      try {
        const first = await call(c.token, "upgrade_plan", { plan: "team" }, URL_CLIENT);
        expect(first.result?.resultType).toBe("input_required");
        const link = first.result?.inputRequests?.[LINK_KEY];
        expect(link?.method).toBe("elicitation/create");
        expect(link?.params).toMatchObject({ mode: "url", url: `https://checkout.stripe.com/c/pay/${sessions[0]}` });
        expect(link?.params.requestedSchema).toBeUndefined();
        expect(link?.params.message).toContain("Card details go only to Stripe");
        const requestState = first.result?.requestState;
        expect(requestState).toMatch(/^v1\./);

        // Opened: no second session, and no plan until Stripe says so.
        const opened = await call(c.token, "upgrade_plan", { plan: "team" }, URL_CLIENT, { requestState, inputResponses: { [LINK_KEY]: { action: "accept" } } });
        expect(opened.result?.structuredContent).toMatchObject({ kind: "opened", plan: "team" });
        expect(textOf(opened)).toContain("Nothing has changed yet");
        expect(sessions).toHaveLength(1);
        expect((await myPlan(c)).plan).toBeNull();

        const declined = await call(c.token, "upgrade_plan", { plan: "team" }, URL_CLIENT, { requestState, inputResponses: { [LINK_KEY]: { action: "decline" } } });
        expect(declined.result?.structuredContent).toMatchObject({ kind: "not_opened" });

        // A forged or swapped state is refused, and starts nothing.
        const forged = await call(c.token, "upgrade_plan", { plan: "team" }, URL_CLIENT, { requestState: `${requestState}x`, inputResponses: { [LINK_KEY]: { action: "accept" } } });
        expect(forged.result?.isError).toBe(true);
        const otherPlan = await call(c.token, "upgrade_plan", { plan: "enterprise" }, URL_CLIENT, { requestState, inputResponses: { [LINK_KEY]: { action: "accept" } } });
        expect(otherPlan.result?.structuredContent).toMatchObject({ confirmation_refused: "mismatch" });
        expect(sessions).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it("gives a host without URL mode the plain link instead", async () => {
      const c = await company("Plain link", { plan: null });
      const { stripe, made: sessions } = fakeStripe();
      const restore = useStripeForTests(stripe);
      try {
        const reply = await call(c.token, "upgrade_plan", { plan: "starter" }, FORM_CLIENT);
        expect(reply.result?.resultType).toBe("complete");
        expect(reply.result?.structuredContent).toMatchObject({ kind: "checkout", url: `https://checkout.stripe.com/c/pay/${sessions[0]}`, trial_days: 14 });
      } finally {
        restore();
      }
    });
  });
});
