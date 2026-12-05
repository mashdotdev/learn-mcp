// The tenant module (step 7, prompt 3): one tenant context per request, from
// the verified token and the membership table only, plus the helpers every
// later step uses for keys, Durable Object names and background work.
//
// Most of these are negative tests: each tries a way to act for a company the
// caller isn't (or is no longer) allowed to act for, and passes only if it
// fails. None needs Neon, so they run on a fresh clone too.
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeCursor, encodeCursor } from "../src/orders";
import { resolveTenant, type TenantContext, tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant";
import { callTool } from "./mcp";
import { connectNewUser, removeMember, setRole } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

const ctx: TenantContext = { orgId: "orgA", userId: "userA", role: "admin", tier: "shared", dbBinding: "HYPERDRIVE", requestId: "req-1" };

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

describe("list_orders cursors belong to one company and one person", () => {
  const position = { d: "2026-03-01", id: 42 };

  it("accepts a cursor from the same connection's own list", () => {
    const cursor = encodeCursor(ctx, position);
    expect(decodeCursor(ctx, cursor)).toEqual({ ok: true, position });
  });

  it("refuses it for another company, and for a colleague in the same company", () => {
    const cursor = encodeCursor(ctx, position);
    expect(decodeCursor({ orgId: "orgB", userId: "userA" }, cursor)).toEqual({ ok: false, reason: "not_yours" });
    expect(decodeCursor({ orgId: "orgA", userId: "userB" }, cursor)).toEqual({ ok: false, reason: "not_yours" });
  });

  it("refuses step 6's ownerless cursors and made-up ones", () => {
    const step6 = Buffer.from(JSON.stringify(position)).toString("base64url");
    expect(decodeCursor(ctx, step6)).toEqual({ ok: false, reason: "invalid" });
    expect(decodeCursor(ctx, "not-a-cursor")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("resolveTenant", () => {
  it("builds the context from the token and the membership table, and freezes it", async () => {
    const user = await connectNewUser("Rae Resolve");
    const resolved = await resolveTenant(env.AUTH_DB, { userId: user.userId, orgId: user.orgId }, "req-9");
    expect(resolved).toEqual({
      ok: true,
      ctx: { orgId: user.orgId, userId: user.userId, role: "admin", tier: "shared", dbBinding: "HYPERDRIVE", requestId: "req-9" },
    });
    if (resolved.ok) expect(Object.isFrozen(resolved.ctx)).toBe(true);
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

  it("refuses an admin tool to a demoted admin on their next call, with the same token", async () => {
    const user = await connectNewUser("Dee Demoted");
    expect((await callTool(user.token, "list_company_members", {})).result?.isError).toBeFalsy();
    await setRole(user, "member");
    const reply = await callTool(user.token, "list_company_members", {});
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

    await setRole(user, "member");
    const refused = await logsDuring(() => callTool(user.token, "list_company_members", {}));
    expect(refused.filter((l) => l.event === "tool_call")).toEqual([
      expect.objectContaining({ tool: "list_company_members", outcome: "refused" }),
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
