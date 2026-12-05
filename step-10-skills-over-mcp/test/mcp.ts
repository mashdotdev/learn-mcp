// Test-only: call one MCP tool through /mcp the way Claude and ChatGPT do,
// with a user's access token, and return the JSON-RPC reply.
import { exports } from "cloudflare:workers";

const PROTOCOL_VERSION = "2026-07-28";

export interface ToolReply {
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

export async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        name,
        arguments: args,
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text.split("\n").find((l) => l.startsWith("data: "))?.slice("data: ".length);
  return JSON.parse(json ?? "{}") as ToolReply;
}

// Any other MCP method (skills/list, skills/get, resources/read,
// server/discover), sent the way a host sends it. Returns the whole JSON-RPC
// reply, so a test can check an error as well as a result. `name` goes in
// the Mcp-Name header: the resource URI for resources/read.
export async function callMethod<T = Record<string, unknown>>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
): Promise<{ result?: T; error?: { code: number; message: string } }> {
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
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text.split("\n").find((l) => l.startsWith("data: "))?.slice("data: ".length);
  return JSON.parse(json ?? "{}");
}

