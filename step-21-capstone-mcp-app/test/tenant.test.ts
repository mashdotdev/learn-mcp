// The tenant module: one tenant context per request, from the verified token
// and the membership table only, plus the helpers for keys, Durable Object
// names and background work.
//
// Most of these are negative tests: each tries a way to act for a company the
// caller isn't (or is no longer) allowed to act for, and passes only if it
// fails. None needs Neon, so they run on a fresh clone too.
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTenant, type TenantContext, tenantEnvelope, tenantForJob, tenantKey, tenantObjectName } from "../src/tenant";
import { callTool } from "./mcp";
import { connectNewUser, removeMember, setRole } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

const ctx: TenantContext = { orgId: "orgA", userId: "userA", role: "manager", tier: "shared", dbBinding: "HYPERDRIVE", requestId: "req-1" };

// tools/list as the user who owns `token`.
async function listTools(token: string): Promise<{ name: string; inputSchema: { properties?: Record<string, unknown> } }[]> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return (JSON.parse(json ?? "{}") as { result: { tools: [] } }).result.tools;
}

// The JSON log lines written while `fn` runs.
async function logsDuring(fn: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const lines: string[] = [];
  const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  await fn();
  vi.restoreAllMocks();
  return lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tenant-scoped names", () => {
  it("starts every KV key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "summary", "2026-01")).toBe("org:orgA:cache:summary:2026-01");
  });

  it("refuses a key part that could be spelled to look like another company's key", () => {
    expect(() => tenantKey(ctx, "x:org:orgB")).toThrow(/contain no ':'/);
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx)).toThrow(/at least one part/);
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
  });

  it("names Durable Objects per person, or per company", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:userA");
    expect(tenantObjectName(ctx, "company")).toBe("org:orgA");
  });

  it("puts the company, user and request, and nothing else, in the envelope", () => {
    expect(tenantEnvelope(ctx)).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
  });
});

describe("resolveTenant", () => {
  it("builds the context from the token and the membership table, and freezes it", async () => {
    const user = await connectNewUser("Rae Resolve");
    const resolved = await resolveTenant(env.AUTH_DB, { userId: user.userId, orgId: user.orgId }, "req-9");
    expect(resolved).toEqual({
      ok: true,
      ctx: { orgId: user.orgId, userId: user.userId, role: "manager", tier: "shared", dbBinding: "HYPERDRIVE", requestId: "req-9" },
    });
    if (resolved.ok) expect(Object.isFrozen(resolved.ctx)).toBe(true);
  });

  it("refuses a company whose tenants row isn't the shared tier, rather than guess a database", async () => {
    // Stockroom Inventory has one tier (NOTES.md section 7). D1's table still
    // allows an enterprise row, so the server must refuse one itself.
    const user = await connectNewUser("Ent Refused");
    await env.AUTH_DB.prepare(`update "tenants" set "tier" = 'enterprise', "db_binding" = 'HYPERDRIVE_ENT_ANY' where "org_id" = ?`)
      .bind(user.orgId)
      .run();
    expect(await resolveTenant(env.AUTH_DB, { userId: user.userId, orgId: user.orgId })).toEqual({ ok: false, reason: "not_set_up" });
    expect(await tenantForJob(env.AUTH_DB, user.orgId)).toBeNull();
    // And with no tenants row at all.
    await env.AUTH_DB.prepare(`delete from "tenants" where "org_id" = ?`).bind(user.orgId).run();
    expect(await resolveTenant(env.AUTH_DB, { userId: user.userId, orgId: user.orgId })).toEqual({ ok: false, reason: "not_set_up" });
  });

  it("refuses a token with no company claim", async () => {
    expect(await resolveTenant(env.AUTH_DB, { userId: "someone", orgId: undefined })).toEqual({
      ok: false,
      reason: "no_company",
    });
  });

  it("refuses a company the user doesn't belong to", async () => {
    const a = await connectNewUser("Ann Other");
    const b = await connectNewUser("Ben Other");
    expect(await resolveTenant(env.AUTH_DB, { userId: a.userId, orgId: b.orgId })).toEqual({
      ok: false,
      reason: "not_member",
    });
  });
});

describe("through /mcp", () => {
  it("refuses a removed member's still-valid token on the next call, and logs the refusal", async () => {
    const user = await connectNewUser("Remi Removed");
    expect((await callTool(user.token, "list_company_members", {})).result?.isError).toBeFalsy();
    await removeMember(user);
    let reply: Awaited<ReturnType<typeof callTool>> | undefined;
    const logs = await logsDuring(async () => {
      reply = await callTool(user.token, "list_company_members", {});
    });
    expect(reply?.result).toBeUndefined();
    expect(reply?.error?.message).toContain("no longer a member");
    expect(logs).toContainEqual({ event: "mcp_refused", reason: "not_member", orgId: user.orgId, userId: user.userId });
  });

  it("refuses a manager tool to a demoted manager on their next call, with the same token", async () => {
    const user = await connectNewUser("Dee Demoted");
    // Reads D1 only, so this also runs in CI, without Neon.
    expect((await callTool(user.token, "list_my_companies", {})).result?.isError).toBeFalsy();
    await setRole(user, "staff");
    const reply = await callTool(user.token, "update_company_settings", { approval_threshold: 100 }, undefined, { confirm: false });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toContain("Forbidden (403)");
  });

  it("never uses a company named in tool arguments", async () => {
    const a = await connectNewUser("Ava Asks");
    const b = await connectNewUser("Bo Target");
    const reply = await callTool(a.token, "list_company_members", {
      org_id: b.orgId,
      orgId: b.orgId,
      company: b.orgId,
      user_id: b.userId,
    });
    // Either refused or ignored; here it is ignored: A still sees only A.
    const members = (reply.result?.structuredContent?.members ?? []) as { email: string }[];
    expect(members.map((m) => m.email)).toEqual([a.email]);
    expect(JSON.stringify(reply)).not.toContain(b.email);
  });

  it("offers no tool input that could name a company or a user", async () => {
    const user = await connectNewUser("Ida Inputs");
    const tools = await listTools(user.token);
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      for (const field of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(field, `${tool.name}.${field}`).not.toMatch(/org|company|tenant|user/i);
      }
    }
  });

  it("writes one log line per tool call: who, which request, which tool, the outcome, never the result", async () => {
    const user = await connectNewUser("Lou Logs");
    const logs = await logsDuring(() => callTool(user.token, "list_company_members", {}));
    const calls = logs.filter((l) => l.event === "tool_call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      orgId: user.orgId,
      userId: user.userId,
      tool: "list_company_members",
      outcome: "ok",
    });
    expect(calls[0]!.requestId).toEqual(expect.any(String));
    expect(calls[0]!.durationMs).toEqual(expect.any(Number));
    // The result (the member list) never reaches the logs.
    expect(JSON.stringify(logs)).not.toContain(user.email);

    await setRole(user, "staff");
    const refused = await logsDuring(() => callTool(user.token, "remove_member", { email: "anyone@example.com" }, undefined, { confirm: false }));
    expect(refused.filter((l) => l.event === "tool_call")).toEqual([
      expect.objectContaining({ tool: "remove_member", outcome: "refused" }),
    ]);
  });

  it("gives every request its own requestId", async () => {
    const user = await connectNewUser("Reggie Requests");
    const logs = await logsDuring(async () => {
      await callTool(user.token, "list_company_members", {});
      await callTool(user.token, "list_company_members", {});
    });
    const ids = logs.filter((l) => l.event === "tool_call").map((l) => l.requestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });
});
