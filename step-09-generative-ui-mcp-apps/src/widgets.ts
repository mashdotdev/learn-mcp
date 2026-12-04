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
import ordersTableHtml from "../widgets/dist/orders-table.html";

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

// Every widget the server serves. Add one entry per widget, built by
// `npm run build:widgets`.
export const WIDGETS: Widget[] = [
  {
    name: "Orders table",
    uri: ORDERS_TABLE_URI,
    description:
      "An interactive table of the company's orders, shown with list_orders results: sortable columns and a button for the next page.",
    html: ordersTableHtml,
  },
];

export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
      }),
    );
  }
}
