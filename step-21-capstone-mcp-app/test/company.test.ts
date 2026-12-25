// The company tools: list_my_companies, the settings tools (read from Neon,
// no cache), invite_member with the accept page's rules, and remove_member.
// Staff are refused every manager tool; nothing takes a company from input; a
// removed member loses access on their next call.
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { removeMember as removeMemberFn } from "../src/company";
import { callTool, type ToolReply } from "./mcp";
import { browser, type Connection, connectNewUser, decideOnPage, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";

const textOf = (reply: ToolReply) => reply.result?.content[0]?.text ?? "";

// Adds a user to another company directly in D1, as a manager screen would.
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
    await addMembership(ana.userId, other.orgId, "staff");
    const reply = await callTool(ana.token, "list_my_companies", {});
    const companies = reply.result?.structuredContent?.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toEqual([
      { name: "Ana Two Hats's company", role: "manager", current: true },
      { name: "Other Co Owner's company", role: "staff", current: false },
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
  });

  it("says a new company has no settings yet, instead of inventing defaults", async () => {
    const c = await newCompany("Fresh Settings");
    const reply = await callTool(c.token, "get_company_settings", {});
    expect(reply.result?.structuredContent?.settings).toBeNull();
    expect(textOf(reply)).toContain("hasn't set");
  });

  it("refuses staff with a 403-style error and writes nothing", async () => {
    const c = await newCompany("Staff Settings");
    await setRole(c, "staff");
    const reply = await callTool(c.token, "update_company_settings", {
      currency: "EUR",
      approval_threshold: 500,
      default_lead_time_days: 10,
    });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Forbidden (403)");
    // Staff may still read them.
    const read = await callTool(c.token, "get_company_settings", {});
    expect(read.result?.isError).toBeFalsy();
    expect(read.result?.structuredContent?.settings).toBeNull();
  });

  it("needs only the currency the first time, filling the rest with defaults it shows first", async () => {
    const c = await newCompany("Partial Settings");
    // No currency on a first save: refused before any confirmation.
    const noCurrency = await callTool(c.token, "update_company_settings", { approval_threshold: 10 }, undefined, { confirm: false });
    expect(noCurrency.result?.isError).toBe(true);
    expect(textOf(noCurrency)).toContain("must set the currency");
    expect(noCurrency.result?.structuredContent?.confirmation_required).toBeUndefined();

    // Currency alone: the confirmation names the defaults it will store.
    const asked = await callTool(c.token, "update_company_settings", { currency: "eur" }, undefined, { confirm: false });
    expect(textOf(asked)).toMatch(/approval threshold \(not set\) -> 0 \(default: every order needs approval\)/);
    expect(textOf(asked)).toMatch(/default lead time \(not set\) -> 7 day\(s\) \(default\)/);
    const first = await callTool(c.token, "update_company_settings", { currency: "eur" });
    expect(first.result?.structuredContent?.settings).toMatchObject({ currency: "EUR", approval_threshold: 0, default_lead_time_days: 7 });
    expect(textOf(first)).toContain("every purchase order needs a manager's approval");

    // The approval limit is saved on the approval page, with anything asked
    // for in the same call.
    await decideOnPage(c, "update_company_settings", { approval_threshold: 2500.5, default_lead_time_days: 14 });
    const change = await callTool(c.token, "get_company_settings", {});
    expect(change.result?.structuredContent?.settings).toMatchObject({ currency: "EUR", approval_threshold: 2500.5, default_lead_time_days: 14 });
    expect(textOf(change)).toContain("purchase orders of 2500.50 EUR or more need a manager's approval");
  });

  it("refuses an empty change and values out of range, before asking anyone", async () => {
    const c = await newCompany("Range Settings");
    const empty = await callTool(c.token, "update_company_settings", {}, undefined, { confirm: false });
    expect(textOf(empty)).toContain("Nothing to change");
    for (const [args, message] of [
      [{ currency: "EURO" }, "currency"],
      [{ currency: "USD", approval_threshold: -1 }, "negative"],
      [{ currency: "USD", default_lead_time_days: 0 }, "at least 1"],
      [{ currency: "USD", default_lead_time_days: 2.5 }, "whole number"],
    ] as const) {
      const reply = await callTool(c.token, "update_company_settings", args, undefined, { confirm: false });
      expect(reply.result?.isError ?? reply.error !== undefined, JSON.stringify(args)).toBe(true);
      expect(JSON.stringify(reply), JSON.stringify(args)).toContain(message);
    }
    expect((await callTool(c.token, "get_company_settings", {})).result?.structuredContent?.settings).toBeNull();
  });

  it("reads Neon on every call, with no cache, so a change is seen at once", async () => {
    const c = await newCompany("Fresh Reads");
    await decideOnPage(c, "update_company_settings", { currency: "PKR", approval_threshold: 100000 });
    // Change Neon behind the server's back: the next read sees it.
    await withOwnerDb((db) => db.query("UPDATE company_settings SET approval_threshold = 5 WHERE org_id = $1", [c.orgId]));
    expect((await callTool(c.token, "get_company_settings", {})).result?.structuredContent?.settings).toMatchObject({
      currency: "PKR",
      approval_threshold: 5,
    });
  });

  it("records which manager last changed them, by ID", async () => {
    const c = await newCompany("Who Changed");
    await callTool(c.token, "update_company_settings", { currency: "USD" });
    const { rows } = await withOwnerDb((db) => db.query("SELECT updated_by FROM company_settings WHERE org_id = $1", [c.orgId]));
    expect(rows).toEqual([{ updated_by: c.userId }]);
  });

  it("never shows one company another's settings", async () => {
    const a = await newCompany("Settings A");
    const b = await newCompany("Settings B");
    await decideOnPage(a, "update_company_settings", { currency: "JPY", approval_threshold: 9 });
    const reply = await callTool(b.token, "get_company_settings", { org_id: a.orgId });
    expect(reply.result?.structuredContent?.settings).toBeNull();
    expect(JSON.stringify(reply)).not.toContain("JPY");
  });
});

describe("invite_member and the accept page", () => {
  it("refuses staff", async () => {
    const c = await connectNewUser("Mere Staff");
    await setRole(c, "staff");
    const reply = await callTool(c.token, "invite_member", { email: "someone@example.com" });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Forbidden (403)");
  });

  it("creates one pending invitation, returns it again on a repeat, and refuses existing members", async () => {
    const admin = await connectNewUser("Inviting Admin");
    const email = `New.Hire.${crypto.randomUUID().slice(0, 8)}@Example.com`;
    const first = await callTool(admin.token, "invite_member", { email, role: "staff" });
    expect(first.result?.isError).toBeFalsy();
    const url = first.result?.structuredContent?.accept_url as string;
    expect(url).toMatch(/\/accept-invitation\?id=/);
    expect(textOf(first)).toContain("sends no email");

    const again = await callTool(admin.token, "invite_member", { email, role: "staff" });
    expect(again.result?.structuredContent).toMatchObject({ accept_url: url, already_invited: true });

    const { results } = await env.AUTH_DB.prepare(`select "email", "role", "status", "inviterId" from "invitation" where "organizationId" = ?`)
      .bind(admin.orgId)
      .all();
    expect(results).toEqual([{ email: email.toLowerCase(), role: "staff", status: "pending", inviterId: admin.userId }]);

    const self = await callTool(admin.token, "invite_member", { email: admin.email });
    expect(self.result?.isError).toBe(true);
    expect(textOf(self)).toContain("already a member");
  });

  it("asks the user to confirm before inviting, and refuses an existing member without asking", async () => {
    const admin = await connectNewUser("Careful Admin");
    const email = `asked.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const asked = await callTool(admin.token, "invite_member", { email, role: "manager" }, undefined, { confirm: false });
    expect(asked.result?.isError).toBe(true);
    expect(asked.result?.structuredContent).toMatchObject({ confirmation_required: true, confirm_word: "INVITE" });
    expect(asked.result?.structuredContent?.summary).toContain(`Invite ${email} to this company as manager`);
    const { results } = await env.AUTH_DB.prepare(`select "email" from "invitation" where "organizationId" = ?`).bind(admin.orgId).all();
    expect(results).toEqual([]);

    const member = await callTool(admin.token, "invite_member", { email: admin.email }, undefined, { confirm: false });
    expect(textOf(member)).toContain("already a member");
    expect(member.result?.structuredContent?.confirmation_required).toBeUndefined();
  });

  it("lets only the invited address accept, and only once it is verified", async () => {
    const admin = await connectNewUser("Gate Keeper");
    const email = `invitee.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const invite = await callTool(admin.token, "invite_member", { email, role: "manager" });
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
    expect(await memberRow(user!.id, admin.orgId)).toEqual({ role: "manager" });
  });

  it("serves the accept page", async () => {
    const page = await browser()("/accept-invitation?id=x", { allowError: true });
    expect(page.status).toBe(200);
  });
});

describe("remove_member", () => {
  it("refuses staff", async () => {
    const c = await connectNewUser("Not Manager");
    await setRole(c, "staff");
    const reply = await callTool(c.token, "remove_member", { email: "x@example.com" });
    expect(textOf(reply)).toContain("Forbidden (403)");
  });

  it("removes a member of the caller's company, and refuses self-removal", async () => {
    const boss = await connectNewUser("Boss Remover");
    const staff = await connectNewUser("Staff To Go");
    await addMembership(staff.userId, boss.orgId, "staff");

    const self = await callTool(boss.token, "remove_member", { email: boss.email });
    expect(textOf(self)).toContain("can't remove yourself");

    const reply = await callTool(boss.token, "remove_member", { email: staff.email.toUpperCase() });
    expect(reply.result?.structuredContent).toEqual({ email: staff.email, role: "staff" });
    expect(await memberRow(staff.userId, boss.orgId)).toBeNull();
    // Their own company is untouched.
    expect(await memberRow(staff.userId, staff.orgId)).toEqual({ role: "manager" });
  });

  it("answers the same for an unknown address and someone in another company", async () => {
    const boss = await connectNewUser("Careful Boss");
    const elsewhere = await connectNewUser("Elsewhere Person");
    const unknown = await callTool(boss.token, "remove_member", { email: "nobody-at-all@example.com" });
    const other = await callTool(boss.token, "remove_member", { email: elsewhere.email });
    expect(textOf(other).replace(elsewhere.email, "X")).toBe(textOf(unknown).replace("nobody-at-all@example.com", "X"));
    expect(await memberRow(elsewhere.userId, elsewhere.orgId)).toEqual({ role: "manager" });
  });

  it("cuts a removed member off on their next call, and deletes their tokens and consent for that company", async () => {
    // Vic connected to Vic's company; Boss is made a manager there too.
    const vic = await connectNewUser("Vic Removed");
    const boss = await connectNewUser("Vic's Other Manager");
    await addMembership(boss.userId, vic.orgId, "manager");
    await setRole(vic, "staff");
    expect((await callTool(vic.token, "list_my_companies", {})).result?.isError).toBeFalsy();

    // Boss removes Vic in Vic's company (the same code the tool runs).
    const result = await removeMemberFn(createAuth(env), {
      orgId: vic.orgId,
      userId: boss.userId,
      role: "manager",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      requestId: "test",
    }, vic.email);
    expect(result).toEqual({ ok: true, email: vic.email, role: "staff" });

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
