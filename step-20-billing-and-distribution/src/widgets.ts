// The server side of the MCP Apps widgets (step 9): each built widget is
// served as a ui:// resource with the MCP Apps MIME type, which tells the host
// to render it in a sandboxed iframe rather than show it as text. A tool
// points at one of these URIs in its _meta.ui.resourceUri, and the host then
// passes the tool's result into the widget.
//
// Only the standard @modelcontextprotocol/ext-apps helpers are used, so the
// same resources work in Claude, ChatGPT and any other MCP Apps host.
//
// The HTML is the same for every company: it holds no data. A widget only
// ever sees data through tool results and tool calls, each of which goes
// through /mcp with the user's token and the tenant checks like any other
// call.
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import kpiCardHtml from "../widgets/dist/kpi-card.html";
import orderFormHtml from "../widgets/dist/order-form.html";
import ordersTableHtml from "../widgets/dist/orders-table.html";
import planUsageHtml from "../widgets/dist/plan-usage.html";
import salesChartHtml from "../widgets/dist/sales-chart.html";
import taskStatusHtml from "../widgets/dist/task-status.html";

export interface Widget {
  // A short name for the resource list.
  name: string;
  uri: `ui://stockroom/${string}.html`;
  description: string;
  // widgets/dist/<name>.html, imported as text, e.g.
  //   import ordersTableHtml from "../widgets/dist/orders-table.html";
  html: string;
}

// Tools link to a widget by its URI (_meta.ui.resourceUri in src/index.ts).
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
export const KPI_CARD_URI = "ui://stockroom/kpi-card.html";
export const PLAN_USAGE_URI = "ui://stockroom/plan-usage.html";

// Every widget the server serves. Add one entry per widget, built by
// `npm run build:widgets`. The descriptions say when each one appears,
// matching the tool descriptions in src/index.ts that choose it.
export const WIDGETS: Widget[] = [
  {
    name: "Orders table",
    uri: ORDERS_TABLE_URI,
    description:
      "The orders table, shown when list_orders answers a request to see or find orders: one row per order (number, date, customer, city, lines, units, total), sortable columns and a Load more button for the next page.",
    html: ordersTableHtml,
  },
  {
    name: "Sales chart",
    uri: SALES_CHART_URI,
    description:
      "The sales chart, shown when get_sales_summary answers a question about totals, trends or rankings: the period's totals, then revenue bars by month, product or customer.",
    html: salesChartHtml,
  },
  {
    name: "KPI card",
    uri: KPI_CARD_URI,
    description:
      "The KPI card, shown alongside the sales chart or on its own when the user asks for headline figures: revenue, order count, average order and largest order. The chart draws the trend; this card states the headline.",
    html: kpiCardHtml,
  },
  {
    name: "Order form",
    uri: ORDER_FORM_URI,
    description:
      "The order form, shown when open_order_form is called to enter a new order: pick a customer, add product lines and quantities, see a running total, and record it with one button, which calls create_order.",
    html: orderFormHtml,
  },
  {
    name: "Task status",
    uri: TASK_STATUS_URI,
    description:
      "The sales report status card (step 14), shown when get_report_status checks a report: its progress while the Workflow builds it (pages of orders read, the current step, or a wait for the user to confirm a long report), then the finished report: totals, revenue by month, top products and customers, and whether it is published.",
    html: taskStatusHtml,
  },
  {
    name: "Plan and usage",
    uri: PLAN_USAGE_URI,
    description:
      "The plan card (step 20), shown when get_my_plan answers a question about the company's plan or usage: the plan and its status, one bar per monthly limit (tool calls, searches by meaning, report-months, import rows) and when they reset, and a button that opens the plans page in the browser. It has no checkout: payment happens only on Stripe's page.",
    html: planUsageHtml,
  },
];

// Step 18 (risk 11): the widgets' Content Security Policy, said out loud
// rather than left to the host's default. Every list is empty: a widget
// loads nothing from the network, connects nowhere and embeds no frame. Its
// scripts and styles are inlined at build time (vite-plugin-singlefile), and
// its only channel is the host's postMessage bridge, so a name with markup
// in it, even if it ever reached the HTML, couldn't send data anywhere.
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
