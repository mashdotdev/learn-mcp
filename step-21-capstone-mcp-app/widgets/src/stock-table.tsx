// StockTable: the screen for list_stock. The host renders it with the tool's
// result; the user can sort the columns, switch to low stock only, load the
// next page and ask for the reorder form.
//
// Payload: list_stock's structuredContent, at most 50 short rows a page (a
// few KB). "Load more" fetches one page at a time through the host, and the
// table stops at MAX_ROWS so it never grows without limit.
//
// Tenant isolation: the widget never names a company. Every call goes back
// through the host to /mcp with the user's token, so the server checks the
// company and role as for any other call, and a cursor only works for the
// company and user it was made for.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ListStockFilters, ListStockOutput, StockItem } from "../../src/tool-shapes.ts";
import { askChat, StatusBadge } from "./shared/badges";
import { formatCount, type SortDirection, sortRows } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./stock-table.css";

const MAX_ROWS = 200;

type Column = { key: keyof StockItem; label: string; numeric?: boolean };
const COLUMNS: Column[] = [
  { key: "sku", label: "SKU" },
  { key: "name", label: "Product" },
  { key: "category", label: "Category" },
  { key: "on_hand", label: "On hand", numeric: true },
  { key: "reorder_point", label: "Reorder at", numeric: true },
  { key: "preferred_supplier", label: "Supplier" },
];

// structuredContent arrives over postMessage as plain JSON: check its shape
// before trusting it, rather than crash on a surprise.
function readStock(result: CallToolResult): ListStockOutput | null {
  const data = result.structuredContent as Partial<ListStockOutput> | undefined;
  if (!data || !Array.isArray(data.items) || typeof data.low_count !== "number") return null;
  if (data.next_cursor !== null && typeof data.next_cursor !== "string") return null;
  return { items: data.items, low_count: data.low_count, next_cursor: data.next_cursor };
}

// The filters the model used, so "Load more" asks for the same products.
function readFilters(input: Record<string, unknown> | null): ListStockFilters {
  const filters: ListStockFilters = {};
  if (typeof input?.search === "string") filters.search = input.search;
  if (typeof input?.category === "string") filters.category = input.category;
  if (input?.low_only === true) filters.low_only = true;
  if (typeof input?.limit === "number") filters.limit = input.limit;
  return filters;
}

function describeFilters(f: ListStockFilters): string {
  const parts = [f.low_only ? "Low stock" : "All active products", f.search ? `matching "${f.search}"` : null, f.category ? `in ${f.category}` : null];
  return parts.filter(Boolean).join(" ");
}

function StockTableApp() {
  const { app, error, toolInput, toolResult, resultSeq } = useStockroomApp("Stockroom stock table");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading stock…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const first = readStock(toolResult);
  if (!first) return <p className="sr-error" role="alert">The stock arrived in a shape this table doesn't understand.</p>;
  // A new tool result (the model called list_stock again) starts a new table.
  return <StockTable key={resultSeq} app={app} first={first} filters={readFilters(toolInput)} />;
}

function StockTable({ app, first, filters: initialFilters }: { app: App; first: ListStockOutput; filters: ListStockFilters }) {
  const [filters, setFilters] = useState(initialFilters);
  const [rows, setRows] = useState<StockItem[]>(first.items);
  const [lowCount, setLowCount] = useState(first.low_count);
  const [cursor, setCursor] = useState<string | null>(first.next_cursor);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: keyof StockItem; direction: SortDirection } | null>(null);

  const shown = useMemo(() => (sort ? sortRows(rows, sort.key, sort.direction) : rows), [rows, sort]);

  // One page from list_stock: the next page (append) or a fresh first page
  // with new filters (replace).
  async function fetchPage(next: ListStockFilters, after: string | null) {
    setLoading(true);
    setMessage(null);
    try {
      const result = await app.callServerTool({ name: "list_stock", arguments: { ...next, ...(after ? { cursor: after } : {}) } });
      const page = result.isError ? null : readStock(result);
      if (!page) {
        setMessage(result.isError ? resultText(result) : "The stock arrived in an unexpected shape.");
        return;
      }
      const all = after ? [...rows, ...page.items] : page.items;
      setFilters(next);
      setRows(all);
      setLowCount(page.low_count);
      setCursor(page.next_cursor);
      // Tell the model quietly what the user now sees, so a follow-up such
      // as "order the first three" is answered from this table. Not every
      // host supports this; the table works either way.
      app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `The stock table now shows ${all.length} product(s): ${describeFilters(next)}${page.next_cursor ? ", with more to load" : ""}. ${page.low_count} product(s) are at or below their reorder point. Shown SKUs: ${all
                .slice(0, 50)
                .map((r) => r.sku)
                .join(", ")}${all.length > 50 ? ", …" : ""}.`,
            },
          ],
        })
        .catch(() => {});
    } catch {
      setMessage("Couldn't load the stock. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  }

  function toggleSort(key: keyof StockItem) {
    setSort((current) => (current?.key === key ? { key, direction: current.direction === "asc" ? "desc" : "asc" } : { key, direction: "asc" }));
  }

  async function reorderLow() {
    setMessage(await askChat(app, "Open the reorder form for our low stock."));
  }

  const canLoadMore = cursor !== null && rows.length < MAX_ROWS;
  return (
    <section className="stock" aria-label="Stock">
      <header className="stock-header">
        <span className="stock-title">{describeFilters(filters)}</span>
        <span className="sr-muted" role="status">
          {formatCount(rows.length)} product{rows.length === 1 ? "" : "s"}
          {cursor ? " shown, more match" : ""} · {formatCount(lowCount)} low in all
        </span>
      </header>
      <div className="stock-tools">
        <label className="stock-toggle">
          <input
            type="checkbox"
            checked={filters.low_only === true}
            disabled={loading}
            onChange={(e) => fetchPage({ ...filters, low_only: e.target.checked || undefined }, null)}
          />
          Low stock only
        </label>
        {lowCount > 0 && (
          <button type="button" onClick={reorderLow}>
            Reorder low items
          </button>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="sr-muted">{filters.low_only ? "Nothing is at or below its reorder point." : "No products match."}</p>
      ) : (
        <div className="stock-scroll">
          <table>
            <caption className="visually-hidden">Stock: {describeFilters(filters)}</caption>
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
                <tr key={row.sku}>
                  <td className="mono">{row.sku}</td>
                  <td className="name">{row.name}</td>
                  <td>{row.category ?? <span className="sr-muted">–</span>}</td>
                  <td className="num">
                    {row.low && (
                      <StatusBadge
                        status={row.on_hand <= 0 ? "critical" : "warning"}
                        label={row.on_hand <= 0 ? "Out" : "Low"}
                        title={`At or below its reorder point of ${row.reorder_point}`}
                      />
                    )}{" "}
                    {formatCount(row.on_hand)} <span className="sr-muted">{row.unit}</span>
                  </td>
                  <td className="num">{formatCount(row.reorder_point)}</td>
                  <td>{row.preferred_supplier ?? <span className="sr-muted">–</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="stock-footer">
        {canLoadMore && (
          <button type="button" onClick={() => fetchPage(filters, cursor)} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
        {cursor !== null && rows.length >= MAX_ROWS && (
          <span className="sr-muted">Showing the first {MAX_ROWS}. Ask for a category or a search to see the rest.</span>
        )}
        {message && (
          <span className="sr-error" role="alert">
            {message}
          </span>
        )}
      </div>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTableApp />
  </StrictMode>,
);
