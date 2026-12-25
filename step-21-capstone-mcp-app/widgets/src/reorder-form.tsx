// ReorderForm: the screen for open_reorder_form. It starts with what needs
// reordering and a supplier; the user picks the supplier, ticks the lines,
// sets the quantities and presses "Create purchase order", which calls
// create_purchase_order. Nothing is ordered before that press.
//
// Prices shown here come from open_reorder_form's result and are only a
// preview: the server prices the order again from the supplier's price list
// when it creates it, and decides on its own whether it needs a manager's
// approval. The form can't set a price or skip the approval.
//
// A submit carries a request_id made once per order. Pressing again after a
// network error sends the same id, so the server returns the first order
// instead of making a second one.
//
// Hosts sandbox widgets without allow-forms, so this is a role="form"
// region with button handlers, not a <form>.
//
// Tenant isolation: the widget never names a company. create_purchase_order
// goes back through the host to /mcp with the user's token.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CreatePurchaseOrderArgs, CreatePurchaseOrderOutput, ReorderFormOutput, ReorderItem } from "../../src/tool-shapes.ts";
import { askOnce } from "./shared/ask-once";
import { askChat, newRequestId, StatusBadge } from "./shared/badges";
import { formatAmount, formatCount, roundMoney, statusLabel } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./reorder-form.css";

function readForm(result: CallToolResult): ReorderFormOutput | null {
  const data = result.structuredContent as Partial<ReorderFormOutput> | undefined;
  if (!data || !Array.isArray(data.items) || !Array.isArray(data.suppliers) || typeof data.approval_threshold !== "number") return null;
  return data as ReorderFormOutput;
}

function readOrder(result: CallToolResult): CreatePurchaseOrderOutput | null {
  const data = result.structuredContent as Partial<CreatePurchaseOrderOutput> | undefined;
  if (!data?.order || !Array.isArray(data.lines)) return null;
  return data as CreatePurchaseOrderOutput;
}

function ReorderFormApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom reorder form");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading the reorder form…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const form = readForm(toolResult);
  if (!form) return <p className="sr-muted">{resultText(toolResult)}</p>;
  return <ReorderForm key={resultSeq} app={app} form={form} />;
}

interface Line {
  include: boolean;
  quantity: string;
}

const priceFrom = (item: ReorderItem, supplier: string | null) => (supplier ? item.prices.find((p) => p.supplier === supplier) : undefined);

// What the form starts with for one supplier: every line it prices and
// that isn't already covered by what's on order is ticked, at the
// suggested quantity (never below the supplier's minimum).
function startLines(items: ReorderItem[], supplier: string | null): Record<string, Line> {
  const lines: Record<string, Line> = {};
  for (const item of items) {
    const price = priceFrom(item, supplier);
    lines[item.sku] = { include: price !== undefined && !item.covered, quantity: String(Math.max(item.reorder_qty, price?.min_order_qty ?? 1)) };
  }
  return lines;
}

const parseQuantity = (text: string) => (/^\d{1,7}$/.test(text.trim()) ? Number(text.trim()) : NaN);

function ReorderForm({ app, form }: { app: App; form: ReorderFormOutput }) {
  const [items, setItems] = useState(form.items);
  const [supplier, setSupplier] = useState<string | null>(form.selected_supplier);
  const [lines, setLines] = useState(() => startLines(form.items, form.selected_supplier));
  const [note, setNote] = useState("");
  const [requestId, setRequestId] = useState(newRequestId);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatePurchaseOrderOutput | null>(null);
  // "Show the order" asks the chat once per order (shared/ask-once.ts), and
  // the button then says so, instead of looking as if nothing happened.
  const show = useMemo(() => askOnce((text) => askChat(app, text)), [app]);
  const [shown, setShown] = useState<string | null>(null);

  function chooseSupplier(name: string) {
    setSupplier(name);
    setLines(startLines(items, name));
    // Another supplier is another order, so it gets its own request_id.
    setRequestId(newRequestId());
    setMessage(null);
  }

  // The order as it stands: each ticked line with its price from the chosen
  // supplier, and what is wrong with it, if anything.
  const chosen = useMemo(
    () =>
      items
        .filter((item) => lines[item.sku]?.include)
        .map((item) => {
          const price = priceFrom(item, supplier);
          const quantity = parseQuantity(lines[item.sku]!.quantity);
          const problem = !price
            ? `${supplier ?? "This supplier"} has no price for ${item.sku}.`
            : !Number.isInteger(quantity) || quantity < 1
              ? `Enter a whole number for ${item.sku}.`
              : quantity < price.min_order_qty
                ? `${supplier} sells ${item.sku} in at least ${price.min_order_qty}.`
                : null;
          return { item, price, quantity, problem, total: price && Number.isInteger(quantity) ? roundMoney(quantity * price.unit_cost) : 0 };
        }),
    [items, lines, supplier],
  );
  const total = roundMoney(chosen.reduce((sum, l) => sum + l.total, 0));
  const problems = chosen.map((l) => l.problem).filter((p): p is string => p !== null);
  const needsApproval = total >= form.approval_threshold;
  const lead = form.suppliers.find((s) => s.name === supplier)?.lead_time_days;

  async function submit() {
    if (!supplier || chosen.length === 0 || problems.length > 0) return;
    setBusy(true);
    setMessage(null);
    const args: CreatePurchaseOrderArgs = {
      supplier,
      lines: chosen.map((l) => ({ sku: l.item.sku, quantity: l.quantity })),
      ...(note.trim() ? { note: note.trim() } : {}),
      request_id: requestId,
    };
    try {
      const result = await app.callServerTool({ name: "create_purchase_order", arguments: { ...args } });
      const order = result.isError ? null : readOrder(result);
      if (!order) {
        // Nothing was created: the user can fix the form and press again.
        setMessage(result.isError ? resultText(result) : "The order came back in an unexpected shape. Ask in the chat whether it was created before trying again.");
        return;
      }
      setCreated(order);
      app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `From the reorder form the user ${order.replayed ? "re-sent an order already created" : "created"} purchase order ${order.order.po_number} to ${supplier}: ${order.lines.length} line(s), total ${formatAmount(order.order.total)} ${order.order.currency ?? ""}, status ${order.order.status}${order.needs_approval ? " (waits for a manager's approval)" : " (marked sent; the user sends it to the supplier)"}.`,
            },
          ],
        })
        .catch(() => {});
    } catch {
      setMessage("Couldn't reach the server. Press the button again: the same request is sent, so the order is never made twice.");
    } finally {
      setBusy(false);
    }
  }

  // After an order: the same form for the lines still to order, with a
  // fresh request_id and the next supplier that prices one of them.
  function orderMore() {
    const ordered = new Set(created?.lines.map((l) => l.sku));
    const rest = items.filter((i) => !ordered.has(i.sku));
    const next = form.suppliers.find((s) => s.name !== supplier && rest.some((i) => priceFrom(i, s.name)))?.name ?? supplier;
    setItems(rest);
    setSupplier(next);
    setLines(startLines(rest, next));
    setNote("");
    setRequestId(newRequestId());
    setCreated(null);
    setMessage(null);
  }

  async function openCard(poNumber: string) {
    const error = await show.ask(`Show purchase order ${poNumber}.`);
    setMessage(error);
    if (error === null) setShown(poNumber);
  }

  if (created) {
    const o = created.order;
    const left = items.length - created.lines.length;
    return (
      <section className="reorder" aria-label="Purchase order created">
        <div className="receipt" role="status">
          <StatusBadge status={created.needs_approval ? "warning" : "good"} label={statusLabel(o.status)} />
          <p className="receipt-head">
            {created.replayed ? "Already created: " : "Created "}
            <strong>{o.po_number}</strong> to {o.supplier}, {created.lines.length} line{created.lines.length === 1 ? "" : "s"}, total{" "}
            <strong>
              {formatAmount(o.total)} {o.currency}
            </strong>
            .
          </p>
          <p className="sr-muted">
            {created.needs_approval
              ? "It waits for a manager's approval. Nothing goes to the supplier until then."
              : `It is marked sent, expected by ${o.expected_by}. Stockroom sends no email: send it to the supplier yourself.`}
          </p>
        </div>
        <div className="reorder-actions">
          <button type="button" onClick={() => openCard(o.po_number)} disabled={shown === o.po_number}>
            {shown === o.po_number ? "Shown in the chat" : "Show the order"}
          </button>
          {left > 0 && (
            <button type="button" onClick={orderMore}>
              Order the other {left} from another supplier
            </button>
          )}
        </div>
        {message && (
          <p className="sr-error" role="alert">
            {message}
          </p>
        )}
      </section>
    );
  }

  if (items.length === 0) {
    return (
      <p className="sr-muted">
        Nothing needs reordering{form.covered_count > 0 ? `: ${form.covered_count} low product(s) already have enough on order` : ""}.
      </p>
    );
  }

  return (
    <section className="reorder" role="form" aria-label="Reorder">
      <header className="reorder-header">
        <label className="reorder-supplier">
          Supplier
          <select value={supplier ?? ""} onChange={(e) => chooseSupplier(e.target.value)} disabled={busy}>
            {supplier === null && <option value="">Choose a supplier</option>}
            {form.suppliers.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {lead !== undefined && <span className="sr-muted">Lead time {lead} day{lead === 1 ? "" : "s"}</span>}
      </header>

      <div className="reorder-scroll">
        <table>
          <caption className="visually-hidden">Products to reorder from {supplier ?? "the chosen supplier"}</caption>
          <thead>
            <tr>
              <th scope="col">
                <span className="visually-hidden">Include</span>
              </th>
              <th scope="col">Product</th>
              <th scope="col" className="num">
                Stock
              </th>
              <th scope="col" className="num">
                Quantity
              </th>
              <th scope="col" className="num">
                Unit cost
              </th>
              <th scope="col" className="num">
                Line total
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const price = priceFrom(item, supplier);
              const line = lines[item.sku]!;
              const quantity = parseQuantity(line.quantity);
              const id = `qty-${item.sku}`;
              return (
                <tr key={item.sku} className={price ? undefined : "unavailable"}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Include ${item.sku}`}
                      checked={line.include}
                      disabled={!price || busy}
                      onChange={(e) => setLines({ ...lines, [item.sku]: { ...line, include: e.target.checked } })}
                    />
                  </td>
                  <td>
                    <span className="mono">{item.sku}</span> {item.name}
                    {item.covered && <span className="sr-muted"> · enough on order</span>}
                    {!price && <div className="sr-muted">Not sold by {supplier ?? "this supplier"}</div>}
                  </td>
                  <td className="num">
                    {formatCount(item.on_hand)} / {formatCount(item.reorder_point)}
                    {item.on_order > 0 && <div className="sr-muted">+{formatCount(item.on_order)} on order</div>}
                  </td>
                  <td className="num">
                    <label className="visually-hidden" htmlFor={id}>
                      Quantity of {item.sku}
                    </label>
                    <input
                      id={id}
                      className="qty"
                      inputMode="numeric"
                      value={line.quantity}
                      disabled={!price || !line.include || busy}
                      onChange={(e) => setLines({ ...lines, [item.sku]: { ...line, quantity: e.target.value } })}
                    />
                    <span className="sr-muted"> {item.unit}</span>
                    {price && price.min_order_qty > 1 && <div className="sr-muted">min {formatCount(price.min_order_qty)}</div>}
                  </td>
                  <td className="num">{price ? formatAmount(price.unit_cost) : "–"}</td>
                  <td className="num">{price && line.include && Number.isInteger(quantity) ? formatAmount(roundMoney(quantity * price.unit_cost)) : "–"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {form.truncated && <p className="sr-muted">More products need reordering than this form shows (50). Order these, then open the form again.</p>}

      <label className="reorder-note">
        Note for the order (optional)
        <textarea value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)} disabled={busy} />
      </label>

      <footer className="reorder-footer">
        <div>
          <div className="reorder-total">
            Total {formatAmount(total)} {form.currency}
          </div>
          <div className="sr-muted">
            {chosen.length} line{chosen.length === 1 ? "" : "s"}
            {chosen.length > 0 &&
              (needsApproval
                ? ` · at or above ${formatAmount(form.approval_threshold)}, so a manager approves it first`
                : " · below the approval limit, so it is marked sent at once")}
          </div>
        </div>
        <button type="button" className="sr-primary" onClick={submit} disabled={busy || !supplier || chosen.length === 0 || problems.length > 0}>
          {busy ? "Creating…" : "Create purchase order"}
        </button>
      </footer>
      {problems.length > 0 && (
        <ul className="sr-error reorder-problems" role="alert">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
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
    <ReorderFormApp />
  </StrictMode>,
);
