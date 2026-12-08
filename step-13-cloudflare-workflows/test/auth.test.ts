import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, browser, connectNewUser, removeMember } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

// Like the other test files, call /mcp on example.com: for localhost the MCP
// handler requires a Host header (a DNS-rebinding guard), which the test
// runtime's fetch doesn't send. Tokens are checked against BETTER_AUTH_URL,
// not the request's host, so this changes nothing about the auth checks.
const MCP_URL = "http://example.com/mcp";

// A tools/list request to /mcp, with or without an Authorization header.
function listTools(authorization?: string) {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
      ...(authorization ? { Authorization: authorization } : {}),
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
}

describe("/mcp without a valid token", () => {
  it("answers 401 and points to the protected-resource metadata", async () => {
    const response = await listTools();
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource`,
    );
  });

  it("rejects a token that isn't one of ours", async () => {
    const response = await listTools("Bearer not-a-real-token");
    expect(response.status).toBe(401);
  });

  it("rejects a real token whose signature was tampered with", async () => {
    const { token } = await connectNewUser();
    const [header, payload, signature] = token.split(".");
    const flipped = signature.startsWith("A") ? `B${signature.slice(1)}` : `A${signature.slice(1)}`;
    const response = await listTools(`Bearer ${header}.${payload}.${flipped}`);
    expect(response.status).toBe(401);
  });

  it("lets a browser's CORS preflight through without a token", async () => {
    const response = await exports.default.fetch(MCP_URL, {
      method: "OPTIONS",
      headers: { Origin: BASE, "Access-Control-Request-Method": "POST" },
    });
    expect(response.status).not.toBe(401);
  });
});

describe("/mcp with a valid token", () => {
  it("serves MCP requests", async () => {
    const { token } = await connectNewUser();
    const response = await listTools(`Bearer ${token}`);
    expect(response.status).toBe(200);
  });

  it("carries the personal company created at sign-up, with the user as its admin", async () => {
    const connection = await connectNewUser();
    const { results } = await env.AUTH_DB.prepare(
      `select "organizationId", "role" from "member" where "userId" = ?`,
    )
      .bind(connection.userId)
      .all();
    expect(results).toEqual([{ organizationId: connection.orgId, role: "admin" }]);
  });

  it("stops working on the next request once the user is removed from the company", async () => {
    const connection = await connectNewUser();
    expect((await listTools(`Bearer ${connection.token}`)).status).toBe(200);
    await removeMember(connection);
    const response = await listTools(`Bearer ${connection.token}`);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("no longer a member");
  });
});

describe("abuse limits", () => {
  it("slows down password guessing from one IP address", async () => {
    const call = browser("203.0.113.7");
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const reply = await call("/api/auth/sign-in/email", {
        json: { email: "nobody@example.com", password: "wrong-password" },
        allowError: true,
      });
      statuses.push(reply.status);
    }
    // Wrong passwords get 401 until the limit, then 429 Too Many Requests.
    expect(statuses[0]).toBe(401);
    expect(statuses).toContain(429);
  });

  it("doesn't let a cross-site page sign people up (CSRF)", async () => {
    const response = await exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ name: "x", email: "csrf@example.com", password: "correct-horse-battery" }),
    });
    expect(response.status).toBe(403);
  });

  it("only issues tokens to a signed-in person, never for client credentials", async () => {
    const call = browser();
    const reg = await call("/api/auth/oauth2/register", {
      json: {
        client_name: "Machine",
        redirect_uris: ["https://machine.example/cb"],
        grant_types: ["client_credentials"],
        token_endpoint_auth_method: "client_secret_basic",
      },
      allowError: true,
    });
    expect(reg.status).toBe(400);
  });
});

describe("discovery metadata", () => {
  it("names this server as the resource and Better Auth as its authorization server", async () => {
    const response = await exports.default.fetch(
      `${BASE}/.well-known/oauth-protected-resource`,
    );
    expect(await response.json()).toMatchObject({
      resource: `${BASE}/mcp`,
      authorization_servers: [`${BASE}/api/auth`],
    });
  });

  it("advertises CIMD, public clients and DCR, as Claude and ChatGPT expect", async () => {
    const response = await exports.default.fetch(
      `${BASE}/.well-known/oauth-authorization-server/api/auth`,
    );
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: `${BASE}/api/auth`,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      registration_endpoint: `${BASE}/api/auth/oauth2/register`,
      code_challenge_methods_supported: ["S256"],
    });
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
  });
});
