// Step 9: the widgets, checked the way a host sees them. A host reads a
// tool's _meta.ui.resourceUri from tools/list, then fetches that ui://
// resource with resources/read and renders the HTML in a sandboxed iframe.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { formatAmount, formatDate, formatMonth, sortRows, todayUtc } from "../widgets/src/shared/format";
import { connectNewUser } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";
const MCP_APP_MIME = "text/html;profile=mcp-app";
// Which widget each tool opens. Every other tool opens none.
const LINKS: Record<string, string> = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  // Step 14: the TaskStatus card, opened by the read-only status tool and
  // fed by the app-only details tool.
  get_report_status: "ui://stockroom/task-status.html",
  get_report_details: "ui://stockroom/task-status.html",
};
const WIDGET_URIS = [...new Set(Object.values(LINKS))];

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
  description?: string;
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] }; "ui/resourceUri"?: string };
}

describe("widget links", () => {
  it("links each widget tool to its widget, in both the current and the older key, and no other tool", async () => {
    const { tools } = await rpc<{ tools: ListedTool[] }>("tools/list");
    for (const tool of tools) {
      const expected = LINKS[tool.name];
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(expected);
      expect(tool._meta?.["ui/resourceUri"], tool.name).toBe(expected);
    }
    // A write opens no widget by itself: the order form is opened by the
    // read-only open_order_form, and only the user's Submit calls create_order.
    expect(tools.find((t) => t.name === "create_order")?._meta?.ui).toBeUndefined();
    // Nor do the report writes: the card opens from get_report_status.
    for (const name of ["start_sales_report", "generate_sales_report", "approve_report"]) {
      expect(tools.find((t) => t.name === name)?._meta?.ui, name).toBeUndefined();
    }
  });

  it("keeps get_report_details for the widget only, and every other tool visible to the model", async () => {
    const { tools } = await rpc<{ tools: ListedTool[] }>("tools/list");
    for (const tool of tools) {
      const visibility = tool._meta?.ui?.visibility;
      if (tool.name === "get_report_details") expect(visibility).toEqual(["app"]);
      else expect(visibility ?? ["model", "app"], tool.name).toContain("model");
    }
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

// The model picks a widget by picking a tool, and it picks a tool from the
// descriptions. These check the routing words are there, so a later edit
// can't quietly send 'chart our sales' to a tool without a chart.
describe("widget routing in the descriptions", () => {
  const descriptions = async () => {
    const { tools } = await rpc<{ tools: ListedTool[] }>("tools/list");
    return new Map(tools.map((t) => [t.name, t.description ?? ""]));
  };

  it("says what each widget tool shows and how to reply when it does", async () => {
    const d = await descriptions();
    expect(d.get("list_orders")).toMatch(/table/);
    expect(d.get("get_sales_summary")).toMatch(/bar chart/);
    expect(d.get("open_order_form")).toMatch(/form/);
    expect(d.get("get_report_status")).toMatch(/status card/);
    for (const name of ["list_orders", "get_sales_summary", "get_report_status"]) expect(d.get(name), name).toMatch(/instead of repeating/);
  });

  it("points each overlapping tool at the one that owns the request", async () => {
    const d = await descriptions();
    // Orders vs totals vs a new order.
    expect(d.get("list_orders")).toMatch(/get_sales_summary/);
    expect(d.get("list_orders")).toMatch(/open_order_form/);
    expect(d.get("get_sales_summary")).toMatch(/list_orders/);
    // The fixed questions overlap the chart for three groupings.
    expect(d.get("answer_business_question")).toMatch(/use get_sales_summary instead/);
    // Entering an order: the form unless every detail is already confirmed.
    expect(d.get("create_order")).toMatch(/use open_order_form instead/);
    expect(d.get("open_order_form")).toMatch(/don't call create_order for the same order/);
  });
});

describe("the widget resources", () => {
  it("are listed as MCP Apps, and nothing else is", async () => {
    const { resources } = await rpc<{ resources: { uri: string; mimeType?: string }[] }>("resources/list");
    // Step 10 lists each skill's SKILL.md too (skill://, text/markdown, see
    // test/skills.test.ts). Every ui:// resource is a widget, and every
    // widget is an MCP App.
    const widgets = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(widgets.map((r) => r.uri).sort()).toEqual([...WIDGET_URIS].sort());
    for (const r of widgets) expect(r.mimeType, r.uri).toBe(MCP_APP_MIME);
    for (const r of resources.filter((r) => !r.uri.startsWith("ui://"))) {
      expect(r.uri).toMatch(/^skill:\/\/stockroom\/[a-z-]+\/SKILL\.md$/);
      expect(r.mimeType, r.uri).not.toBe(MCP_APP_MIME);
    }
  });

  it.each(WIDGET_URIS)("%s is one self-contained HTML page: nothing the sandbox would block", async (uri) => {
    const { contents } = await rpc<{ contents: { uri: string; mimeType: string; text: string }[] }>("resources/read", { uri }, uri);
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

  it("formats a month, and today in UTC", () => {
    expect(formatMonth("2026-03", "en-GB")).toBe("Mar 2026");
    expect(formatMonth("March")).toBe("March");
    expect(todayUtc(new Date("2026-12-04T23:30:00-05:00"))).toBe("2026-12-05");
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
