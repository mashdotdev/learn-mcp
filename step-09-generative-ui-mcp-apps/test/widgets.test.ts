// Step 9: the widgets, checked the way a host sees them. A host reads a
// tool's _meta.ui.resourceUri from tools/list, then fetches that ui://
// resource with resources/read and renders the HTML in a sandboxed iframe.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { formatAmount, formatDate, sortRows } from "../widgets/src/shared/format";
import { connectNewUser } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";
const MCP_APP_MIME = "text/html;profile=mcp-app";
const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";

let token: string;
beforeAll(async () => {
  token = (await connectNewUser()).token;
});

// One JSON-RPC call to /mcp with the user's token, as a host makes it.
async function rpc<T>(method: string, params: Record<string, unknown> = {}, name?: string): Promise<T> {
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
  expect(response.status).toBe(200);
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
  if (json === undefined) throw new Error(`No JSON-RPC message in response: ${text}`);
  const reply = JSON.parse(json) as { result?: T; error?: { message: string } };
  if (!reply.result) throw new Error(`${method} failed: ${reply.error?.message}`);
  return reply.result;
}

interface ListedTool {
  name: string;
  _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string };
}

describe("widget links", () => {
  it("links list_orders to the orders table, in both the current and the older key", async () => {
    const { tools } = await rpc<{ tools: ListedTool[] }>("tools/list");
    const listOrders = tools.find((t) => t.name === "list_orders");
    expect(listOrders?._meta?.ui?.resourceUri).toBe(ORDERS_TABLE_URI);
    expect(listOrders?._meta?.["ui/resourceUri"]).toBe(ORDERS_TABLE_URI);
  });

  it("links no tool to a widget the server doesn't serve", async () => {
    const { tools } = await rpc<{ tools: ListedTool[] }>("tools/list");
    const { resources } = await rpc<{ resources: { uri: string }[] }>("resources/list");
    const served = new Set(resources.map((r) => r.uri));
    for (const tool of tools) {
      const uri = tool._meta?.ui?.resourceUri;
      if (uri) expect(served, `${tool.name} -> ${uri}`).toContain(uri);
    }
  });
});

describe("the orders table resource", () => {
  it("is listed as an MCP App", async () => {
    const { resources } = await rpc<{ resources: { uri: string; mimeType?: string }[] }>("resources/list");
    expect(resources.find((r) => r.uri === ORDERS_TABLE_URI)?.mimeType).toBe(MCP_APP_MIME);
  });

  it("is one self-contained HTML page: nothing the sandbox would block", async () => {
    const { contents } = await rpc<{ contents: { uri: string; mimeType: string; text: string }[] }>(
      "resources/read",
      { uri: ORDERS_TABLE_URI },
      ORDERS_TABLE_URI,
    );
    expect(contents).toHaveLength(1);
    const [page] = contents;
    expect(page!.mimeType).toBe(MCP_APP_MIME);
    expect(page!.text).toMatch(/^<!doctype html>/i);
    expect(page!.text).toContain('<div id="root">');
    expect(page!.text).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
    expect(page!.text).not.toMatch(/<link\b[^>]*rel\s*=\s*["']?stylesheet/i);
  });
});

describe("widget formatting", () => {
  it("formats a calendar date the same in every time zone", () => {
    expect(formatDate("2026-03-01", "en-GB")).toBe("1 Mar 2026");
    expect(formatDate("not a date")).toBe("not a date");
  });

  it("shows amounts with two decimals", () => {
    expect(formatAmount(1234.5, "en-US")).toBe("1,234.50");
  });

  it("sorts numbers by value and keeps ties in their original order", () => {
    const rows = [
      { id: "a", total: 10 },
      { id: "b", total: 2 },
      { id: "c", total: 10 },
    ];
    expect(sortRows(rows, "total", "asc").map((r) => r.id)).toEqual(["b", "a", "c"]);
    expect(sortRows(rows, "total", "desc").map((r) => r.id)).toEqual(["a", "c", "b"]);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("sorts text naturally, so ORD-9 comes before ORD-10", () => {
    const rows = [{ no: "ORD-10" }, { no: "ORD-9" }];
    expect(sortRows(rows, "no", "asc").map((r) => r.no)).toEqual(["ORD-9", "ORD-10"]);
  });
});
