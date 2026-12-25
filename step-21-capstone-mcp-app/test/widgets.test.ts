// Step 9: widget links checked the way a host sees them.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callMethod } from "./mcp";
import { connectNewUser } from "./oauth";

let token: string;
beforeAll(async () => {
  token = (await connectNewUser()).token;
});

// Each tool that shows a widget, and the widget it shows. Every other tool
// answers in text and structured content only.
const LINKS: Record<string, string> = {
  get_my_plan: "ui://stockroom/plan-usage.html",
  get_inventory_dashboard: "ui://stockroom/kpi-dashboard.html",
  list_stock: "ui://stockroom/stock-table.html",
  open_reorder_form: "ui://stockroom/reorder-form.html",
  get_purchase_order: "ui://stockroom/po-card.html",
  create_purchase_order: "ui://stockroom/po-card.html",
  receive_delivery: "ui://stockroom/po-card.html",
  approve_purchase_order: "ui://stockroom/po-card.html",
};

interface ListedTool {
  name: string;
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

describe("widget links", () => {
  it("links each widget tool to its widget, and no other tool to any", async () => {
    const { result } = await callMethod<{ tools: ListedTool[] }>(token, "tools/list");
    for (const tool of result!.tools) {
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(LINKS[tool.name]);
    }
  });

  it.skipIf(!env.DATABASE_URL)("serves every linked widget as an MCP App resource", async () => {
    const { result } = await callMethod<{ resources: { uri: string; mimeType?: string }[] }>(token, "resources/list");
    for (const uri of new Set(Object.values(LINKS))) {
      const listed = result!.resources.find((r) => r.uri === uri);
      expect(listed, uri).toBeDefined();
      expect(listed?.mimeType, uri).toContain("text/html");
    }
  });
});
