// The server side of the MCP Apps widgets: each built widget is served as a
// ui:// resource with the MCP Apps MIME type, which tells the host to render
// it in a sandboxed iframe rather than show it as text. A tool points at one
// of these URIs in its _meta.ui.resourceUri, and the host then passes the
// tool's result into the widget.
//
// Only the standard @modelcontextprotocol/ext-apps helpers are used, so the
// same resources work in Claude, ChatGPT and any other MCP Apps host.
//
// The HTML is the same for every company: it holds no data. A widget only
// ever sees data through tool results and tool calls, each of which goes
// through /mcp with the user's token and the tenant checks like any other
// call.
//
// Stockroom Inventory's widgets (NOTES.md section 4): the stock table, the
// reorder form, the purchase-order card and the KPI dashboard (prompt 5), and
// the plan card (billing). Which one appears is the model's choice, made from
// the tool descriptions in src/index.ts; each widget's description below
// says the same thing from the screen's side, so the two never disagree.
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import dashboardHtml from "../widgets/dist/kpi-dashboard.html";
import planUsageHtml from "../widgets/dist/plan-usage.html";
import poCardHtml from "../widgets/dist/po-card.html";
import reorderFormHtml from "../widgets/dist/reorder-form.html";
import stockTableHtml from "../widgets/dist/stock-table.html";

export interface Widget {
  // A short name for the resource list.
  name: string;
  uri: `ui://stockroom/${string}.html`;
  description: string;
  // widgets/dist/<name>.html, imported as text, e.g.
  //   import planUsageHtml from "../widgets/dist/plan-usage.html";
  html: string;
}

// Tools link to a widget by its URI (_meta.ui.resourceUri in src/index.ts).
export const PLAN_USAGE_URI = "ui://stockroom/plan-usage.html";
export const STOCK_TABLE_URI = "ui://stockroom/stock-table.html";
export const REORDER_FORM_URI = "ui://stockroom/reorder-form.html";
export const PO_CARD_URI = "ui://stockroom/po-card.html";
export const DASHBOARD_URI = "ui://stockroom/kpi-dashboard.html";

// Every widget the server serves. Add one entry per widget, built by
// `npm run build:widgets`. The descriptions say when each one appears,
// matching the tool descriptions in src/index.ts that choose it.
export const WIDGETS: Widget[] = [
  {
    name: "Plan and usage",
    uri: PLAN_USAGE_URI,
    description:
      "The plan card, shown when get_my_plan answers a question about the company's plan or usage: the plan and its status, one bar per monthly limit (tool calls, import rows) and when they reset, and a button that opens the plans page in the browser. It has no checkout: payment happens only on Stripe's page.",
    html: planUsageHtml,
  },
  {
    name: "Inventory dashboard",
    uri: DASHBOARD_URI,
    description:
      "The KPI dashboard, shown by get_inventory_dashboard when the user wants an overview or asks what needs attention: stock value at cost, low and out-of-stock counts, open, overdue and awaiting-approval orders, a bar chart of open orders by status (with a table view), and the top low products and overdue orders. Its buttons ask the chat for the next screen (the stock table, the reorder form, the order list).",
    html: dashboardHtml,
  },
  {
    name: "Stock table",
    uri: STOCK_TABLE_URI,
    description:
      "The stock table, shown by list_stock when the user wants to see or browse products or what is running low: sortable columns (SKU, product, category, on hand, reorder point, supplier), a LOW badge, a low-only filter and Load more. A button asks the chat to open the reorder form for the low items.",
    html: stockTableHtml,
  },
  {
    name: "Reorder form",
    uri: REORDER_FORM_URI,
    description:
      "The reorder form, shown by open_reorder_form when the user wants to reorder or restock without giving exact lines: a supplier picker, the suggested lines with editable quantities and that supplier's prices, the total and whether it needs a manager's approval. Submitting calls create_purchase_order; nothing is ordered until the user presses the button.",
    html: reorderFormHtml,
  },
  {
    name: "Purchase order card",
    uri: PO_CARD_URI,
    description:
      "The purchase-order card, shown by get_purchase_order, create_purchase_order, receive_delivery and approve_purchase_order: number, supplier, status, total, an overdue badge, a timeline, and the lines ordered and received. A manager can start approving or rejecting an order awaiting approval (they decide on Stockroom's approval page, which the card opens), and anyone can record a delivery against a sent order.",
    html: poCardHtml,
  },
];

// The widgets' Content Security Policy, said out loud rather than left to the
// host's default. Every list is empty: a widget loads nothing from the
// network, connects nowhere and embeds no frame. Its scripts and styles are
// inlined at build time (vite-plugin-singlefile), and its only channel is the
// host's postMessage bridge, so a name with markup in it, even if it ever
// reached the HTML, couldn't send data anywhere.
export const WIDGET_CSP = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] };

export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: { ui: { csp: WIDGET_CSP } } }],
      }),
    );
  }
}
