// The company tools (step 7, prompt 5): list_my_companies, the settings
// tools with their KV cache, invite_member with the accept page's rules, and
// remove_member. Members are refused every admin tool; nothing takes a
// company from input; a removed member loses access on their next call.
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { removeMember as removeMemberFn } from "../src/company";
import { tenantKey } from "../src/tenant";
import { callTool, type ToolReply } from "./mcp";
import { browser, type Connection, connectNewUser, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";

const textOf = (reply: ToolReply) => reply.result?.content[0]?.text ?? "";

// Adds a user to another company directly in D1, as an admin screen would.
async function addMembership(userId: string, orgId: string, role: string) {
  await env.AUTH_DB.prepare(
    `insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`,
  )
    // The same date format Better Auth writes, so memberships sort by time.
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

const memberRow = (userId: string, orgId: string) =>
  env.AUTH_DB.prepare(`select "role" from "member" where "userId" = ? and "organizationId" = ?`).bind(userId, orgId).first();

describe("list_my_companies", () => {
  it("lists every company the user is in, marks this connection's, and says how to switch", async () => {
    const ana = await connectNewUser("Ana Two Hats");
    const other = await connectNewUser("Other Co Owner");
    await addMembership(ana.userId, other.orgId, "member");
    const reply = await callTool(ana.token, "list_my_companies", {});
    const companies = reply.result?.structuredContent?.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toEqual([
      { name: "Ana Two Hats's company", role: "admin", current: true },
      { name: "Other Co Owner's company", role: "member", current: false },
    ]);
    expect(textOf(reply)).toContain("connect again");
    expect(textOf(reply)).toContain("can't switch");
  });
});

describe.skipIf(!env.DATABASE_URL)("company settings", () => {
  const made: Connection[] = [];
  const newCompany = async (name: string) => {
    const c = await connectNewUser(name);
    made.push(c);
    return c;
  };

  afterAll(async () => {
    const orgs = made.map((c) => c.orgId);
    await withOwnerDb((db) => db.query("DELETE FROM company_settings WHERE org_id = ANY($1::text[])", [orgs]));
    if (env.DATABASE_URL_ENT_RETAILER) {
      await withOwnerDb(
        (db) => db.query("DELETE FROM company_settings WHERE org_id = ANY($1::text[])", [orgs]),
        env.DATABASE_URL_ENT_RETAILER,
      );
    }
  });

  it("says a new company has no settings yet, instead of inventing defaults", async () => {
    const c = await newCompany("Fresh Settings");
    const reply = await callTool(c.token, "get_company_settings", {});
    expect(reply.result?.structuredContent?.settings).toBeNull();
    expect(textOf(reply)).toContain("hasn't set");
  });

  it("refuses a member with a 403-style error and writes nothing", async () => {
    const c = await newCompany("Member Settings");
    await setRole(c, "member");
    const reply = await callTool(c.token, "update_company_settings", {
      currency: "EUR",
      fiscal_year_start_month: 4,
      sales_threshold: 500,
    });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Forbidden (403)");
    await setRole(c, "admin");
    expect((await callTool(c.token, "get_company_settings", {})).result?.structuredContent?.settings).toBeNull();
  });

  it("needs only the currency the first time, filling the rest with defaults it shows first", async () => {
    const c = await newCompany("Partial Settings");
    // No currency on a first save: refused before any confirmation.
    const noCurrency = await callTool(c.token, "update_company_settings", { sales_threshold: 10 }, undefined, { confirm: false });
    expect(noCurrency.result?.isError).toBe(true);
    expect(textOf(noCurrency)).toContain("must set the currency");
    expect(noCurrency.result?.structuredContent?.confirmation_required).toBeUndefined();

    // Currency alone: the confirmation names the defaults it will store.
    const asked = await callTool(c.token, "update_company_settings", { currency: "eur" }, undefined, { confirm: false });
    expect(textOf(asked)).toMatch(/fiscal year start month \(not set\) -> 1 \(default\)/);
    expect(textOf(asked)).toMatch(/large-sale threshold \(not set\) -> 0 \(default: none\)/);
    const first = await callTool(c.token, "update_company_settings", { currency: "eur" });
    expect(first.result?.structuredContent?.settings).toMatchObject({ currency: "EUR", fiscal_year_start_month: 1, sales_threshold: 0 });
    expect(textOf(first)).toContain("no large-sale threshold");

    const change = await callTool(c.token, "update_company_settings", { fiscal_year_start_month: 7, sales_threshold: 2500.5 });
    expect(change.result?.structuredContent?.settings).toMatchObject({ currency: "EUR", fiscal_year_start_month: 7, sales_threshold: 2500.5 });
  });

  it("reports the monthly revenue target from the playbook, or says it isn't set", async () => {
    const c = await newCompany("Target Settings");
    const none = await callTool(c.token, "get_company_settings", {});
    expect(none.result?.structuredContent?.monthly_revenue_target).toBeNull();
    expect(textOf(none)).toContain("No monthly revenue target is set");
    await callTool(c.token, "update_company_playbook", {
      monthly_revenue_target: 30000,
      product_terms: ["Saffron: minimum order 2 grams"],
      sign_off_steps: ["Discounts over 10%: approved by the sales manager"],
    });
    const set = await callTool(c.token, "get_company_settings", {});
    expect(set.result?.structuredContent?.monthly_revenue_target).toBe(30000);
    expect(textOf(set)).toContain("Monthly revenue target: 30000.00");
  });

  it("caches settings in KV under the company's key and clears that key on update", async () => {
    const c = await newCompany("Cache Settings");
    const key = tenantKey(c, "settings");
    expect(key).toBe(`org:${c.orgId}:settings`);
    await callTool(c.token, "update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 100000 });
    expect(await env.CACHE.get(key)).toBeNull(); // cleared by the update

    await callTool(c.token, "get_company_settings", {});
    expect(await env.CACHE.get(key, "json")).toMatchObject({ settings: { currency: "PKR" } });

    // A second read comes from the cache: change Neon behind the cache's
    // back, and the cached value is still served until the next update.
    await withOwnerDb((db) => db.query("UPDATE company_settings SET currency = 'GBP' WHERE org_id = $1", [c.orgId]));
    expect((await callTool(c.token, "get_company_settings", {})).result?.structuredContent?.settings).toMatchObject({
      currency: "PKR",
    });

    await callTool(c.token, "update_company_settings", { sales_threshold: 5 });
    expect(await env.CACHE.get(key)).toBeNull();
    expect((await callTool(c.token, "get_company_settings", {})).result?.structuredContent?.settings).toMatchObject({
      currency: "GBP",
      sales_threshold: 5,
    });
  });

  it("never shows one company another's settings, from Neon or from the cache", async () => {
    const a = await newCompany("Settings A");
    const b = await newCompany("Settings B");
    await callTool(a.token, "update_company_settings", { currency: "JPY", fiscal_year_start_month: 4, sales_threshold: 9 });
    await callTool(a.token, "get_company_settings", {}); // A's row is now cached
    const reply = await callTool(b.token, "get_company_settings", { org_id: a.orgId });
    expect(reply.result?.structuredContent?.settings).toBeNull();
    expect(JSON.stringify(reply)).not.toContain("JPY");
  });

  it.skipIf(!env.DATABASE_URL_ENT_RETAILER)("stores an enterprise company's settings in its own database", async () => {
    const c = await newCompany("Enterprise Settings");
    await env.AUTH_DB.prepare(`update "tenants" set "tier" = 'enterprise', "db_binding" = 'HYPERDRIVE_ENT_RETAILER' where "org_id" = ?`)
      .bind(c.orgId)
      .run();
    await callTool(c.token, "update_company_settings", { currency: "CAD", fiscal_year_start_month: 2, sales_threshold: 50 });
    const count = (url: string) =>
      withOwnerDb(
        async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [c.orgId])).rows[0]!.n,
        url,
      );
    expect(await count(env.DATABASE_URL_ENT_RETAILER)).toBe(1);
    expect(await count(env.DATABASE_URL)).toBe(0);
  });
});

describe("invite_member and the accept page", () => {
  it("refuses a member", async () => {
    const c = await connectNewUser("Mere Member");
    await setRole(c, "member");
    const reply = await callTool(c.token, "invite_member", { email: "someone@example.com" });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Forbidden (403)");
  });

  it("creates one pending invitation, returns it again on a repeat, and refuses existing members", async () => {
    const admin = await connectNewUser("Inviting Admin");
    const email = `New.Hire.${crypto.randomUUID().slice(0, 8)}@Example.com`;
    const first = await callTool(admin.token, "invite_member", { email, role: "member" });
    expect(first.result?.isError).toBeFalsy();
    const url = first.result?.structuredContent?.accept_url as string;
    expect(url).toMatch(/\/accept-invitation\?id=/);
    expect(textOf(first)).toContain("sends no email");

    const again = await callTool(admin.token, "invite_member", { email, role: "member" });
    expect(again.result?.structuredContent).toMatchObject({ accept_url: url, already_invited: true });

    const { results } = await env.AUTH_DB.prepare(`select "email", "role", "status", "inviterId" from "invitation" where "organizationId" = ?`)
      .bind(admin.orgId)
      .all();
    expect(results).toEqual([{ email: email.toLowerCase(), role: "member", status: "pending", inviterId: admin.userId }]);

    const self = await callTool(admin.token, "invite_member", { email: admin.email });
    expect(self.result?.isError).toBe(true);
    expect(textOf(self)).toContain("already a member");
  });

  it("asks the user to confirm before inviting, and refuses an existing member without asking", async () => {
    const admin = await connectNewUser("Careful Admin");
    const email = `asked.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const asked = await callTool(admin.token, "invite_member", { email, role: "admin" }, undefined, { confirm: false });
    expect(asked.result?.isError).toBe(true);
    expect(asked.result?.structuredContent).toMatchObject({ confirmation_required: true, confirm_word: "INVITE" });
    expect(asked.result?.structuredContent?.summary).toContain(`Invite ${email} to this company as admin`);
    const { results } = await env.AUTH_DB.prepare(`select "email" from "invitation" where "organizationId" = ?`).bind(admin.orgId).all();
    expect(results).toEqual([]);

    const member = await callTool(admin.token, "invite_member", { email: admin.email }, undefined, { confirm: false });
    expect(textOf(member)).toContain("already a member");
    expect(member.result?.structuredContent?.confirmation_required).toBeUndefined();
  });

  it("lets only the invited address accept, and only once it is verified", async () => {
    const admin = await connectNewUser("Gate Keeper");
    const email = `invitee.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const invite = await callTool(admin.token, "invite_member", { email, role: "admin" });
    const invitationId = new URL(invite.result?.structuredContent?.accept_url as string).searchParams.get("id")!;

    // Someone else, signed in and verified, can't take it.
    const stranger = browser();
    const strangerEmail = `stranger.${crypto.randomUUID().slice(0, 8)}@example.com`;
    await stranger("/api/auth/sign-up/email", { json: { name: "Stranger", email: strangerEmail, password: "password-1234" } });
    await env.AUTH_DB.prepare(`update "user" set "emailVerified" = 1 where "email" = ?`).bind(strangerEmail).run();
    const stolen = await stranger("/api/auth/organization/accept-invitation", { json: { invitationId }, allowError: true });
    expect(stolen.status).toBe(403);

    // The invitee, signed in with the right address but not yet verified.
    const invitee = browser();
    await invitee("/api/auth/sign-up/email", { json: { name: "Invitee", email, password: "password-1234" } });
    const unverified = await invitee("/api/auth/organization/accept-invitation", { json: { invitationId }, allowError: true });
    expect(unverified.status).toBe(403);
    const user = await env.AUTH_DB.prepare(`select "id" from "user" where "email" = ?`).bind(email).first<{ id: string }>();
    expect(await memberRow(user!.id, admin.orgId)).toBeNull();

    // Verified (by the operator, see scripts/verify-email.ts): accepted.
    await env.AUTH_DB.prepare(`update "user" set "emailVerified" = 1 where "email" = ?`).bind(email).run();
    const accepted = await invitee("/api/auth/organization/accept-invitation", { json: { invitationId } });
    expect(accepted.status).toBe(200);
    expect(await memberRow(user!.id, admin.orgId)).toEqual({ role: "admin" });
  });

  it("serves the accept page", async () => {
    const page = await browser()("/accept-invitation?id=x", { allowError: true });
    expect(page.status).toBe(200);
  });
});

describe("remove_member", () => {
  it("refuses a member", async () => {
    const c = await connectNewUser("Not Admin");
    await setRole(c, "member");
    const reply = await callTool(c.token, "remove_member", { email: "x@example.com" });
    expect(textOf(reply)).toContain("Forbidden (403)");
  });

  it("removes a member of the caller's company, and refuses self-removal", async () => {
    const boss = await connectNewUser("Boss Remover");
    const staff = await connectNewUser("Staff To Go");
    await addMembership(staff.userId, boss.orgId, "member");

    const self = await callTool(boss.token, "remove_member", { email: boss.email });
    expect(textOf(self)).toContain("can't remove yourself");

    const reply = await callTool(boss.token, "remove_member", { email: staff.email.toUpperCase() });
    expect(reply.result?.structuredContent).toEqual({ email: staff.email, role: "member" });
    expect(await memberRow(staff.userId, boss.orgId)).toBeNull();
    // Their own company is untouched.
    expect(await memberRow(staff.userId, staff.orgId)).toEqual({ role: "admin" });
  });

  it("answers the same for an unknown address and someone in another company", async () => {
    const boss = await connectNewUser("Careful Boss");
    const elsewhere = await connectNewUser("Elsewhere Person");
    const unknown = await callTool(boss.token, "remove_member", { email: "nobody-at-all@example.com" });
    const other = await callTool(boss.token, "remove_member", { email: elsewhere.email });
    expect(textOf(other).replace(elsewhere.email, "X")).toBe(textOf(unknown).replace("nobody-at-all@example.com", "X"));
    expect(await memberRow(elsewhere.userId, elsewhere.orgId)).toEqual({ role: "admin" });
  });

  it("cuts a removed member off on their next call, and deletes their tokens and consent for that company", async () => {
    // Vic connected to Vic's company; Boss is made an admin there too.
    const vic = await connectNewUser("Vic Removed");
    const boss = await connectNewUser("Vic's Other Admin");
    await addMembership(boss.userId, vic.orgId, "admin");
    await setRole(vic, "member");
    expect((await callTool(vic.token, "list_my_companies", {})).result?.isError).toBeFalsy();

    // Boss removes Vic in Vic's company (the same code the tool runs).
    const result = await removeMemberFn(createAuth(env), {
      orgId: vic.orgId,
      userId: boss.userId,
      role: "admin",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      requestId: "test",
    }, vic.email);
    expect(result).toEqual({ ok: true, email: vic.email, role: "member" });

    const after = await callTool(vic.token, "list_my_companies", {});
    expect(after.error?.message).toContain("no longer a member");
    for (const table of ["oauthRefreshToken", "oauthConsent"]) {
      const row = await env.AUTH_DB.prepare(`select count(*) as n from "${table}" where "userId" = ? and "referenceId" = ?`)
        .bind(vic.userId, vic.orgId)
        .first<{ n: number }>();
      expect(row?.n, table).toBe(0);
    }
  });
});
