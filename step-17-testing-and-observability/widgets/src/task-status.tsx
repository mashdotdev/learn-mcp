// TaskStatus: the screen for a sales report (step 14), opened by
// get_report_status. While the Workflow builds the report it shows the step
// it is on and how many pages of orders it has read; once the report is
// built it shows the whole report: totals, revenue by month, and the top
// products and customers.
//
// How it stays live: the widget polls the app-only tool get_report_details
// through the host (app.callServerTool), every few seconds while the report
// is queued, running or waiting for the user to confirm its size, and stops
// as soon as it reaches any other status. Each poll goes widget -> host ->
// /mcp with the user's token, so the server applies the same company and
// "whose report is this" rules as for the model. The widget never names a
// company and holds nothing between visits: open it again and it asks again.
//
// It doesn't answer the size confirmation itself: that form belongs to the
// host's Tasks support (tasks/update), so the widget only says what it is
// waiting for.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { REPORT_IN_PROGRESS, type ReportDetailsOutput, type ReportStatusName } from "../../src/tool-shapes.ts";
import { formatAmount, formatCount, formatDate, formatMonth } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./task-status.css";

// How often to ask again: quickly while pages are being read, slowly while it
// waits for a person (that can take up to a day).
const POLL_WORKING_MS = 3_000;
const POLL_WAITING_MS = 10_000;
// Stop polling after this long and offer a button instead, so a widget left
// open in an old chat doesn't keep calling the server.
const POLL_FOR_MS = 20 * 60_000;

const STATUS_LABEL: Record<ReportStatusName, string> = {
  queued: "Queued",
  running: "Building",
  awaiting_confirmation: "Waiting for you",
  awaiting_approval: "Built, awaiting approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

// What get_report_status sends: enough to draw the first frame before the
// first poll, and the run ID to poll with.
interface FirstLook {
  run_id: string;
  status: ReportStatusName;
  current_step: string | null;
  error: string | null;
  period: { from: string; to: string };
}

function readFirstLook(result: CallToolResult): FirstLook | null {
  const data = result.structuredContent as Partial<FirstLook> | undefined;
  if (!data || typeof data.run_id !== "string" || !data.status || !(data.status in STATUS_LABEL) || !data.period) return null;
  return {
    run_id: data.run_id,
    status: data.status,
    current_step: data.current_step ?? null,
    error: data.error ?? null,
    period: data.period,
  };
}

function readDetails(result: CallToolResult): ReportDetailsOutput | null {
  const data = result.structuredContent as Partial<ReportDetailsOutput> | undefined;
  if (!data || typeof data.run_id !== "string" || !data.status || !(data.status in STATUS_LABEL) || !data.period) return null;
  return data as ReportDetailsOutput;
}

const inProgress = (status: ReportStatusName) => REPORT_IN_PROGRESS.includes(status);

function TaskStatusApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom report status");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading the report…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  // Step 17: no report yet is a plain answer ("none"), not an error, so show its text.
  if ((toolResult.structuredContent as { status?: unknown } | undefined)?.status === "none") {
    return <p className="sr-muted" role="status">{resultText(toolResult)}</p>;
  }
  const first = readFirstLook(toolResult);
  if (!first) return <p className="sr-error" role="alert">The report arrived in a shape this card doesn't understand.</p>;
  return <TaskStatus key={resultSeq} app={app} first={first} />;
}

// Polls get_report_details until the report stops changing. Returns the
// latest details (null until the first answer), a problem to show, whether
// it gave up waiting, and a way to start again.
function useReportDetails(app: App, runId: string) {
  const [details, setDetails] = useState<ReportDetailsOutput | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [stopped, setStopped] = useState(false);
  const [round, setRound] = useState(0);
  const failures = useRef(0);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const until = Date.now() + POLL_FOR_MS;
    setStopped(false);

    const poll = async () => {
      let next = POLL_WORKING_MS;
      try {
        const result = await app.callServerTool({ name: "get_report_details", arguments: { run_id: runId } });
        if (!live) return;
        const found = result.isError ? null : readDetails(result);
        if (!found) {
          // The report is gone from view (e.g. the user left the company):
          // say so and stop.
          setProblem(resultText(result) || "This report can't be read any more.");
          return;
        }
        failures.current = 0;
        setProblem(null);
        setDetails(found);
        if (!inProgress(found.status)) return;
        if (found.status === "awaiting_confirmation") next = POLL_WAITING_MS;
      } catch {
        if (!live) return;
        // A network blip: try a few more times, more slowly, before giving up.
        failures.current += 1;
        if (failures.current >= 5) {
          setProblem("Lost touch with the server, so this card stopped updating.");
          setStopped(true);
          return;
        }
        next = POLL_WORKING_MS * 2 ** failures.current;
      }
      if (Date.now() + next > until) {
        setStopped(true);
        return;
      }
      timer = setTimeout(poll, next);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [app, runId, round]);

  const again = () => {
    failures.current = 0;
    setProblem(null);
    setRound((n) => n + 1);
  };
  return { details, problem, stopped, again };
}

function TaskStatus({ app, first }: { app: App; first: FirstLook }) {
  const { details, problem, stopped, again } = useReportDetails(app, first.run_id);
  const status = details?.status ?? first.status;
  const step = details ? details.current_step : first.current_step;
  const reason = details ? details.error : first.error;
  const period = `${formatDate(first.period.from)} to ${formatDate(first.period.to)}`;
  const months = details?.period.months;

  return (
    <section className="task" aria-label={`Sales report, ${period}`}>
      <header className="task-header">
        <span className="task-title">
          Sales report{months ? `, ${months} month${months === 1 ? "" : "s"}` : ""}
        </span>
        <span className={`badge badge-${status}`}>{STATUS_LABEL[status]}</span>
      </header>
      <p className="sr-muted task-period">{period}</p>

      {inProgress(status) && <Progress status={status} step={step} details={details} />}
      {reason && (
        <p className={status === "failed" ? "sr-error" : "task-note"} role={status === "failed" ? "alert" : undefined}>
          {reason}
        </p>
      )}
      {problem && <p className="sr-error" role="alert">{problem}</p>}
      {stopped && inProgress(status) && (
        <p className="task-note">
          This card stopped checking.{" "}
          <button type="button" className="link-button" onClick={again}>
            Check again
          </button>
        </p>
      )}

      {details?.report && <Report app={app} details={details} />}
    </section>
  );
}

function Progress({
  status,
  step,
  details,
}: {
  status: ReportStatusName;
  step: string | null;
  details: ReportDetailsOutput | null;
}) {
  const p = details?.progress;
  const share = p && p.total_pages > 0 ? Math.min(p.pages_read / p.total_pages, 1) : null;
  return (
    <div className="progress">
      {status === "awaiting_confirmation" ? (
        <p role="status">
          {details?.orders_found != null && `${formatCount(details.orders_found)} orders found. `}
          This report covers more than a year, so it waits for you to confirm its size in the chat before it reads them.
        </p>
      ) : (
        <>
          {/* A real progressbar once the pages are counted; until then an
              indeterminate one, so the card still shows it is alive. */}
          <div
            className={`progress-track${share === null ? " progress-unknown" : ""}`}
            role="progressbar"
            aria-label="Pages of orders read"
            aria-valuemin={0}
            aria-valuemax={p?.total_pages}
            aria-valuenow={share === null ? undefined : p?.pages_read}
          >
            <span className="progress-bar" style={share === null ? undefined : { width: `${Math.max(share * 100, 2)}%` }} />
          </div>
          <p className="sr-muted" role="status" aria-live="polite">
            {step ?? "Starting…"}
          </p>
        </>
      )}
    </div>
  );
}

// The company's currency, as in the sales chart. Optional.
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

const APPROVAL_NOTE: Partial<Record<ReportStatusName, string>> = {
  awaiting_approval: "Only you and company admins can see it until an admin approves it.",
  published: "Published: everyone in the company can see it.",
  expired: "Nobody approved it in time, so it was never published.",
  refused: "It was built but not published.",
};

function Report({ app, details }: { app: App; details: ReportDetailsOutput }) {
  const currency = useCurrency(app);
  const money = (value: number) => `${formatAmount(value)}${currency ? ` ${currency}` : ""}`;
  const report = details.report!;
  const max = Math.max(...report.months.map((m) => m.revenue), 0);
  const best = report.months.reduce<(typeof report.months)[number] | null>((b, m) => (!b || m.revenue > b.revenue ? m : b), null);
  const note = APPROVAL_NOTE[details.status];

  return (
    <div className="report">
      {note && <p className="task-note">{note}</p>}
      <dl className="totals">
        <div>
          <dt>Revenue</dt>
          <dd>{money(report.revenue)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{formatCount(report.orders)}</dd>
        </div>
        <div>
          <dt>Average order</dt>
          <dd>{report.orders > 0 ? money(report.revenue / report.orders) : "–"}</dd>
        </div>
        <div>
          <dt>Best month</dt>
          <dd>{best && best.revenue > 0 ? formatMonth(best.month) : "–"}</dd>
        </div>
      </dl>

      <h3>Revenue by month</h3>
      <ol className="bars" aria-hidden="true">
        {report.months.map((m) => (
          <li key={m.month}>
            <span className="bar-label">{formatMonth(m.month)}</span>
            <span className="bar-track">
              <span className="bar" style={{ width: `${max > 0 ? Math.max((m.revenue / max) * 100, m.revenue > 0 ? 0.5 : 0) : 0}%` }} />
            </span>
            <span className="bar-value">{money(m.revenue)}</span>
          </li>
        ))}
      </ol>
      <table className="visually-hidden">
        <caption>Revenue by month</caption>
        <thead>
          <tr>
            <th scope="col">Month</th>
            <th scope="col">Orders</th>
            <th scope="col">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {report.months.map((m) => (
            <tr key={m.month}>
              <th scope="row">{formatMonth(m.month)}</th>
              <td>{formatCount(m.orders)}</td>
              <td>{money(m.revenue)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="tops">
        <TopTable
          caption={`Top products (of ${formatCount(report.product_count)})`}
          head={["Product", "Units", "Revenue"]}
          rows={report.products.map((p) => [p.product, formatCount(p.units_sold), money(p.revenue)])}
        />
        <TopTable
          caption={`Top customers (of ${formatCount(report.customer_count)})`}
          head={["Customer", "Orders", "Revenue"]}
          rows={report.customers.map((c) => [c.customer, formatCount(c.orders), money(c.revenue)])}
        />
      </div>
    </div>
  );
}

function TopTable({ caption, head, rows }: { caption: string; head: string[]; rows: string[][] }) {
  if (rows.length === 0) return null;
  return (
    <table className="top-table">
      <caption>{caption}</caption>
      <thead>
        <tr>
          {head.map((h, i) => (
            <th key={h} scope="col" className={i > 0 ? "num" : undefined}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, r) => (
          <tr key={r}>
            {row.map((cell, i) =>
              i === 0 ? (
                <th key={i} scope="row">
                  {cell}
                </th>
              ) : (
                <td key={i} className="num">
                  {cell}
                </td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatusApp />
  </StrictMode>,
);
