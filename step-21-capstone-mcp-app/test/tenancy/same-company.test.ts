// PER-USER ISOLATION INSIDE ONE COMPANY.
//
// test/tenancy/cross-tenant.test.ts proves one COMPANY can't reach another's
// data. This file proves the finer line inside a company: two real users,
// Ann (manager) and Ben (staff), each with their own access token in the SAME
// company, signed in through MCP. The company's settings, members and plan
// are shared on purpose. These are each person's own:
//   - a confirmation they started (sealed and bound to their user);
//   - what their role lets them do (read fresh on every call);
//   - the audit trail of their calls (recorded under their own user).
// Later prompts add the per-person parts of Stockroom Inventory (the CSV
// imports a person started) here.
// The confirmation and role tests need no database rows of their own; all
// use the staging branch for settings and the audit log.
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, type ToolReply } from "../mcp";
import { type Connection, connectNewUser, joinCompany, setRole } from "../oauth";
import { withOwnerDb } from "../owner-db";

const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? "";
const made: string[] = [];

// Ann's company, with Ben added as staff. Each has their own token for it.
async function twoColleagues(label: string): Promise<{ ann: Connection; ben: Connection }> {
  const ann = await connectNewUser(`${label} Ann`);
  made.push(ann.orgId);
  const ben = await joinCompany(await connectNewUser(`${label} Ben`), ann, "staff");
  expect(ben.orgId).toBe(ann.orgId);
  expect(ben.userId).not.toBe(ann.userId);
  return { ann, ben };
}

describe.skipIf(!env.DATABASE_URL)("what is each person's own, even in one company", () => {
  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const t of ["audit_log", "company_settings"]) {
        await db.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [made]);
      }
    });
  });

  it("refuses Ann's confirmation when Ben, now a manager too, sends it back", async () => {
    const { ann, ben } = await twoColleagues("Confirm");
    await setRole(ben, "manager");
    const asked = await callTool(ann.token, "update_company_settings", { currency: "USD" }, undefined, { confirm: false });
    const started = asked.result?.structuredContent;
    expect(started?.confirmation_required).toBe(true);
    // Same company, same tool, same arguments: still Ann's confirmation.
    const replay = await callTool(ben.token, "update_company_settings", {
      currency: "USD",
      confirmation_token: started?.confirmation_token,
      confirm: started?.confirm_word,
    });
    expect(replay.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect((await callTool(ann.token, "get_company_settings", {})).result?.structuredContent).toEqual({ settings: null });
  });

  it("gives each person what their own role allows, read fresh on every call", async () => {
    const { ann, ben } = await twoColleagues("Roles");
    // Both see the company's shared settings and members.
    for (const who of [ann, ben]) {
      expect((await callTool(who.token, "list_company_members", {})).result?.isError, who.email).toBeFalsy();
    }
    // Only Ann may change them; Ben's refusal says why and what to do.
    const refused = await callTool(ben.token, "update_company_settings", { currency: "EUR" });
    expect(refused.result?.isError).toBe(true);
    expect(textOf(refused)).toContain("only company managers");
    expect((await callTool(ann.token, "update_company_settings", { currency: "EUR" })).result?.isError).toBeFalsy();
    // Ann demoted: refused on her very next call, with the same token.
    await setRole(ann, "staff");
    expect(textOf(await callTool(ann.token, "update_company_settings", { currency: "GBP" }))).toContain("only company managers");
  });

  it("records each person's calls under their own user in the company's audit trail", async () => {
    const { ann, ben } = await twoColleagues("Audit");
    await callTool(ann.token, "list_company_members", {});
    await callTool(ben.token, "get_company_settings", {});
    await callTool(ben.token, "invite_member", { email: "someone@example.com" });
    // Audit rows are written after the reply, so wait for all three, and
    // compare them in a fixed order (they may land in any order).
    let rows: { user_id: string; tool: string; outcome: string }[] = [];
    for (let i = 0; i < 40 && rows.length < 3; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 250));
      rows = await withOwnerDb(
        async (db) => (await db.query<{ user_id: string; tool: string; outcome: string }>("SELECT user_id, tool, outcome FROM audit_log WHERE org_id = $1 ORDER BY tool", [ann.orgId])).rows,
      );
    }
    expect(rows).toEqual([
      { user_id: ben.userId, tool: "get_company_settings", outcome: "ok" },
      { user_id: ben.userId, tool: "invite_member", outcome: "refused" },
      { user_id: ann.userId, tool: "list_company_members", outcome: "ok" },
    ]);
  });
});
