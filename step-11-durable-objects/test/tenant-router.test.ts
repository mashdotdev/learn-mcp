// The tenant directory and the tenant router (step 7, prompt 4).
//
// Every company has a row in D1's tenants table saying which database holds
// its data; the router (forTenant in src/db.ts) follows it. These tests check
// that only valid rows can exist, that a company without one is refused, that
// the router never falls back to the shared database, and, against Neon, that
// an enterprise company's tools really read its own project while a shared
// company's read the shared one.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { copyDemoData } from "../src/demo-data";
import { resolveTenant } from "../src/tenant";
import { callTool } from "./mcp";
import { type Connection, connectNewUser } from "./oauth";
import { withOwnerDb } from "./owner-db";

const ENTERPRISE = "HYPERDRIVE_ENT_RETAILER";

// What an operator does to move a company to its own database (TENANCY.md),
// once its data is there.
async function setTier(c: Connection, tier: string, dbBinding: string) {
  await env.AUTH_DB.prepare(`update "tenants" set "tier" = ?, "db_binding" = ? where "org_id" = ?`)
    .bind(tier, dbBinding, c.orgId)
    .run();
}

describe("the tenants table", () => {
  it("gives every new company a shared-tier row", async () => {
    const user = await connectNewUser("Nia New");
    const row = await env.AUTH_DB.prepare(`select "tier", "db_binding" as "dbBinding" from "tenants" where "org_id" = ?`)
      .bind(user.orgId)
      .first();
    expect(row).toEqual({ tier: "shared", dbBinding: "HYPERDRIVE" });
  });

  it("refuses rows where the tier and the database don't fit", async () => {
    const user = await connectNewUser("Cy Checks");
    for (const [tier, binding] of [
      ["shared", ENTERPRISE], // a shared company can't point at a dedicated database
      ["enterprise", "HYPERDRIVE"], // an enterprise company can't point at the shared one
      ["enterprise", "hyperdrive_ent_x"], // only the binding shape the router accepts
      ["enterprise", "HYPERDRIVE_ENT_X;DROP"],
      ["gold", "HYPERDRIVE"],
    ]) {
      await expect(setTier(user, tier!, binding!), `${tier} -> ${binding}`).rejects.toThrow(/CHECK constraint/);
    }
  });
});

describe("resolving a company's tier", () => {
  it("reads enterprise and its binding from the tenants row", async () => {
    const user = await connectNewUser("Ent Erprise");
    await setTier(user, "enterprise", ENTERPRISE);
    const resolved = await resolveTenant(env.AUTH_DB, { userId: user.userId, orgId: user.orgId });
    expect(resolved).toMatchObject({ ok: true, ctx: { tier: "enterprise", dbBinding: ENTERPRISE } });
  });

  it("refuses a company with no tenants row, instead of sending it to the shared database", async () => {
    const user = await connectNewUser("Ned Norow");
    await env.AUTH_DB.prepare(`delete from "tenants" where "org_id" = ?`).bind(user.orgId).run();
    expect(await resolveTenant(env.AUTH_DB, { userId: user.userId, orgId: user.orgId })).toEqual({
      ok: false,
      reason: "not_set_up",
    });
    const reply = await callTool(user.token, "describe_schema", {});
    expect(reply.result).toBeUndefined();
    expect(reply.error?.message).toContain("isn't set up");
  });
});

describe("the router", () => {
  it("fails closed for a binding of the wrong shape or one the Worker doesn't have", async () => {
    await expect(forTenant({ orgId: "x", dbBinding: "DB" }, async () => 1)).rejects.toThrow(/Unknown database binding/);
    await expect(forTenant({ orgId: "x", dbBinding: "HYPERDRIVE_ENT_NOPE" }, async () => 1)).rejects.toThrow(
      /No Hyperdrive binding HYPERDRIVE_ENT_NOPE or secret HYPERDRIVE_ENT_NOPE_URL/,
    );
  });
});

describe.skipIf(!env.DATABASE_URL || !env.DATABASE_URL_ENT_RETAILER)("routing to the right Neon database", () => {
  let ent: Connection;
  let shared: Connection;

  beforeAll(async () => {
    ent = await connectNewUser("Retail Enterprise");
    shared = await connectNewUser("Small Distributor");
    await setTier(ent, "enterprise", ENTERPRISE);
    // The enterprise company's data goes only into its own project.
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await copyDemoData(db, ent.orgId);
      await db.query("COMMIT");
    }, env.DATABASE_URL_ENT_RETAILER);
  });

  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const table of ["orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [ent.orgId]);
      }
    }, env.DATABASE_URL_ENT_RETAILER);
  });

  it("reads the enterprise company's orders from its own project, through the same tool", async () => {
    const reply = await callTool(ent.token, "list_orders", { limit: 5 });
    expect(reply.result?.isError).toBeFalsy();
    expect((reply.result?.structuredContent?.orders as unknown[]).length).toBe(5);
  });

  it("keeps the shared database empty of the enterprise company's rows", async () => {
    const n = await withOwnerDb(async (db) => {
      const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ent.orgId]);
      return rows[0]!.n;
    });
    expect(n).toBe(0);
  });

  it("answers a shared company from the shared database, never the enterprise one", async () => {
    const reply = await callTool(shared.token, "list_orders", { limit: 5 });
    expect(reply.result?.structuredContent?.orders).toEqual([]);
    expect(reply.result?.content[0]?.text).toContain("no sales data yet");
  });

  it("still sets the company per transaction in the enterprise database (RLS stays on there)", async () => {
    // As the enterprise database's connector, but for another company: RLS
    // must hide every row, exactly as in the shared database.
    const seen = await forTenant({ orgId: shared.orgId, dbBinding: ENTERPRISE }, async (db) => {
      const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ent.orgId]);
      return rows[0]!.n;
    });
    expect(seen).toBe(0);
  });

  it("moving a company between tiers changes where its next call reads, with the same token", async () => {
    await setTier(ent, "shared", "HYPERDRIVE");
    const onShared = await callTool(ent.token, "list_orders", { limit: 5 });
    expect(onShared.result?.structuredContent?.orders).toEqual([]);
    await setTier(ent, "enterprise", ENTERPRISE);
    const back = await callTool(ent.token, "list_orders", { limit: 5 });
    expect((back.result?.structuredContent?.orders as unknown[]).length).toBe(5);
  });
});
