import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Sends one tools/call the way a 2026-07-28 client does: the method and tool
// name in headers, and the protocol version and capabilities in _meta.
async function callGreet(id: number, name: string): Promise<unknown> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        name: "greet",
        arguments: { name },
      },
    }),
  });
  expect(response.status).toBe(200);

  // The handler may answer as plain JSON or as a one-event SSE stream.
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
  if (json === undefined) throw new Error(`No JSON-RPC message in response: ${text}`);
  return JSON.parse(json);
}

describe("stateless /mcp handler", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all requests at once, so they overlap inside the same Worker isolate.
    const replies = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    replies.forEach((reply, i) => {
      expect(reply).toMatchObject({
        jsonrpc: "2.0",
        id: i + 1,
        result: {
          structuredContent: {
            greeting: `Hello, ${names[i]}! Welcome to Stockroom's MCP server.`,
          },
        },
      });
    });
  });
});
