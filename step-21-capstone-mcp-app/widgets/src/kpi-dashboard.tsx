// KpiDashboard: the screen for get_inventory_dashboard, the "how are we
// doing?" overview.
//
//   - A row of stat tiles: stock value at cost, low stock, out of stock, open
//     orders, overdue, awaiting approval. A tile whose number needs action
//     carries a status badge (icon + word), so colour never says it alone.
//   - Open purchase orders by status: one series, so a horizontal bar chart
//     in the one series colour, the count at each bar's tip, no legend, a
//     tooltip on hover or keyboard focus, and a "Show as table" view.
//   - The lowest products and the most overdue orders, five of each.
//   - Buttons that ask the chat for the next screen (sendMessage), so the
//     model chooses it with its usual judgement and checks.
//
// The widget only shows the result: it reads nothing on its own, so the
// figures are exactly what the tool returned to the model.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { DashboardOutput } from "../../src/tool-shapes.ts";
import { askChat, type Status, StatusBadge } from "./shared/badges";
import { formatAmount, formatCount, formatDate, statusLabel } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./kpi-dashboard.css";

function readDashboard(result: CallToolResult): DashboardOutput | null {
  const data = result.structuredContent as Partial<DashboardOutput> | undefined;
  if (!data?.stock || !data.orders || !Array.isArray(data.orders.by_status) || !Array.isArray(data.low_items) || !Array.isArray(data.overdue_orders)) return null;
  return data as DashboardOutput;
}

function KpiDashboardApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom inventory dashboard");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading the dashboard…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const data = readDashboard(toolResult);
  if (!data) return <p className="sr-muted">{resultText(toolResult)}</p>;
  return <KpiDashboard key={resultSeq} app={app} data={data} />;
}

interface Tile {
  label: string;
  value: string;
  detail?: string;
  badge?: { status: Status; label: string };
}

function Tiles({ tiles }: { tiles: Tile[] }) {
  return (
    <ul className="kpi-tiles">
      {tiles.map((t) => (
        <li key={t.label} className="kpi-tile">
          <span className="kpi-label">{t.label}</span>
          <span className="kpi-value">{t.value}</span>
          <span className="kpi-detail">
            {t.badge && <StatusBadge status={t.badge.status} label={t.badge.label} />}
            {t.detail && <span className="sr-muted">{t.detail}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

// Open orders by status. Rows stay in the order an order moves through,
// zeros included, so the chart looks the same shape from day to day.
function OrdersChart({ rows, currency }: { rows: DashboardOutput["orders"]["by_status"]; currency: string | null }) {
  const [asTable, setAsTable] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const max = Math.max(1, ...rows.map((r) => r.orders));
  const value = (v: number) => `${formatAmount(v)}${currency ? ` ${currency}` : ""}`;

  return (
    <section className="kpi-chart" aria-labelledby="kpi-chart-title">
      <header className="kpi-section-head">
        <h3 id="kpi-chart-title">Open purchase orders by status</h3>
        <button type="button" className="kpi-link" onClick={() => setAsTable(!asTable)} aria-pressed={asTable}>
          {asTable ? "Show as chart" : "Show as table"}
        </button>
      </header>
      {asTable ? (
        <table className="kpi-table">
          <thead>
            <tr>
              <th scope="col">Status</th>
              <th scope="col" className="num">
                Orders
              </th>
              <th scope="col" className="num">
                Value
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.status}>
                <td>{statusLabel(r.status)}</td>
                <td className="num">{formatCount(r.orders)}</td>
                <td className="num">{value(r.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <ul className="bars" aria-label="Open purchase orders by status: number of orders">
          {rows.map((r) => {
            const width = (r.orders / max) * 100;
            const label = `${statusLabel(r.status)}: ${formatCount(r.orders)} order${r.orders === 1 ? "" : "s"}, ${value(r.value)}`;
            return (
              // The whole row is the hover and focus target, bigger than the
              // bar itself, so a thin or empty bar is still easy to point at.
              <li
                key={r.status}
                className="bar-row"
                tabIndex={0}
                aria-label={label}
                onMouseEnter={() => setActive(r.status)}
                onMouseLeave={() => setActive(null)}
                onFocus={() => setActive(r.status)}
                onBlur={() => setActive(null)}
              >
                <span className="bar-label" aria-hidden="true">
                  {statusLabel(r.status)}
                </span>
                <span className="bar-track" aria-hidden="true">
                  {r.orders > 0 && <span className="bar" style={{ width: `${width}%` }} />}
                  <span className="bar-value">{formatCount(r.orders)}</span>
                </span>
                {active === r.status && (
                  <span className="bar-tip" role="tooltip">
                    <strong>{statusLabel(r.status)}</strong>
                    <span>
                      {formatCount(r.orders)} order{r.orders === 1 ? "" : "s"}
                    </span>
                    <span>{value(r.value)}</span>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function KpiDashboard({ app, data }: { app: App; data: DashboardOutput }) {
  const [message, setMessage] = useState<string | null>(null);
  const ask = async (text: string) => setMessage(await askChat(app, text));
  const { stock, orders, currency } = data;
  const money = (v: number) => `${formatAmount(v)}${currency ? ` ${currency}` : ""}`;

  const tiles: Tile[] = [
    {
      label: "Stock value at cost",
      value: money(stock.value_at_cost),
      detail: `${formatCount(stock.active_products)} active products${stock.unpriced_products > 0 ? `, ${formatCount(stock.unpriced_products)} unpriced` : ""}`,
    },
    { label: "Low stock", value: formatCount(stock.low), badge: stock.low > 0 ? { status: "warning", label: "Reorder" } : { status: "good", label: "All above" } },
    { label: "Out of stock", value: formatCount(stock.out_of_stock), badge: stock.out_of_stock > 0 ? { status: "critical", label: "Empty shelves" } : undefined },
    { label: "Open orders", value: formatCount(orders.open), detail: money(orders.open_value) },
    { label: "Overdue", value: formatCount(orders.overdue), badge: orders.overdue > 0 ? { status: "critical", label: "Chase" } : { status: "good", label: "On time" } },
    {
      label: "Awaiting approval",
      value: formatCount(orders.awaiting_approval),
      detail: orders.awaiting_approval > 0 ? money(orders.awaiting_approval_value) : undefined,
      badge: orders.awaiting_approval > 0 ? { status: "warning", label: "Needs a manager" } : undefined,
    },
  ];

  return (
    <section className="kpi" aria-label="Inventory dashboard">
      <header className="kpi-head">
        <h2>Inventory</h2>
        <span className="sr-muted">As of {formatDate(data.as_of.slice(0, 10))}</span>
      </header>
      {currency === null && <p className="sr-muted">Company settings aren't set yet, so amounts have no currency. A manager can set them in the chat.</p>}

      <Tiles tiles={tiles} />

      <OrdersChart rows={orders.by_status} currency={currency} />

      <div className="kpi-lists">
        <section aria-labelledby="kpi-low-title">
          <header className="kpi-section-head">
            <h3 id="kpi-low-title">Lowest stock</h3>
          </header>
          {data.low_items.length === 0 ? (
            <p className="sr-muted">Nothing is at or below its reorder point.</p>
          ) : (
            <ul className="kpi-list">
              {data.low_items.map((i) => (
                <li key={i.sku}>
                  <span>
                    <span className="mono">{i.sku}</span> {i.name}
                  </span>
                  <span className="kpi-list-figure">
                    {formatCount(i.on_hand)} / {formatCount(i.reorder_point)} {i.unit}
                    {i.on_order > 0 && <span className="sr-muted"> · {formatCount(i.on_order)} on order</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="kpi-actions">
            {stock.low > 0 && (
              <button type="button" className="sr-primary" onClick={() => ask("Open the reorder form for our low stock.")}>
                Open the reorder form
              </button>
            )}
            {stock.low > 0 && (
              <button type="button" onClick={() => ask("Show all our low stock.")}>
                Show all low stock
              </button>
            )}
          </div>
        </section>

        <section aria-labelledby="kpi-overdue-title">
          <header className="kpi-section-head">
            <h3 id="kpi-overdue-title">Overdue orders</h3>
          </header>
          {data.overdue_orders.length === 0 ? (
            <p className="sr-muted">No order is overdue.</p>
          ) : (
            <ul className="kpi-list">
              {data.overdue_orders.map((o) => (
                <li key={o.po_number}>
                  <button type="button" className="kpi-link" onClick={() => ask(`Show purchase order ${o.po_number}.`)}>
                    {o.po_number}
                  </button>
                  <span className="kpi-list-name">{o.supplier}</span>
                  <span className="kpi-list-figure">
                    {o.days_overdue} day{o.days_overdue === 1 ? "" : "s"} late
                    {o.flagged && <> <StatusBadge status="serious" label="Flagged" title="14 or more days late: a manager decides what to do." /></>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="kpi-actions">
            {orders.overdue > 0 && (
              <button type="button" onClick={() => ask("List our overdue purchase orders.")}>
                Show overdue orders
              </button>
            )}
            {orders.awaiting_approval > 0 && (
              <button type="button" onClick={() => ask("List the purchase orders awaiting approval.")}>
                Show orders awaiting approval
              </button>
            )}
          </div>
        </section>
      </div>
      {message && (
        <p className="sr-error" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiDashboardApp />
  </StrictMode>,
);
