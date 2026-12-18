// Step 9: widget links checked the way a host sees them.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectNewUser } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

let token: string;
beforeAll(async () => {
  token = (await connectNewUser()).token;
});

async function rpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: "))?.slice("data: ".length);
  if (json === undefined) throw new Error(`No JSON-RPC message in response: ${text}`);
  const reply = JSON.parse(json) as { result?: unknown; error?: { message: string } };
  if (!reply.result) throw new Error(`${method} failed: ${reply.error?.message}`);
  return reply.result;
}

const LINKS: Record<string, string> = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  get_company_settings: "ui://stockroom/kpi-card.html",
  get_import_status: "ui://stockroom/kpi-card.html",
  get_report_status: "ui://stockroom/task-status.html",
  get_report_details: "ui://stockroom/task-status.html",
};

interface ListedTool {
  name: string;
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

describe("widget links", () => {
  it("links each widget tool to its widget", async () => {
    const result = await rpc("tools/list", {});
    const tools = (result as { tools: ListedTool[] }).tools;
    for (const tool of tools) {
      const expected = LINKS[tool.name];
      if (expected) {
        expect(tool._meta?.ui?.resourceUri, tool.name).toBe(expected);
      }
    }
    for (const name of ["create_order", "start_sales_report", "generate_sales_report", "approve_report"]) {
      const found = tools.find((t) => t.name === name);
      expect(found?._meta?.ui, name).toBeUndefined();
    }
  });

  it("get_report_details is app-only", async () => {
    const result = await rpc("tools/list", {});
    const tools = (result as { tools: ListedTool[] }).tools;
    const grd = tools.find((t) => t.name === "get_report_details");
    expect(grd?._meta?.ui?.visibility).toEqual(["app"]);
  });
});
