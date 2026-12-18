// Work with no person behind it runs under its own service identity, with the
// least it needs (AGENTS.md "Authority at run time"; db/migrations/0004).
//
// Stripe's webhook is the only such job. Its lookup runs as the
// stockroom_billing role: it may find which company one Checkout session or
// one subscription belongs to, by that ID, and nothing else. Against the
// staging branch.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { forLookup, forTenant } from "../src/db";
import { STRIPE_WEBHOOK } from "../src/service-identity";
import { tenantForJob } from "../src/tenant";
import { connectNewUser } from "./oauth";
import { withOwnerDb } from "./owner-db";

describe.skipIf(!env.DATABASE_URL)("the Stripe webhook's service identity", () => {
  async function companyWithSession() {
    const c = await connectNewUser("Webhook Company");
    const sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
    await withOwnerDb((db) =>
      db.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, 'team', $3)", [c.orgId, sessionId, c.userId]),
    );
    return { c, sessionId };
  }

  it("runs as stockroom_billing, and only inside its own transaction", async () => {
    const { c, sessionId } = await companyWithSession();
    const as = await forLookup(STRIPE_WEBHOOK, sessionId, async (db) => (await db.query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u);
    expect(as).toBe("stockroom_billing");
    // Everyone else is still the connector.
    const ctx = (await tenantForJob(env.AUTH_DB, c.orgId))!;
    const normal = await forTenant(ctx, async (db) => (await db.query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u);
    expect(normal).toBe("stockroom_app");
  });

  it("finds the company of the one session it was given, and no other", async () => {
    const { c, sessionId } = await companyWithSession();
    const other = await companyWithSession();
    const found = await forLookup(STRIPE_WEBHOOK, sessionId, async (db) => (await db.query<{ org_id: string }>("SELECT org_id FROM checkout_sessions")).rows);
    // Every session in the table is there, but the lookup shows only its own.
    expect(found).toEqual([{ org_id: c.orgId }]);
    expect(found).not.toContainEqual({ org_id: other.c.orgId });
  });

  it("can't read a company's settings, audit log or plan, or write anything", async () => {
    const { c, sessionId } = await companyWithSession();
    const attempts = [
      ["SELECT * FROM company_settings WHERE org_id = $1", [c.orgId]],
      ["SELECT * FROM audit_log WHERE org_id = $1", [c.orgId]],
      ["SELECT plan_id, status FROM company_plans WHERE org_id = $1", [c.orgId]],
      ["SELECT created_by FROM checkout_sessions WHERE org_id = $1", [c.orgId]],
      ["UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1", [c.orgId]],
    ] as const;
    for (const [sql, params] of attempts) {
      await expect(forLookup(STRIPE_WEBHOOK, sessionId, (db) => db.query(sql, [...params])), sql).rejects.toThrow(/permission denied|read-only/);
    }
  });
});
