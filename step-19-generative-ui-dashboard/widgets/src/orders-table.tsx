// OrdersTable: the screen for list_orders. The host renders it with the
// tool's result; the user can sort the columns and load the next page.
//
// Payload: everything comes from list_orders' structuredContent, at most 50
// short rows a page (a few KB, far below the ~130 KB hosts allow for a tool
// result), so nothing needs trimming. "Load more" fetches one more page at a
// time through the host, and the table stops at MAX_ROWS so it never grows
// without limit: past that, narrowing the filters is the better answer.
//
// Tenant isolation: the widget never names a company. "Load more" calls
// list_orders back through the host, which sends it to /mcp with the user's
// token, so the server checks the company and role as for any other call,
// and the cursor itself only works for the company and user it was made for.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ListOrdersFilters, ListOrdersOutput, OrderRow } from "../../src/tool-shapes.ts";
import { formatAmount, formatCount, formatDate, type SortDirection, sortRows } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./orders-table.css";

const MAX_ROWS = 200;

type Column = { key: keyof OrderRow; label: string; numeric?: boolean; format?: (row: OrderRow) => string };
const COLUMNS: Column[] = [
  { key: "order_no", label: "Order" },
  { key: "order_date", label: "Date", format: (r) => formatDate(r.order_date) },
  { key: "customer", label: "Customer" },
  { key: "city", label: "City" },
  { key: "lines", label: "Lines", numeric: true, format: (r) => formatCount(r.lines) },
  { key: "units", label: "Units", numeric: true, format: (r) => formatCount(r.units) },
  { key: "total", label: "Total", numeric: true, format: (r) => formatAmount(r.total) },
];

// structuredContent arrives over postMessage as plain JSON: check its shape
// before trusting it, rather than crash on a surprise.
function readOrders(result: CallToolResult): ListOrdersOutput | null {
  const data = result.structuredContent as Partial<ListOrdersOutput> | undefined;
  if (!data || !Array.isArray(data.orders)) return null;
  if (data.next_cursor !== null && typeof data.next_cursor !== "string") return null;
  return { orders: data.orders, next_cursor: data.next_cursor };
}

// The filters the model used, so "Load more" asks for the same orders.
function readFilters(input: Record<string, unknown> | null): ListOrdersFilters {
  const filters: ListOrdersFilters = {};
  for (const key of ["from", "to", "customer", "product"] as const) {
    if (typeof input?.[key] === "string") filters[key] = input[key];
  }
  if (typeof input?.limit === "number") filters.limit = input.limit;
  return filters;
}

function describeFilters(f: ListOrdersFilters): string {
  const parts = [
    f.from || f.to ? `${f.from ? formatDate(f.from) : "start"} to ${f.to ? formatDate(f.to) : "today"}` : null,
    f.customer ? `customer contains "${f.customer}"` : null,
    f.product ? `product contains "${f.product}"` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "All orders, newest first";
}

function OrdersTableApp() {
  const { app, error, toolInput, toolResult, resultSeq } = useStockroomApp("Stockroom orders table");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading orders…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const first = readOrders(toolResult);
  if (!first) return <p className="sr-error" role="alert">The orders arrived in a shape this table doesn't understand.</p>;
  // A new tool result (the model called list_orders again) starts a new table.
  return <OrdersTable key={resultSeq} app={app} first={first} filters={readFilters(toolInput)} emptyText={resultText(toolResult)} />;
}

interface OrdersTableProps {
  app: App;
  first: ListOrdersOutput;
  filters: ListOrdersFilters;
  // The tool's own text, e.g. "No orders match these filters…" or the
  // no-sales-data hint.
  emptyText: string;
}

function OrdersTable({ app, first, filters, emptyText }: OrdersTableProps) {
  const [rows, setRows] = useState<OrderRow[]>(first.orders);
  const [cursor, setCursor] = useState<string | null>(first.next_cursor);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: keyof OrderRow; direction: SortDirection } | null>(null);

  const shown = useMemo(() => (sort ? sortRows(rows, sort.key, sort.direction) : rows), [rows, sort]);

  async function loadMore() {
    if (!cursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor } });
      const page = result.isError ? null : readOrders(result);
      if (!page) {
        setLoadError(result.isError ? resultText(result) : "The next page arrived in an unexpected shape.");
        return;
      }
      const all = [...rows, ...page.orders];
      setRows(all);
      setCursor(page.next_cursor);
      // Tell the model quietly what the user now sees, so a follow-up such
      // as "which of these is largest?" isn't answered from the first page
      // only. Not every host supports this; the table works either way.
      app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `In the orders table the user loaded more orders: it now shows ${all.length} order(s)${page.next_cursor ? ", and more match the same filters" : ", every order matching the filters"}.`,
            },
          ],
        })
        .catch(() => {});
    } catch {
      setLoadError("Couldn't load more orders. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  }

  function toggleSort(key: keyof OrderRow) {
    setSort((current) =>
      current?.key === key ? { key, direction: current.direction === "asc" ? "desc" : "asc" } : { key, direction: "asc" },
    );
  }

  if (rows.length === 0) return <p className="sr-muted">{emptyText}</p>;

  const canLoadMore = cursor !== null && rows.length < MAX_ROWS;
  return (
    <section className="orders" aria-label="Orders">
      <header className="orders-header">
        <span>{describeFilters(filters)}</span>
        <span className="sr-muted" role="status">
          {formatCount(rows.length)} order{rows.length === 1 ? "" : "s"}
          {cursor ? " shown, more match" : ""}
        </span>
      </header>
      <div className="orders-scroll">
        <table>
          {/* For screen readers; the header above shows the same to everyone. */}
          <caption className="visually-hidden">Orders: {describeFilters(filters)}</caption>
          <thead>
            <tr>
              {COLUMNS.map((col) => {
                const active = sort?.key === col.key;
                return (
                  <th
                    key={col.key}
                    scope="col"
                    className={col.numeric ? "num" : undefined}
                    aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}
                  >
                    <button type="button" className="sort" onClick={() => toggleSort(col.key)}>
                      {col.label}
                      <span aria-hidden="true">{active ? (sort.direction === "asc" ? " ▲" : " ▼") : ""}</span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => (
              <tr key={row.order_no}>
                {COLUMNS.map((col) => (
                  <td key={col.key} className={col.numeric ? "num" : undefined}>
                    {col.format ? col.format(row) : String(row[col.key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="orders-footer">
        {canLoadMore && (
          <button type="button" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
        {cursor !== null && rows.length >= MAX_ROWS && (
          <span className="sr-muted">Showing the first {MAX_ROWS}. Ask for a narrower date range or customer to see the rest.</span>
        )}
        {loadError && (
          <span className="sr-error" role="alert">
            {loadError}
          </span>
        )}
      </div>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTableApp />
  </StrictMode>,
);
