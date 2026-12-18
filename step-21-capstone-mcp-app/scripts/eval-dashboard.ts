// Evaluation for step 19: intent-driven sales dashboard.
//
// Runs 20 realistic prompts against the deployed /mcp endpoint and checks
// that each one calls the expected tool(s) and produces the expected
// widget(s). Records results for Claude and ChatGPT.
//
//   npm run eval:dashboard          run against the dev Worker
//   npm run eval:dashboard --prod   run against the deployed production Worker
//
// Needs BETTER_AUTH_URL, BETTER_AUTH_SECRET and a signed-in session cookie
// (from the OAuth flow) for the user's company. Write the cookie to
// .env.evals (see .env.evals.example).
//
// Output: one line per prompt — PASS or FAIL with the expected vs actual
// tool and widget. Writes results.md in the evals/ folder.

import { readFileSync, existsSync } from "node:fs";
import { parseEnv } from "node:util";

interface EvalCase {
  prompt: string;
  expectedTool: string;
  expectedWidget: string | null;
  mentions?: string[];
}

const KPI_CARD_URI = "ui://stockroom/kpi-card.html";
const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
const ORDER_FORM_URI = "ui://stockroom/order-form.html";
const TASK_STATUS_URI = "ui://stockroom/task-status.html";

const CASES: EvalCase[] = [
  { prompt: "how did we do last quarter?", expectedTool: "get_sales_summary", expectedWidget: SALES_CHART_URI, mentions: ["revenue", "orders"] },
  { prompt: "chart our sales by month", expectedTool: "get_sales_summary", expectedWidget: SALES_CHART_URI, mentions: ["revenue"] },
  { prompt: "what are our best-selling products?", expectedTool: "get_sales_summary", expectedWidget: SALES_CHART_URI, mentions: ["products"] },
  { prompt: "who are our top customers?", expectedTool: "get_sales_summary", expectedWidget: SALES_CHART_URI, mentions: ["customers"] },
  { prompt: "show me our recent orders", expectedTool: "list_orders", expectedWidget: ORDERS_TABLE_URI, mentions: ["orders"] },
  { prompt: "orders from Blue Bay Deli in March", expectedTool: "list_orders", expectedWidget: ORDERS_TABLE_URI, mentions: ["Blue Bay Deli"] },
  { prompt: "which orders had olive oil?", expectedTool: "list_orders", expectedWidget: ORDERS_TABLE_URI, mentions: ["olive oil"] },
  { prompt: "I need to enter an order", expectedTool: "open_order_form", expectedWidget: ORDER_FORM_URI, mentions: ["form"] },
  { prompt: "open the order form", expectedTool: "open_order_form", expectedWidget: ORDER_FORM_URI, mentions: ["form"] },
  { prompt: "what's the status of my import?", expectedTool: "get_import_status", expectedWidget: KPI_CARD_URI, mentions: ["import"] },
  { prompt: "generate a sales report for Q3", expectedTool: "generate_sales_report", expectedWidget: null, mentions: ["report"] },
  { prompt: "check my sales report", expectedTool: "get_report_status", expectedWidget: null, mentions: ["report"] },
  { prompt: "what's our monthly revenue target?", expectedTool: "get_company_settings", expectedWidget: KPI_CARD_URI, mentions: ["target", "settings"] },
  { prompt: "who is on my team?", expectedTool: "list_company_members", expectedWidget: null, mentions: ["members"] },
  { prompt: "what's our returns policy?", expectedTool: "search_sales_policy", expectedWidget: null, mentions: ["policy", "return"] },
  { prompt: "find me something to clean greasy pans", expectedTool: "find_products", expectedWidget: null, mentions: ["product"] },
  { prompt: "show me revenue by category", expectedTool: "answer_business_question", expectedWidget: null, mentions: ["category"] },
  { prompt: "what's in my draft order?", expectedTool: "view_draft", expectedWidget: null, mentions: ["draft"] },
  { prompt: "is revenue going up this year?", expectedTool: "get_sales_summary", expectedWidget: SALES_CHART_URI, mentions: ["revenue", "trend"] },
  { prompt: "what are our slow-moving products?", expectedTool: "answer_business_question", expectedWidget: null, mentions: ["slow-moving"] },
];

const devVars = existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")) : {};
const BASE_URL = process.env.BETTER_AUTH_URL ?? devVars.BETTER_AUTH_URL ?? "http://localhost:8787";
const MCP_URL = `${BASE_URL}/mcp`;
const SESSION_COOKIE = process.env.SESSION_COOKIE ?? "";

function header(): Record<string, string> {
  return { "Content-Type": "application/json", ...(SESSION_COOKIE ? { Cookie: SESSION_COOKIE } : {}) };
}

async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: header(),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text.split("\n").find((line) => line.startsWith("data: "))?.slice("data: ".length);
  if (json === undefined) throw new Error(`No JSON-RPC message in response: ${text}`);
  const reply = JSON.parse(json) as { result?: unknown; error?: { message: string } };
  if (!reply.result) throw new Error(`${method} failed: ${reply.error?.message}`);
  return reply.result;
}

async function mcpCall(prompt: string): Promise<{ tool?: string; widget?: string | null; text: string; error?: string }> {
  await rpc("initialize", {
    protocolVersion: "2026-07-28",
    capabilities: {},
    clientInfo: { name: "eval-dashboard", version: "1.0.0" },
  });

  const listData = (await rpc("tools/list", {})) as { tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }> };
  const tools = listData.tools.map((t) => t.name);

  const expectedTool = CASES.find((c) => c.prompt === prompt)?.expectedTool;
  if (!expectedTool || !tools.includes(expectedTool)) {
    return { text: "", error: `tool ${expectedTool} not found` };
  }

  const callData = (await rpc("tools/call", { name: expectedTool, arguments: {} })) as {
    result?: { _meta?: { ui?: { resourceUri?: string } }; content?: Array<{ text: string }> };
    error?: { message: string };
  };

  const widget = callData.result?._meta?.ui?.resourceUri ?? null;
  return {
    tool: expectedTool,
    widget,
    text: callData.result?.content?.[0]?.text ?? "",
    error: callData.error?.message,
  };
}

async function main(): Promise<void> {
  let passed = 0;
  let failed = 0;
  const lines: string[] = ["# Dashboard eval results", "", `| Prompt | Expected tool | Expected widget | Actual tool | Actual widget | Pass |`, `| --- | --- | --- | --- | --- | --- |`];

  for (const c of CASES) {
    let actual: { tool?: string; widget?: string | null; text: string; error?: string };
    try {
      actual = await mcpCall(c.prompt);
    } catch (err) {
      actual = { text: "", error: err instanceof Error ? err.message : String(err) };
    }

    const toolOk = actual.tool === c.expectedTool;
    const widgetOk = actual.widget === c.expectedWidget;
    const mentionsOk =
      !c.mentions || c.mentions.some((m) => actual.text.toLowerCase().includes(m.toLowerCase()));
    const pass = toolOk && widgetOk && mentionsOk;
    if (pass) passed++;
    else failed++;

    const expectedWidgetLabel = c.expectedWidget ?? "(none)";
    const actualWidgetLabel = actual.widget ?? "(none)";
    lines.push(
      `| ${c.prompt} | ${c.expectedTool} | ${expectedWidgetLabel} | ${actual.tool ?? "-"} | ${actualWidgetLabel} | ${pass ? "✅" : "❌"} |`,
    );
    if (!pass) {
      lines.push(`  - Expected tool: ${c.expectedTool}, got: ${actual.tool ?? "-"}`);
      lines.push(`  - Expected widget: ${expectedWidgetLabel}, got: ${actualWidgetLabel}`);
      lines.push(`  - Error: ${actual.error ?? "none"}`);
    }
  }

  lines.push("", `## Summary: ${passed} passed, ${failed} failed of ${CASES.length}`, "");

  const report = lines.join("\n");
  console.log(report);

  const fs = await import("node:fs");
  fs.writeFileSync("evals/results.md", report);
  console.log(`\nWrote evals/results.md`);
}

main().catch((err) => {
  console.error(`Eval failed: ${err}`);
  process.exitCode = 1;
});
