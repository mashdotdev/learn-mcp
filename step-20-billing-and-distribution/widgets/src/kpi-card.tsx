// KPICard: headline numbers from any tool that returns key figures. Shown
// when the user asks "how did we do?", "what's our target?", or "is my
// import finished?". The chart draws the trend; this card states the
// headline.
//
// Props come from the tool's structuredContent, in one of these shapes:
// - totals: { revenue, orders, average_order_value, largest_order } (get_sales_summary)
// - settings + monthly_revenue_target (get_company_settings)
// - total_rows, imported_rows, failed_rows, waiting_rows (get_import_status)
// The company's currency is fetched once through the host (get_company_settings).
// Tenant isolation: the widget never names a company. The tool result it shows
// already came through /mcp with the user's token, so the server checked the
// company and role like any other call.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatAmount, formatCount } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./kpi-card.css";

// Shape of the totals row returned by get_sales_summary.
interface TotalsShape {
  revenue?: number;
  orders?: number;
  average_order_value?: number;
  largest_order?: number;
}

// Shape of the settings returned by get_company_settings.
interface SettingsShape {
  currency?: string;
  fiscal_year_start_month?: number;
  sales_threshold?: number;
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
        const settings =
          (result.structuredContent as { settings?: SettingsShape | null } | undefined)?.settings;
        if (live && !result.isError && typeof settings?.currency === "string") setCurrency(settings.currency);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [app]);
  return currency;
}

interface Stat {
  label: string;
  value: string | null;
  sublabel: string | null;
}

// A tool result's totals row: revenue, orders, average and largest order.
function readTotals(data: Record<string, unknown> | null | undefined): Stat[] | null {
  const totals = data?.totals as TotalsShape | undefined;
  if (!totals) return null;
  const revenue = typeof totals.revenue === "number" ? totals.revenue : null;
  const orders = typeof totals.orders === "number" ? totals.orders : null;
  const average = typeof totals.average_order_value === "number" ? totals.average_order_value : null;
  const largest = typeof totals.largest_order === "number" ? totals.largest_order : null;
  if (revenue === null && orders === null && average === null && largest === null) return null;
  return [
    { label: "Revenue", value: revenue === null ? null : formatAmount(revenue), sublabel: "Total sales" },
    { label: "Orders", value: orders === null ? null : formatCount(orders), sublabel: "Orders placed" },
    {
      label: "Average order",
      value: average === null ? null : formatAmount(average),
      sublabel: "Revenue per order",
    },
    { label: "Largest order", value: largest === null ? null : formatAmount(largest), sublabel: "Biggest single order" },
  ];
}

// Company settings as headline figures: target, threshold, currency.
function readSettings(data: Record<string, unknown> | null | undefined): Stat[] | null {
  const settings = data?.settings as SettingsShape | undefined;
  const target = data?.monthly_revenue_target;
  if (!settings && typeof target !== "number") return null;
  const stats: Stat[] = [];
  if (typeof target === "number") {
    stats.push({
      label: "Monthly target",
      value: formatAmount(target),
      sublabel: "Revenue goal this month",
    });
  }
  const threshold = settings?.sales_threshold;
  if (typeof threshold === "number" && threshold > 0) {
    stats.push({
      label: "Large-sale threshold",
      value: formatAmount(threshold),
      sublabel: "Orders at or above count as large",
    });
  }
  const fiscal = settings?.fiscal_year_start_month;
  if (typeof fiscal === "number") {
    stats.push({
      label: "Fiscal year starts",
      value: String(fiscal),
      sublabel: "Month 1-12",
    });
  }
  return stats.length > 0 ? stats : null;
}

// Import status as headline figures: rows imported, failed, waiting.
function readImport(data: Record<string, unknown> | null | undefined): Stat[] | null {
  const total = typeof data?.total_rows === "number" ? data.total_rows : null;
  const imported = typeof data?.imported_rows === "number" ? data.imported_rows : null;
  const failed = typeof data?.failed_rows === "number" ? data.failed_rows : null;
  const waiting = typeof data?.waiting_rows === "number" ? data.waiting_rows : null;
  if (total === null && imported === null && failed === null && waiting === null) return null;
  const stats: Stat[] = [];
  if (total !== null) stats.push({ label: "Rows total", value: formatCount(total), sublabel: "In the import file" });
  if (imported !== null) stats.push({ label: "Imported", value: formatCount(imported), sublabel: "Became orders" });
  if (failed !== null) stats.push({ label: "Failed", value: formatCount(failed), sublabel: "Rows that failed" });
  if (waiting !== null) stats.push({ label: "Waiting", value: formatCount(waiting), sublabel: "Still being processed" });
  return stats;
}

// Read a tool result's structuredContent defensively: hosts may send a result
// the widget wasn't built for, so check the shape before trusting it.
function readStats(result: CallToolResult): Stat[] | null {
  const data = result.structuredContent as Partial<Record<string, unknown>> | undefined;
  if (!data) return null;
  return readTotals(data) ?? readSettings(data) ?? readImport(data);
}

function KPICardApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom KPI card");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading figures…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const stats = readStats(toolResult);
  if (!stats || stats.length === 0) return <p className="sr-muted">{resultText(toolResult)}</p>;
  return <KPICard key={resultSeq} app={app} stats={stats} />;
}

interface KPICardProps {
  app: App;
  stats: Stat[];
}

function KPICard({ app, stats }: KPICardProps) {
  const currency = useCurrency(app);
  const money = (value: string | null) => (value === null ? "–" : `${value}${currency ? ` ${currency}` : ""}`);

  return (
    <section className="kpi" aria-label="Key figures">
      <header className="kpi-header">
        <span className="kpi-title">Key figures</span>
        <span className="sr-muted" role="status">
          Amounts in {currency ?? "the company's currency"}
        </span>
      </header>
      <div className="kpi-grid">
        {stats.map((stat, i) => (
          <article key={i} className="kpi-tile">
            <span className="kpi-label">{stat.label}</span>
            <span className="kpi-value">{money(stat.value)}</span>
            {stat.sublabel && <span className="kpi-sublabel">{stat.sublabel}</span>}
          </article>
        ))}
      </div>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KPICardApp />
  </StrictMode>,
);
