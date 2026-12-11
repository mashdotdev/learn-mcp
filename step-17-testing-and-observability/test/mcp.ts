// Test-only: call one MCP tool through /mcp the way Claude and ChatGPT do,
// with a user's access token, and return the JSON-RPC reply.
import { exports } from "cloudflare:workers";

const PROTOCOL_VERSION = "2026-07-28";

// The client capabilities a request declares. Hosts without extensions send
// {}; a host that supports MCP tasks (step 14) declares the Tasks extension.
export const PLAIN_CLIENT = {};
export const TASKS_CLIENT = { extensions: { "io.modelcontextprotocol/tasks": {} } };
// Tasks plus form elicitation: a host that can answer a task's question
// (a report over 12 months, step 14).
export const TASKS_FORM_CLIENT = { ...TASKS_CLIENT, elicitation: { form: {} } };

export interface ToolReply {
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    // A task (step 14): resultType "task", taskId, status and the rest.
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data?: unknown };
}

// Calls a tool. If the tool asks the user to confirm with the two-call
// fallback (step 17, src/confirm.ts), this plays a user who says yes: it
// calls again with the confirmation token and the word they were asked to
// type. Most tests are about what a tool does once confirmed; the
// confirmations themselves are tested in test/confirmations.test.ts, which
// passes { confirm: false } or sends raw requests.
export async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
  clientCapabilities: Record<string, unknown> = PLAIN_CLIENT,
  { confirm = true }: { confirm?: boolean } = {},
): Promise<ToolReply> {
  const reply = await callToolOnce(token, name, args, clientCapabilities);
  const asked = reply.result?.structuredContent;
  if (!confirm || asked?.confirmation_required !== true) return reply;
  return callToolOnce(token, name, { ...args, confirmation_token: asked.confirmation_token, confirm: asked.confirm_word }, clientCapabilities);
}

async function callToolOnce(
  token: string,
  name: string,
  args: Record<string, unknown>,
  clientCapabilities: Record<string, unknown>,
): Promise<ToolReply> {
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
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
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
  clientCapabilities: Record<string, unknown> = PLAIN_CLIENT,
): Promise<{ result?: T; error?: { code: number; message: string; data?: unknown } }> {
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
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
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

