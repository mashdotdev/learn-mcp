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
// Stockroom Inventory's own widgets (stock table, reorder form, PO card, KPI
// dashboard: NOTES.md section 4) are added in prompt 5. Until then the plan
// card is the only one.
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import planUsageHtml from "../widgets/dist/plan-usage.html";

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
