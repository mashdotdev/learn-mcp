// Report: the screen for a finished sales report (get_report_details). While
// the Workflow is still building it, it shows the status and progress; once
// built it shows the whole report: totals, revenue by month, top products and
// top customers.
//
// Props come from get_report_details' structuredContent: period, status,
// current_step, progress and the full report once built. The company's
// currency is fetched once through the host (get_company_settings).
//
// Tenant isolation: the widget never names a company. The report data came
// through /mcp with the user's token, so the server checked the company and
// role like any other call. A report belongs to its company; the widget only
// ever shows what that company's own report holds.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ReportDetailsOutput } from "../../src/tool-shapes.ts";
import { formatAmount, formatCount, formatMonth } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./report.css";

// The company's currency, fetched once through the host.
function useCurrency(app: App): string | null {
  const [currency, setCurrency] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    app
      .callServerTool({ name: "get_company_settings", arguments: {} })
      .then((result) => {
        const settings =
          (result.structuredContent as { settings?: { currency?: unknown } | null } | undefined)?.settings;
        if (live && !result.isError && typeof settings?.currency === "string") setCurrency(settings.currency);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [app]);
  return currency;
}

function readReport(result: CallToolResult): ReportDetailsOutput | null {
  const data = result.structuredContent as Partial<ReportDetailsOutput> | undefined;
  if (!data || typeof data.run_id !== "string" || !data.status) return null;
  return data as ReportDetailsOutput;
}

const IN_PROGRESS_STATUSES = ["queued", "running", "awaiting_confirmation"] as const;

function ReportApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom sales report");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading report…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const report = readReport(toolResult);
  if (!report) return <p className="sr-error" role="alert">The report arrived in a shape this widget doesn't understand.</p>;
  return <Report key={resultSeq} app={app} report={report} />;
}

interface ReportProps {
  app: App;
  report: ReportDetailsOutput;
}

function Report({ app, report }: ReportProps) {
  const currency = useCurrency(app);
  const money = (value: number | null) =>
    value === null ? "–" : `${formatAmount(value)}${currency ? ` ${currency}` : ""}`;
  const inProgress = IN_PROGRESS_STATUSES.includes(report.status as any);

  return (
    <section className="report" aria-label="Sales report">
      <header className="report-header">
        <span className="report-title">
          Sales report {report.period ? `(${formatMonth(report.period.from)} – ${formatMonth(report.period.to)})` : ""}
        </span>
        <span className={`report-status ${inProgress ? "working" : "done"}`}>
          {report.current_step ?? report.status.charAt(0).toUpperCase() + report.status.slice(1)}
        </span>
      </header>

      {inProgress && report.progress && (
        <div className="report-progress">
          <span>{report.progress.pages_read} of {report.progress.total_pages} pages read</span>
          {report.orders_found !== null && (
            <span className="sr-muted">· {report.orders_found} orders found so far</span>
          )}
        </div>
      )}

      {report.error && <p className="sr-error" role="alert">{report.error}</p>}

      {!inProgress && report.report && (
        <>
          <div className="report-totals">
            <div>
              <span className="report-totals-label">Orders</span>
              <span className="report-totals-value">{formatCount(report.report.orders)}</span>
            </div>
            <div>
              <span className="report-totals-label">Revenue</span>
              <span className="report-totals-value">{money(report.report.revenue)}</span>
            </div>
          </div>

          <div className="report-section">
            <h3>Revenue by month</h3>
            <table className="report-table">
              <thead>
                <tr>
                  <th>Month</th>
                  <th className="num">Orders</th>
                  <th className="num">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {report.report.months.map((m) => (
                  <tr key={m.month}>
                    <td>{formatMonth(m.month)}</td>
                    <td className="num">{formatCount(m.orders)}</td>
                    <td className="num">{money(m.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="report-section">
            <h3>Top products</h3>
            <table className="report-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num">Units</th>
                  <th className="num">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {report.report.products.map((p) => (
                  <tr key={p.product}>
                    <td>{p.product}</td>
                    <td className="num">{formatCount(p.units_sold)}</td>
                    <td className="num">{money(p.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="report-section">
            <h3>Top customers</h3>
            <table className="report-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th className="num">Orders</th>
                  <th className="num">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {report.report.customers.map((c) => (
                  <tr key={c.customer}>
                    <td>{c.customer}</td>
                    <td className="num">{formatCount(c.orders)}</td>
                    <td className="num">{money(c.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {!inProgress && !report.report && (
        <p className="sr-muted">The report is ready but has no data yet.</p>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReportApp />
  </StrictMode>,
);
