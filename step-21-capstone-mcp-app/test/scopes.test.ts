// Tokens and scopes (SECURITY.md risk 2).
//
// Two kinds of check, and each test names which one it proves:
//   - the TOKEN: signed by us, issued by us (iss), for this server (aud),
//     not expired (exp). Any failure is a 401 invalid_token.
//   - the SCOPES the user approved for this connection (src/scopes.ts). A
//     missing scope is a 403 insufficient_scope naming what to ask for, so
//     the client can step up. A missing ROLE is a tool error instead, because
//     more scopes can't make staff a manager.
// Bad tokens are made with the server's real signing key (Better Auth's
// signJWT), so each one is refused for exactly the claim the test changes and
// not for a bad signature.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { CONNECT_SCOPES, METHOD_SCOPES, SCOPE, TOOL_SCOPES } from "../src/scopes";
import { BASE, connectNewUser, setRole } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";
const MCP_URL = "http://example.com/mcp";
const READ_ONLY = "openid offline_access stockroom:read";
const READ_WRITE = "openid offline_access stockroom:read stockroom:write";

// One MCP request, returning the HTTP response itself so a test can check the
// status and the WWW-Authenticate header.
function post(token: string, method: string, params: Record<string, unknown> = {}, name?: string, capabilities = {}) {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
      },
    }),
  });
}
const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  post(token, "tools/call", { name, arguments: args }, name);

// The JSON-RPC reply, from a JSON body or a one-event SSE stream.
async function replyOf(response: Response): Promise<{ result?: { isError?: boolean; content?: { text: string }[]; tools?: { name: string }[] }; error?: unknown }> {
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return JSON.parse(json ?? "{}");
}

// The scopes a 403 challenge asks for.
function challengedScopes(response: Response): string[] {
  const header = response.headers.get("WWW-Authenticate") ?? "";
  expect(header).toContain('error="insufficient_scope"');
  return /scope="([^"]*)"/.exec(header)?.[1]?.split(" ") ?? [];
}

const claimsOf = (token: string): Record<string, unknown> =>
  JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

// A copy of a real access token with some claims changed, signed with the
// server's own key.
async function reSigned(token: string, changes: Record<string, unknown>): Promise<string> {
  const auth = createAuth(env);
  const { token: signed } = await auth.api.signJWT({ body: { payload: { ...claimsOf(token), ...changes } } });
  return signed;
}

describe("the token: issuer, audience and expiry", () => {
  it("accepts a re-signed copy of a real token, so the refusals below are about the claim alone", async () => {
    const { token } = await connectNewUser();
    expect((await post(await reSigned(token, {}), "tools/list")).status).toBe(200);
  });

  it("refuses a token issued for another server (wrong audience)", async () => {
    const { token } = await connectNewUser();
    const response = await post(await reSigned(token, { aud: "https://other-server.example/mcp" }), "tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("refuses our own auth server's token that wasn't issued for /mcp", async () => {
    // The audience Better Auth gives a JWT made for itself (a session JWT,
    // say): same issuer, same key, but not for this resource.
    const { token } = await connectNewUser();
    expect((await post(await reSigned(token, { aud: BASE }), "tools/list")).status).toBe(401);
  });

  it("refuses a token from another issuer", async () => {
    const { token } = await connectNewUser();
    const response = await post(await reSigned(token, { iss: "https://evil.example/api/auth" }), "tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("refuses an expired token", async () => {
    const { token } = await connectNewUser();
    const now = Math.floor(Date.now() / 1000);
    const response = await post(await reSigned(token, { iat: now - 7200, exp: now - 60 }), "tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toMatch(/error="invalid_token", error_description="[^"]*expired/);
  });

  it("answers a missing token with 401, where to sign in, and which scopes to ask for", async () => {
    const response = await exports.default.fetch(MCP_URL, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    const header = response.headers.get("WWW-Authenticate") ?? "";
    expect(header).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource`);
    expect(header).toContain(`scope="${CONNECT_SCOPES.join(" ")}"`);
  });
});

describe("scopes per tool", () => {
  it("gives every tool the server lists exactly one scope in TOOL_SCOPES, and lists every tool in the table", async () => {
    const { token } = await connectNewUser();
    const listed = (await replyOf(await post(token, "tools/list"))).result!.tools!.map((t) => t.name).sort();
    expect(listed).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("refuses every request, tools/list included, from a token without stockroom:read", async () => {
    const { token } = await connectNewUser("No Scopes", "openid offline_access");
    const response = await post(token, "tools/list");
    expect(response.status).toBe(403);
    // It asks for what is missing on top of what the token has, so a client
    // that replaces its scopes instead of adding to them still ends up whole.
    expect(challengedScopes(response)).toEqual(expect.arrayContaining(["openid", "offline_access", SCOPE.read]));
  });

  it("lets a read-only connection read, and refuses every write and manager tool before it runs", async () => {
    const { token } = await connectNewUser("Read Only", READ_ONLY);
    expect((await callTool(token, "list_my_companies")).status).toBe(200);
    for (const [tool, scope] of Object.entries(TOOL_SCOPES)) {
      if (scope === SCOPE.read) continue;
      const response = await callTool(token, tool);
      expect(response.status, tool).toBe(403);
      expect(challengedScopes(response), tool).toEqual(expect.arrayContaining([SCOPE.read, scope]));
    }
  });

  it("lets a read-write connection read, and steps up to stockroom:admin for every manager tool", async () => {
    const { token } = await connectNewUser("Read Write", READ_WRITE);
    // Reads D1 only, so this also runs in CI, without Neon.
    const read = await callTool(token, "list_my_companies");
    expect(read.status).toBe(200);
    expect((await replyOf(read)).result?.isError).toBeFalsy();
    for (const [tool, scope] of Object.entries(TOOL_SCOPES)) {
      if (scope !== SCOPE.admin) continue;
      const response = await callTool(token, tool);
      expect(response.status, tool).toBe(403);
      // The whole set to ask for: what it holds plus admin.
      expect(challengedScopes(response), tool).toEqual(
        expect.arrayContaining(["offline_access", SCOPE.read, SCOPE.write, SCOPE.admin]),
      );
    }
  });

  it("checks the ROLE as well: a staff member's token with stockroom:admin still can't use a manager tool", async () => {
    const member = await connectNewUser("Scoped Staff");
    await setRole(member, "staff");
    const response = await callTool(member.token, "invite_member", { email: "someone@example.com" });
    // Not a 403: the scope is fine, and stepping up can't help. The tool
    // itself refuses, from the role in the membership table.
    expect(response.status).toBe(200);
    const reply = await replyOf(response);
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("only company managers");
  });

  it("lets a manager with stockroom:admin use a manager tool", async () => {
    const manager = await connectNewUser("Scoped Manager");
    const reply = await replyOf(await callTool(manager.token, "invite_member", { email: "someone@example.com" }));
    // Past the scope and role checks: the tool now asks the user to confirm
    // (the two-call fallback, since this request declares no elicitation).
    const text = reply.result?.content?.map((c) => c.text).join("\n") ?? "";
    expect(reply.error).toBeUndefined();
    expect(text).toContain("waiting for the user's confirmation");
    expect(text).not.toContain("Forbidden");
  });
});

describe("scopes for other methods", () => {
  it("has no method beyond tools that changes anything yet (no Tasks or Events)", () => {
    expect(METHOD_SCOPES).toEqual({});
  });

  it("lets a read-only connection list and read the widgets", async () => {
    const { token } = await connectNewUser("Read Only Reader", READ_ONLY);
    expect((await post(token, "resources/list")).status).toBe(200);
    const uri = "ui://stockroom/plan-usage.html";
    expect((await post(token, "resources/read", { uri }, uri)).status).toBe(200);
  });
});

describe("discovery", () => {
  it("advertises read, write and admin, so clients without a working step-up (ChatGPT) still get manager tools", async () => {
    const resource = (await (await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource`)).json()) as {
      scopes_supported?: string[];
    };
    expect(resource.scopes_supported).toEqual([SCOPE.read, SCOPE.write, SCOPE.admin]);
    const issuer = (await (await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`)).json()) as {
      scopes_supported?: string[];
    };
    expect(issuer.scopes_supported).toContain(SCOPE.admin);
  });
});

describe("no token passthrough", () => {
  const SOURCES = Object.entries(env.SOURCE_FILES);
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("never reads the Authorization header or the token after the gate", () => {
    for (const [file, text] of SOURCES) {
      expect(code(text), `${file} reads the Authorization header`).not.toMatch(/headers\.get\(\s*["']authorization["']/i);
      expect(code(text), `${file} reads authInfo.token`).not.toMatch(/authInfo\??\.token|\bctx\.token\b/);
    }
  });

  it("never sends an Authorization header on any outbound request", () => {
    for (const [file, text] of SOURCES) {
      expect(code(text), `${file} sets an Authorization header`).not.toMatch(/["']?authorization["']?\s*:/i);
    }
  });
});
