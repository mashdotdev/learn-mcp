// SalesChart: the screen for get_sales_summary. Revenue per month, product or
// customer as horizontal bars (long product and customer names stay
// readable), with the period's totals above.
//
// No chart library: a bar is a div whose width is its share of the largest
// value. That keeps the widget a few KB; a charting package would add more
// than the whole table widget. A hidden table carries the same numbers for
// screen readers.
//
// Calling a tool back through the host: the widget asks for the company's
// currency with app.callServerTool("get_company_settings"). The call goes
// widget -> host (postMessage) -> /mcp with the user's token -> the server,
// which checks the company and role like any call from the model, and the
// result comes back the same way. The widget never talks to the server
// directly, and never names a company.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ResultRow, SalesSummaryOutput } from "../../src/tool-shapes.ts";
import { formatAmount, formatCount, formatDate, formatMonth } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./sales-chart.css";

const GROUP_NOUN = { month: "month", product: "product", customer: "customer" } as const;

function readSummary(result: CallToolResult): SalesSummaryOutput | null {
  const data = result.structuredContent as Partial<SalesSummaryOutput> | undefined;
  if (!data || !Array.isArray(data.groups) || !(data.group_by && data.group_by in GROUP_NOUN)) return null;
  return {
    group_by: data.group_by,
    from: data.from ?? null,
    to: data.to ?? null,
    totals: data.totals ?? null,
    groups: data.groups,
    truncated: data.truncated === true,
  };
}

const num = (row: ResultRow | null, key: string): number | null => {
  const value = row?.[key];
  return typeof value === "number" ? value : null;
};

interface Bar {
  label: string;
  // e.g. "Dairy" for a product, "Karachi" for a customer.
  detail: string | null;
  revenue: number;
  // "12 orders" or "340 units".
  count: string | null;
}

function toBars(summary: SalesSummaryOutput): Bar[] {
  return summary.groups.map((row) => {
    const name = String(row[summary.group_by] ?? "");
    const orders = num(row, "orders");
    const units = num(row, "units_sold");
    const detail = typeof row.category === "string" ? row.category : typeof row.city === "string" ? row.city : null;
    return {
      label: summary.group_by === "month" ? formatMonth(name) : name,
      detail,
      revenue: num(row, "revenue") ?? 0,
      count:
        orders !== null
          ? `${formatCount(orders)} order${orders === 1 ? "" : "s"}`
          : units !== null
            ? `${formatCount(units)} unit${units === 1 ? "" : "s"}`
            : null,
    };
  });
}

// The company's currency, asked for through the host once the widget is up.
// Optional: if the call fails or no currency is set, amounts show without it.
function useCurrency(app: App): string | null {
  const [currency, setCurrency] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    app
      .callServerTool({ name: "get_company_settings", arguments: {} })
      .then((result) => {
        const settings = (result.structuredContent as { settings?: { currency?: unknown } | null } | undefined)?.settings;
        if (live && !result.isError && typeof settings?.currency === "string") setCurrency(settings.currency);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [app]);
  return currency;
}

function SalesChartApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom sales chart");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading sales…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const summary = readSummary(toolResult);
  if (!summary) return <p className="sr-error" role="alert">The sales summary arrived in a shape this chart doesn't understand.</p>;
  // No orders in the period, or no sales data at all: the tool's text says which.
  if (!summary.totals || summary.groups.length === 0) return <p className="sr-muted">{resultText(toolResult)}</p>;
  return <SalesChart key={resultSeq} app={app} summary={summary} />;
}

function SalesChart({ app, summary }: { app: App; summary: SalesSummaryOutput }) {
  const currency = useCurrency(app);
  const money = (value: number | null) => (value === null ? "–" : `${formatAmount(value)}${currency ? ` ${currency}` : ""}`);
  const bars = toBars(summary);
  const max = Math.max(...bars.map((b) => b.revenue), 0);
  const noun = GROUP_NOUN[summary.group_by];
  const period =
    summary.from || summary.to
      ? `${summary.from ? formatDate(summary.from) : "the start"} to ${summary.to ? formatDate(summary.to) : "today"}`
      : "All time";
  const title = `Revenue by ${noun}`;
  const t = summary.totals;

  return (
    <section className="chart" aria-label={`${title}, ${period}`}>
      <header className="chart-header">
        <span className="chart-title">{title}</span>
        <span className="sr-muted">{period}</span>
      </header>

      <dl className="totals">
        <div>
          <dt>Revenue</dt>
          <dd>{money(num(t, "revenue"))}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{formatCount(num(t, "orders") ?? 0)}</dd>
        </div>
        <div>
          <dt>Average order</dt>
          <dd>{money(num(t, "average_order_value"))}</dd>
        </div>
        <div>
          <dt>Largest order</dt>
          <dd>{money(num(t, "largest_order"))}</dd>
        </div>
      </dl>

      {/* The picture, for sighted users; the table below says the same. */}
      <ol className="bars" aria-hidden="true">
        {bars.map((bar, i) => (
          <li key={`${bar.label}-${i}`}>
            <span className="bar-label" title={bar.label}>
              {bar.label}
              {bar.detail && <span className="sr-muted"> · {bar.detail}</span>}
            </span>
            <span className="bar-track">
              <span className="bar" style={{ width: `${max > 0 ? Math.max((bar.revenue / max) * 100, 0.5) : 0}%` }} />
            </span>
            <span className="bar-value">
              {money(bar.revenue)}
              {bar.count && <span className="sr-muted"> · {bar.count}</span>}
            </span>
          </li>
        ))}
      </ol>

      <table className="visually-hidden">
        <caption>
          {title}, {period}
        </caption>
        <thead>
          <tr>
            <th scope="col">{noun}</th>
            <th scope="col">Revenue</th>
            <th scope="col">Count</th>
          </tr>
        </thead>
        <tbody>
          {bars.map((bar, i) => (
            <tr key={`${bar.label}-${i}`}>
              <th scope="row">{bar.label}</th>
              <td>{money(bar.revenue)}</td>
              <td>{bar.count ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {summary.truncated && (
        <p className="sr-muted chart-note">
          Showing the {summary.group_by === "month" ? "latest" : "top"} {bars.length} {noun}s only. Ask for a shorter period or more{" "}
          {noun}s to see others.
        </p>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChartApp />
  </StrictMode>,
);
