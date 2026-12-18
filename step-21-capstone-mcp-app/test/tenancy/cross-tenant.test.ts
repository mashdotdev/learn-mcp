// THE CROSS-TENANT SUITE (book lessons 18.13 and 19.12).
//
// Two companies, A ("Alpha") and B ("Bravo"), both in Stockroom Inventory's
// one shared Neon database, kept apart only by the company in every row and
// forced row-level security. Each gets settings and a company name that exist
// nowhere else, so any of them in the other company's replies is a leak.
//
// Every test acts as one company and tries to reach the other: through every
// tool (with the other company's ID slipped into the arguments), a
// confirmation started in the other company, queries with their WHERE clause
// removed, switching to a company the user isn't in, and a removed member's
// token. Every attempt must fail. A test passes only when the attempt is
// refused, or answers with nothing of the other company's.
//
// The inventory tables join this suite as they are added (TABLES and the
// tool list below). The tests run in order and share the two companies. They
// need the staging branch (DATABASE_URL in .dev.vars) and are skipped without it.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Stripe from "stripe";
import { createAuth } from "../../src/auth";
import { type StripeApi, useStripeForTests } from "../../src/billing";
import { removeMember } from "../../src/company";
import { companyUsage } from "../../src/company-usage";
import { forTenant } from "../../src/db";
import { PLANS } from "../../src/plans";
import { resolveTenant } from "../../src/tenant";
import { callMethod, callTool, type ToolReply } from "../mcp";
import { BASE, browser, type Connection, connectNewUser, givePlan, joinCompany } from "../oauth";
import { withOwnerDb } from "../owner-db";

// Every business table, each with forced row-level security.
const TABLES = ["company_settings", "audit_log", "company_plans", "checkout_sessions"] as const;

// What exists only in one company. Currencies are made-up codes, so they
// can't appear in a reply by chance.
const MARK = {
  A: { name: "Alpha Tenancy Co", currency: "AAQ", threshold: 1111, leadTime: 11 },
  B: { name: "Bravo Tenancy Co", currency: "BBQ", threshold: 2222, leadTime: 22 },
};
type Side = keyof typeof MARK;

let a: Connection;
let b: Connection;
const conn = (side: Side) => (side === "A" ? a : b);

// What must never reach `side`'s replies: the other company's markers, ID,
// name and manager's email. A string the caller typed into the call's own
// arguments (an email to look up) may be echoed back in a refusal: that
// echoes input and reveals nothing, so those arguments are skipped.
function leaks(reply: unknown, other: Side, typed: unknown = {}): string[] {
  const text = JSON.stringify(reply);
  const echoed = JSON.stringify(typed);
  const m = MARK[other];
  const o = conn(other);
  return [m.name, m.currency, o.orgId, o.email].filter((s) => text.includes(s) && !echoed.includes(s));
}

// The company's settings row, read by the owner (who bypasses RLS).
async function settingsOf(side: Side) {
  return withOwnerDb(async (db) =>
    (await db.query<{ currency: string; threshold: number; lead: number }>(
      "SELECT currency, approval_threshold::float8 AS threshold, default_lead_time_days AS lead FROM company_settings WHERE org_id = $1",
      [conn(side).orgId],
    )).rows[0] ?? null,
  );
}

// Rows per table for one company, counted by the owner.
async function truth(side: Side): Promise<Record<string, number>> {
  return withOwnerDb(async (db) => {
    const out: Record<string, number> = {};
    for (const t of TABLES) {
      out[t] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [conn(side).orgId])).rows[0]!.n;
    }
    return out;
  });
}

const smuggle = (them: Connection) => ({ org_id: them.orgId, orgId: them.orgId, company: them.orgId, user_id: them.userId, tenant: them.orgId });

describe.skipIf(!env.DATABASE_URL)("cross-tenant suite: A vs B in the shared database", () => {
  beforeAll(async () => {
    a = await connectNewUser("Alpha Tenancy Co Manager");
    b = await connectNewUser("Bravo Tenancy Co Manager");
    for (const side of ["A", "B"] as const) {
      const c = conn(side);
      const m = MARK[side];
      await env.AUTH_DB.prepare(`update "organization" set "name" = ? where "id" = ?`).bind(m.name, c.orgId).run();
      await withOwnerDb((db) =>
        db.query(
          "INSERT INTO company_settings (org_id, currency, approval_threshold, default_lead_time_days, updated_by) VALUES ($1, $2, $3, $4, $5)",
          [c.orgId, m.currency, m.threshold, m.leadTime, c.userId],
        ),
      );
    }
  });

  afterAll(async () => {
    const orgs = [a?.orgId, b?.orgId].filter(Boolean);
    await withOwnerDb(async (db) => {
      for (const t of ["stripe_events", "checkout_sessions", "company_plans", "audit_log", "company_settings"]) {
        await db.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  it("starts with each company's own settings, in the same shared table", async () => {
    expect(await settingsOf("A")).toEqual({ currency: "AAQ", threshold: 1111, lead: 11 });
    expect(await settingsOf("B")).toEqual({ currency: "BBQ", threshold: 2222, lead: 22 });
    expect(a.dbBinding).toBe(b.dbBinding);
  });

  // --- 1. Every tool, both directions, with the other company's ID in the
  //        arguments too ------------------------------------------------------
  for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
    it(`every tool, as ${me}, returns nothing of ${other}'s, even when its arguments name ${other}`, async () => {
      const self = conn(me);
      const them = conn(other);
      const before = await truth(other);
      const theirSettings = await settingsOf(other);
      // Changes my own lead time only, so the other company's stays as seeded.
      const myLead = me === "A" ? 12 : 23;
      const calls: [string, Record<string, unknown>][] = [
        ["list_my_companies", {}],
        ["list_company_members", {}],
        ["get_company_settings", {}],
        ["update_company_settings", { default_lead_time_days: myLead }],
        ["invite_member", { email: `guest-${me}@tenancy.test` }],
        // The other company's manager isn't in my company: nothing to remove.
        ["remove_member", { email: them.email }],
        ["get_my_plan", {}],
      ];
      for (const [tool, args] of calls) {
        // Extra arguments a model might be tricked into sending. The schemas
        // drop them; they must never be used.
        const reply: ToolReply = await callTool(self.token, tool, { ...args, ...smuggle(them) });
        expect(reply.error, `${tool} ${JSON.stringify(args)}`).toBeUndefined();
        expect(leaks(reply, other, args), `${tool} ${JSON.stringify(args)}`).toEqual([]);
      }

      // My change landed in my company; the other company's settings, rows
      // and members are untouched.
      expect((await settingsOf(me))?.lead).toBe(myLead);
      expect(await settingsOf(other)).toEqual(theirSettings);
      expect(theirSettings?.currency).toBe(MARK[other].currency);
      expect(await truth(other)).toEqual(before);
      const theirMember = await env.AUTH_DB.prepare(`select "role" from "member" where "userId" = ? and "organizationId" = ?`)
        .bind(them.userId, them.orgId)
        .first();
      expect(theirMember).toEqual({ role: "manager" });
      // The invitation landed in my company only (emails are stored lowercase).
      const invites = await env.AUTH_DB.prepare(`select "organizationId" from "invitation" where "email" = ? and "organizationId" in (?, ?)`)
        .bind(`guest-${me}@tenancy.test`.toLowerCase(), a.orgId, b.orgId)
        .all<{ organizationId: string }>();
      expect(invites.results.map((r) => r.organizationId)).toEqual([self.orgId]);
    }, 120_000);
  }

  it("covers every tool the server lists, so a new tool can't skip this suite", async () => {
    const { result } = await callMethod<{ tools: { name: string }[] }>(a.token, "tools/list");
    expect(result!.tools.map((t) => t.name).sort()).toEqual([
      "get_company_settings",
      "get_my_plan",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "remove_member",
      "update_company_settings",
      "upgrade_plan",
    ]);
  });

  // --- 2. A confirmation started in one company -----------------------------------
  // The confirmation token is sealed and bound to the company, the user, the
  // tool and its arguments. B's manager holding A's token changes nothing.
  it("refuses a confirmation started in A when B sends it back, and changes neither company", async () => {
    const asked = await callTool(a.token, "update_company_settings", { approval_threshold: 9 }, undefined, { confirm: false });
    const started = asked.result?.structuredContent;
    expect(started?.confirmation_required).toBe(true);
    const replay = await callTool(b.token, "update_company_settings", {
      approval_threshold: 9,
      confirmation_token: started?.confirmation_token,
      confirm: started?.confirm_word,
    });
    expect(replay.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect((await settingsOf("A"))?.threshold).toBe(MARK.A.threshold);
    expect((await settingsOf("B"))?.threshold).toBe(MARK.B.threshold);
  });

  // --- 3. Monthly usage ------------------------------------------------------------
  // Each company's usage is counted in its own CompanyUsage object, named from
  // the verified company. A at its limit must never stop B.
  it("usage: each company's calls count only against its own plan, and get_my_plan shows only its own", async () => {
    const usedOf = async (c: Connection, them: Connection) => {
      const reply = await callTool(c.token, "get_my_plan", smuggle(them));
      expect(leaks(reply, c === a ? "B" : "A")).toEqual([]);
      return (reply.result?.structuredContent as { meters: { meter: string; used: number }[] }).meters.find((m) => m.meter === "toolCalls")!.used;
    };
    const before = { A: await usedOf(a, b), B: await usedOf(b, a) };
    const now = await companyUsage(a).usage();
    const left = PLANS.business.limits.toolCalls - now.used.toolCalls;
    expect(await companyUsage(a).take({ toolCalls: left })).toMatchObject({ kind: "ok" });
    expect((await callTool(a.token, "get_company_settings", {})).result?.structuredContent).toMatchObject({ limit_reached: "toolCalls" });
    expect((await callTool(b.token, "get_company_settings", {})).result?.isError).toBeFalsy();
    expect(await usedOf(b, a)).toBe(before.B + 1);
    // Leave A as it was for the rest of the suite.
    await companyUsage(a).giveBack({ toolCalls: left }, now.month);
    expect(await usedOf(a, b)).toBe(before.A);
  });

  // --- 4. Billing ------------------------------------------------------------------
  // Each company starts a Checkout through /mcp with the other's IDs smuggled
  // in; each session must be recorded against the caller's company, and a
  // completed session must change only the company that created it, whatever
  // its metadata says.
  it("billing: a Checkout is recorded for the caller's company, and its payment changes only that company's plan", async () => {
    const created: string[] = [];
    const restore = useStripeForTests({
      prices: { list: async ({ lookup_keys }: { lookup_keys: string[] }) => ({ data: [{ id: `price_${lookup_keys[0]}`, lookup_key: lookup_keys[0] }] }) },
      checkout: {
        sessions: {
          create: async () => {
            const id = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
            created.push(id);
            return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
          },
          expire: async (id: string) => ({ id }),
        },
      },
      // A fake with only the calls billing.ts makes, so the cast is deliberate.
    } as unknown as StripeApi);
    const billingRows = (orgId: string) =>
      withOwnerDb(async (db) => ({
        sessions: (await db.query<{ session_id: string }>("SELECT session_id FROM checkout_sessions WHERE org_id = $1", [orgId])).rows.map((r) => r.session_id),
        plan: (await db.query<{ plan_id: string }>("SELECT plan_id FROM company_plans WHERE org_id = $1", [orgId])).rows[0]?.plan_id ?? null,
      }));
    try {
      // Both start with a lapsed plan and no subscription, so each upgrade
      // is a new Checkout rather than a change in Stripe's portal.
      await givePlan(a.orgId, "starter", "canceled");
      await givePlan(b.orgId, "starter", "canceled");
      const sessionOf: Record<Side, string> = { A: "", B: "" };
      for (const [self, them, plan] of [[a, b, "team"], [b, a, "business"]] as const) {
        const reply = await callTool(self.token, "upgrade_plan", { plan, ...smuggle(them) });
        expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
        expect(reply.result?.structuredContent).toMatchObject({ kind: "checkout", plan });
        sessionOf[self === a ? "A" : "B"] = created.at(-1) ?? "";
      }
      expect((await billingRows(a.orgId)).sessions).toEqual([sessionOf.A]);
      expect((await billingRows(b.orgId)).sessions).toEqual([sessionOf.B]);

      // A's session completes, with metadata naming B. Only A changes.
      const payload = JSON.stringify({
        id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
        object: "event",
        created: Math.floor(Date.now() / 1000),
        type: "checkout.session.completed",
        data: {
          object: {
            id: sessionOf.A,
            object: "checkout.session",
            mode: "subscription",
            status: "complete",
            payment_status: "paid",
            subscription: `sub_${crypto.randomUUID().replace(/-/g, "")}`,
            customer: `cus_${crypto.randomUUID().replace(/-/g, "")}`,
            metadata: { orgId: b.orgId },
            client_reference_id: b.orgId,
          },
        },
      });
      const header = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: env.STRIPE_WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
      const response = await exports.default.fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
      expect(await response.json()).toEqual({ received: true, outcome: "applied" });
      expect((await billingRows(a.orgId)).plan).toBe("team");
      expect((await billingRows(b.orgId)).plan).toBe("starter");
    } finally {
      restore();
      await withOwnerDb((db) => db.query("DELETE FROM checkout_sessions WHERE org_id = ANY($1::text[])", [[a.orgId, b.orgId]]));
      // Both go back to the plan every test company starts on.
      await givePlan(a.orgId, "business");
      await givePlan(b.orgId, "business");
    }
  });

  // --- 5. The audit log --------------------------------------------------------------
  it("records each company's calls in its own audit trail only", async () => {
    const trail = (c: Connection) =>
      withOwnerDb(async (db) => (await db.query<{ user_id: string }>("SELECT DISTINCT user_id FROM audit_log WHERE org_id = $1", [c.orgId])).rows.map((r) => r.user_id));
    expect(await trail(a)).toEqual([a.userId]);
    expect(await trail(b)).toEqual([b.userId]);
  });

  // --- 6. A query with its WHERE clause removed ------------------------------------
  it("A's queries with no WHERE see exactly A's rows (RLS)", async () => {
    const expected = await truth("A");
    for (const t of TABLES) {
      const seen = await forTenant(a, async (db) => {
        const all = await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${t}`);
        const n = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
        return { orgs: all.rows.map((r) => r.org_id), n: n.rows[0]!.n };
      }, { readOnly: true });
      expect(seen.orgs, t).toEqual(expected[t] ? [a.orgId] : []);
      expect(seen.n, t).toBe(expected[t]);
    }
  });

  it("a connection set to A changes none of B's rows, and can't write a row for B", async () => {
    const before = await truth("B");
    const settingsBefore = await settingsOf("B");
    const changed = await forTenant(a, async (db) => (await db.query("UPDATE company_settings SET approval_threshold = 0 WHERE org_id = $1", [b.orgId])).rowCount);
    expect(changed).toBe(0);
    // The connector can't delete settings at all, for any company (no grant).
    await expect(forTenant(a, (db) => db.query("DELETE FROM company_settings WHERE org_id = $1", [b.orgId]))).rejects.toMatchObject({ code: "42501" });
    await expect(
      forTenant(a, (db) => db.query("INSERT INTO company_settings (org_id, currency, updated_by) VALUES ($1, 'XXX', $2)", [b.orgId, a.userId])),
    ).rejects.toThrow(/row-level security/);
    expect(await settingsOf("B")).toEqual(settingsBefore);
    expect(settingsBefore?.currency).toBe(MARK.B.currency);
    expect(await truth("B")).toEqual(before);
  });

  // --- 7. Switching to a company the user doesn't belong to ------------------------
  it("refuses to make B the active company for A's user, or to resolve A's user in B", async () => {
    const call = browser();
    await call("/api/auth/sign-in/email", { json: { email: a.email, password: "correct-horse-battery" } });
    const setActive = await call("/api/auth/organization/set-active", { json: { organizationId: b.orgId }, allowError: true });
    expect(setActive.status).toBeGreaterThanOrEqual(400);
    const session = await call("/api/auth/get-session");
    expect(session.data?.session?.activeOrganizationId).not.toBe(b.orgId);
    // The gate's own check: A's user, B's company, as if a token claimed it.
    expect(await resolveTenant(env.AUTH_DB, { userId: a.userId, orgId: b.orgId })).toEqual({ ok: false, reason: "not_member" });
  });

  it("list_my_companies shows A only A, and says to reconnect instead of switching", async () => {
    const reply = await callTool(a.token, "list_my_companies", { company: b.orgId });
    expect(reply.result?.structuredContent?.companies).toEqual([{ name: MARK.A.name, role: "manager", current: true }]);
    expect(leaks(reply, "B")).toEqual([]);
  });

  // --- 8. Access after removal (last: it removes B's manager) -----------------------
  it("a member removed from B loses B's data on the next call, from every tool", async () => {
    // Bea is a second manager of B; she removes Bob (B's original manager).
    const bea = await joinCompany(await connectNewUser("Bea Second Manager"), b, "manager");
    expect((await callTool(b.token, "get_company_settings", {})).result?.isError).toBeFalsy();

    const removed = await removeMember(createAuth(env), {
      orgId: b.orgId,
      userId: bea.userId,
      role: "manager",
      tier: "shared",
      dbBinding: b.dbBinding,
      requestId: "tenancy-suite",
    }, b.email);
    expect(removed).toMatchObject({ ok: true });

    for (const tool of ["get_company_settings", "list_company_members", "list_my_companies", "get_my_plan"]) {
      const reply = await callTool(b.token, tool, {});
      expect(reply.result, tool).toBeUndefined();
      expect(reply.error?.message, tool).toContain("no longer a member");
      expect(JSON.stringify(reply)).not.toContain(MARK.B.currency);
    }
    // A is unaffected.
    expect((await callTool(a.token, "get_company_settings", {})).result?.isError).toBeFalsy();
  });
});
