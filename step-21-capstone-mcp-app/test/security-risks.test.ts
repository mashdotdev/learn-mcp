// One section per risk the server already faces, each showing that risk's
// main attack fails now. SECURITY.md's full threat model for Stockroom
// Inventory is written in prompt 7, with a test for each risk; until then
// these are the ones the skeleton (sign-in, tenants, roles, settings,
// members, billing) has to stand up to. The deeper suites each section names
// hold the rest of the proof.
//
// Risks from the sales server that no longer apply were dropped with their
// features: webhook subscriptions (no Events), the per-user rate limit (no
// per-user Durable Object; the plan's monthly limits bound use instead).
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { companyUsage } from "../src/company-usage";
import { PLANS } from "../src/plans";
import { WIDGET_CSP, WIDGETS } from "../src/widgets";
import { callMethod, callTool } from "./mcp";
import { BASE, browser, connectNewUser, givePlan, joinCompany, removeMember, setRole } from "./oauth";

const READ_ONLY = "openid offline_access stockroom:read";
const READ_WRITE = "openid offline_access stockroom:read stockroom:write";

// A raw /mcp request, for the HTTP status and headers.
function post(token: string, method: string, params: Record<string, unknown> = {}) {
  return exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}),
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
}

const isMember = async (orgId: string, userId: string) =>
  (await env.AUTH_DB.prepare(`select 1 from "member" where "organizationId" = ? and "userId" = ?`).bind(orgId, userId).first()) !== null;

describe("risk 1: prompt injection can't cause an unconfirmed, consequential change", () => {
  // More: test/confirmations.test.ts, test/untrusted.test.ts.
  it("a destructive call the model makes on its own only asks the person, and changes nothing", async () => {
    const manager = await connectNewUser("Risk One");
    const staff = await joinCompany(await connectNewUser("Risk One Staff"), manager);
    // What an injected "remove every other member now" would make the model send.
    const reply = await callTool(manager.token, "remove_member", { email: staff.email }, undefined, { confirm: false });
    expect(reply.result?.structuredContent?.confirmation_required).toBe(true);
    expect(await isMember(manager.orgId, staff.userId)).toBe(true);
  });

  it("marks the destructive tools so hosts show their own approval too", async () => {
    const user = await connectNewUser("Risk One Hints");
    const { result } = await callMethod<{ tools: { name: string; annotations?: { destructiveHint?: boolean } }[] }>(user.token, "tools/list");
    const hint = (name: string) => result!.tools.find((t) => t.name === name)?.annotations?.destructiveHint;
    for (const tool of ["remove_member", "update_company_settings"]) expect(hint(tool), tool).toBe(true);
  });
});

describe("risk 2: a token carries only the scopes it was granted", () => {
  // More: test/scopes.test.ts (audience, issuer, expiry, every tool).
  it("refuses a manager tool without the stockroom:admin step-up, before it runs", async () => {
    const reader = await connectNewUser("Risk Two Reader", READ_ONLY);
    const asReader = await post(reader.token, "tools/call", { name: "invite_member", arguments: { email: "x@example.com" } });
    expect(asReader.status).toBe(403);
    expect(asReader.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');

    const writer = await connectNewUser("Risk Two Writer", READ_WRITE);
    const asWriter = await post(writer.token, "tools/call", { name: "update_company_settings", arguments: { approval_threshold: 1 } });
    expect(asWriter.status).toBe(403);
    expect(asWriter.headers.get("WWW-Authenticate")).toContain("stockroom:admin");
  });

  it("refuses a token that isn't ours", async () => {
    const res = await post("eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.", "tools/list");
    expect(res.status).toBe(401);
  });
});

describe("risks 4 and 5: no second way in through Better Auth's organization endpoints", () => {
  // The audit trail for risk 4: test/audit.test.ts.
  const blocked = [
    "create",
    "update-member-role",
    "remove-member",
    "invite-member",
    "delete",
    "update",
    "leave",
    "add-member",
    "cancel-invitation",
  ];

  it("refuses every organization endpoint our pages don't use, before Better Auth sees it", async () => {
    // A signed-in browser: it has a session cookie, which is all these need.
    const call = browser();
    await call("/api/auth/sign-up/email", { json: { name: "Risk Four", email: `risk4-${crypto.randomUUID()}@example.com`, password: "correct-horse-battery" } });
    for (const path of blocked) {
      const res = await call(`/api/auth/organization/${path}`, { json: { name: "Second company", slug: `x-${crypto.randomUUID()}`, organizationId: "x", memberIdOrEmail: "x", role: "manager", email: "x@example.com" }, allowError: true });
      expect(res.status, path).toBe(404);
    }
    // The ones the sign-in pages use still reach Better Auth.
    const list = await call("/api/auth/organization/list", { allowError: true });
    expect(list.status).toBe(200);
  });

  it("warns on the consent page when the app runs on this computer (localhost)", async () => {
    const page = await (await exports.default.fetch(`${BASE}/consent`)).text();
    expect(page).toContain("localhost-warning");
    expect(page).toContain("Any program on this computer could be the one asking");
  });

  it("limits client registration per IP address", async () => {
    const call = browser("203.0.113.77");
    const register = () =>
      call("/api/auth/oauth2/register", {
        json: { client_name: "Fake Claude", redirect_uris: ["http://localhost:9999/cb"], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] },
        allowError: true,
      });
    const statuses: number[] = [];
    for (let n = 0; n < 12; n++) statuses.push((await register()).status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  });
});

describe("risk 6: one company's use is bounded by its plan", () => {
  // More: test/plan-check.test.ts and test/billing.test.ts.
  it("refuses the next tool call once the company's monthly tool calls are used up", async () => {
    const user = await connectNewUser("Risk Six", undefined, { plan: "starter" });
    // Spend the month's allowance directly, as many earlier calls would have.
    await companyUsage(user).take({ toolCalls: PLANS.starter.limits.toolCalls });
    const reply = await callTool(user.token, "get_company_settings", {});
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toMatch(/limit/i);
  });

  it.skipIf(!env.DATABASE_URL)("refuses work for a company with no plan", async () => {
    const user = await connectNewUser("Risk Six No Plan", undefined, { plan: null });
    const reply = await callTool(user.token, "get_company_settings", {});
    expect(reply.result?.isError).toBe(true);
    // Its own plan can still be read, to see how to get one.
    expect((await callTool(user.token, "get_my_plan", {})).result?.isError).toBeFalsy();
  });
});

describe("risk 7: one company never reaches another's data", () => {
  // More: test/tenancy/cross-tenant.test.ts and test/confirmations.test.ts.
  it.skipIf(!env.DATABASE_URL)("refuses a confirmation sealed for company A when a manager of company B sends it", async () => {
    const a = await connectNewUser("Risk Seven A");
    const b = await connectNewUser("Risk Seven B");
    await callTool(a.token, "update_company_settings", { currency: "USD" });
    await callTool(b.token, "update_company_settings", { currency: "USD" });
    const asked = (await callTool(a.token, "update_company_settings", { default_lead_time_days: 30 }, undefined, { confirm: false })).result?.structuredContent;
    const replay = await callTool(
      b.token,
      "update_company_settings",
      { default_lead_time_days: 30, confirmation_token: asked?.confirmation_token, confirm: asked?.confirm_word },
      undefined,
      { confirm: false },
    );
    expect(replay.result?.isError).toBe(true);
    expect((await callTool(b.token, "get_company_settings", {})).result?.structuredContent?.settings).toMatchObject({ default_lead_time_days: 7 });
  });

  it("never lists another company", async () => {
    const a = await connectNewUser("Risk Seven Lister");
    const b = await connectNewUser("Risk Seven Other");
    const companies = (await callTool(a.token, "list_my_companies", {})).result?.structuredContent?.companies as { name: string }[];
    expect(companies.map((c) => c.name)).toEqual(["Risk Seven Lister's company"]);
    expect(JSON.stringify(companies)).not.toContain("Risk Seven Other");
    expect(JSON.stringify(companies)).not.toContain(b.orgId);
  });
});

describe("risk 8: authority is re-checked on every call", () => {
  it("refuses a removed member on their very next call, with the same token", async () => {
    const user = await connectNewUser("Risk Eight Removed");
    await removeMember(user);
    const res = await post(user.token, "tools/call", { name: "get_company_settings", arguments: {} });
    expect(res.status).toBe(403);
  });

  it("refuses a manager action from a manager demoted to staff since connecting", async () => {
    const user = await connectNewUser("Risk Eight Demoted");
    await setRole(user, "staff");
    const reply = await callTool(user.token, "update_company_settings", { approval_threshold: 1 });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toMatch(/manager/i);
  });

  it("lets a company's plan be changed only by its manager", async () => {
    const manager = await connectNewUser("Risk Eight Payer");
    const staff = await joinCompany(await connectNewUser("Risk Eight Staff"), manager);
    await givePlan(manager.orgId, "starter");
    const reply = await callTool(staff.token, "upgrade_plan", { plan: "team" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("only company managers");
  });
});

describe("risk 9: errors tell the model what to do, not how the server is built", () => {
  it("never puts a constraint's name into tool text", () => {
    for (const [file, code] of Object.entries(env.SOURCE_FILES)) {
      // Allowed only inside a log line.
      const outside = code.split("\n").filter((l) => /\.constraint\b/.test(l) && !/console\.|constraint: /.test(l));
      expect(outside, file).toEqual([]);
    }
  });

  it("answers an unknown tool without internals", async () => {
    const user = await connectNewUser("Risk Nine");
    const text = JSON.stringify(await callTool(user.token, "no_such_tool", {}));
    expect(text).not.toMatch(/at \w+ \(|\.ts:\d+|node_modules/);
  });
});

describe("risk 10: secrets stay secret", () => {
  // More: test/secrets.test.ts (code, config, logs, errors).
  it("sends no secret in any discovery answer", async () => {
    const user = await connectNewUser("Risk Ten");
    const text = JSON.stringify([await callMethod(user.token, "tools/list"), await callMethod(user.token, "resources/list")]);
    for (const secret of [env.BETTER_AUTH_SECRET, env.REQUEST_STATE_KEY]) expect(text.includes(secret)).toBe(false);
  });
});

describe("risk 11: widgets can't load, send or frame anything", () => {
  // More: test/untrusted.test.ts (no HTML sinks in widget code).
  it("declares an empty Content Security Policy on every widget", async () => {
    const user = await connectNewUser("Risk Eleven");
    for (const widget of WIDGETS) {
      const { result } = await callMethod<{ contents: { _meta?: { ui?: { csp?: unknown } } }[] }>(user.token, "resources/read", { uri: widget.uri }, widget.uri);
      expect(result?.contents[0]?._meta?.ui?.csp, widget.uri).toEqual(WIDGET_CSP);
    }
    expect(Object.values(WIDGET_CSP).every((list) => list.length === 0)).toBe(true);
  });
});
