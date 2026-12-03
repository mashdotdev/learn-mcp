import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isTrustedClientUrl, workersCimdTransport } from "../src/cimd-transport";
import { connectNewUser, setRole } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

interface RpcReply {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    contents?: { text: string }[];
  };
  error?: { code: number; message: string };
}

// One JSON-RPC request to /mcp as the user who owns `token`. (example.com:
// see the note in auth.test.ts.)
async function rpc(
  token: string,
  method: string,
  params: Record<string, unknown>,
  name?: string,
): Promise<RpcReply> {
  const response = await exports.default.fetch("http://example.com/mcp", {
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
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        ...params,
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return JSON.parse(json ?? "{}") as RpcReply;
}

const callTool = (token: string, name: string, args: Record<string, unknown>) =>
  rpc(token, "tools/call", { name, arguments: args }, name);

describe("list_company_members is for admins only", () => {
  it("lists the company's members for an admin", async () => {
    const admin = await connectNewUser("Ada Admin");
    const reply = await callTool(admin.token, "list_company_members", {});
    expect(reply.result?.isError).toBeFalsy();
    expect(reply.result?.structuredContent?.members).toEqual([
      expect.objectContaining({ name: "Ada Admin", email: admin.email, role: "admin" }),
    ]);
  });

  it("refuses a member with a clear 403-style error, from their very next call", async () => {
    const user = await connectNewUser("Mo Member");
    // Demoted after connecting, with the same token: the role is read on
    // every request, so the change applies immediately.
    await setRole(user, "member");
    const reply = await callTool(user.token, "list_company_members", {});
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("Forbidden (403)");
    expect(reply.result?.content?.[0]?.text).toContain("only company admins");
    expect(reply.result?.structuredContent).toBeUndefined();
  });
});

describe("CIMD transport", () => {
  afterEach(() => vi.restoreAllMocks());

  it("trusts only exact, allowlisted https hosts", () => {
    expect(isTrustedClientUrl("https://chatgpt.com/oauth/client.json")).toBe(true);
    expect(isTrustedClientUrl("https://claude.ai/oauth/claude-code-client-metadata")).toBe(true);
    expect(isTrustedClientUrl("http://chatgpt.com/oauth/client.json")).toBe(false);
    expect(isTrustedClientUrl("https://evil.chatgpt.com/client.json")).toBe(false);
    expect(isTrustedClientUrl("https://chatgpt.com.evil.example/client.json")).toBe(false);
    expect(isTrustedClientUrl("https://chatgpt.com:8443/client.json")).toBe(false);
    expect(isTrustedClientUrl("https://user@chatgpt.com/client.json")).toBe(false);
  });

  it("refuses other hosts and methods without making a request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(workersCimdTransport("https://example.com/client.json")).rejects.toThrow();
    await expect(
      workersCimdTransport("https://chatgpt.com/oauth/client.json", { method: "POST" }),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns redirects unfollowed", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://10.0.0.1/" } }));
    const response = await workersCimdTransport("https://claude.ai/oauth/client.json");
    expect(response.status).toBe(302);
    expect(fetchSpy).toHaveBeenCalledWith(expect.any(Request), { redirect: "manual" });
  });
});
