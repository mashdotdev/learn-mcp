// OrderForm: opened by open_order_form with the company's customers and
// products. The user picks a customer, adds product lines and presses Submit,
// and the widget records the order by calling create_order back through the
// host:
//
//   1. app.callServerTool({ name: "create_order", arguments }) posts a
//      JSON-RPC request from this iframe to the host (postMessage). The widget
//      can't reach the server itself: the sandbox blocks its network access.
//   2. The host forwards it to our /mcp endpoint with the user's own access
//      token, exactly like a call the model makes. It may ask the user to
//      approve it first, as create_order is a write.
//   3. The server checks the token, the user's membership and role, and takes
//      the company from the token, never from the arguments. create_order
//      validates the input, sets prices itself and writes in one transaction.
//   4. The result (or a recoverable error) travels back the same way, and the
//      promise below resolves with it.
//
// Pressing "Record order" is the user's explicit confirmation. The button is disabled
// while the call runs and the form is replaced by the receipt afterwards, so
// one press records one order (create_order isn't idempotent).
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useId, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { ORDER_LIMITS } from "../../src/order-limits.ts";
import type { CreateOrderOutput, OrderFormOutput } from "../../src/tool-shapes.ts";
import { formatAmount, formatDate, todayUtc } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./order-form.css";

function readChoices(result: CallToolResult): OrderFormOutput | null {
  const data = result.structuredContent as Partial<OrderFormOutput> | undefined;
  if (!data || !Array.isArray(data.customers) || !Array.isArray(data.products)) return null;
  return {
    customers: data.customers,
    products: data.products,
    truncated: { customers: data.truncated?.customers === true, products: data.truncated?.products === true },
  };
}

function readCreated(result: CallToolResult): CreateOrderOutput | null {
  const data = result.structuredContent as Partial<CreateOrderOutput> | undefined;
  return data && typeof data.order_no === "string" && Array.isArray(data.lines) && typeof data.total === "number"
    ? (data as CreateOrderOutput)
    : null;
}

function OrderFormApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom order form");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Opening the order form…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const choices = readChoices(toolResult);
  if (!choices) return <p className="sr-error" role="alert">The form's choices arrived in a shape it doesn't understand.</p>;
  if (choices.customers.length === 0 || choices.products.length === 0) return <p className="sr-muted">{resultText(toolResult)}</p>;
  return <OrderFlow key={resultSeq} app={app} choices={choices} />;
}

// The form, then the receipt; "Enter another order" starts a fresh form.
function OrderFlow({ app, choices }: { app: App; choices: OrderFormOutput }) {
  const [created, setCreated] = useState<CreateOrderOutput | null>(null);
  const [formKey, setFormKey] = useState(0);
  if (created) {
    return (
      <Receipt
        order={created}
        onAnother={() => {
          setCreated(null);
          setFormKey((k) => k + 1);
        }}
      />
    );
  }
  return <OrderForm key={formKey} app={app} choices={choices} onCreated={setCreated} />;
}

interface Line {
  id: number;
  product: string;
  quantity: string;
}

function OrderForm({ app, choices, onCreated }: { app: App; choices: OrderFormOutput; onCreated: (order: CreateOrderOutput) => void }) {
  const ids = useId();
  const [customer, setCustomer] = useState("");
  const [orderDate, setOrderDate] = useState(todayUtc());
  const [lines, setLines] = useState<Line[]>([{ id: 1, product: "", quantity: "1" }]);
  const [nextId, setNextId] = useState(2);
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const priceOf = useMemo(() => new Map(choices.products.map((p) => [p.name.toLowerCase(), p.list_price])), [choices]);
  const knownEmails = useMemo(() => new Set(choices.customers.map((c) => c.email)), [choices]);

  const quantityOf = (line: Line) => Number(line.quantity);
  const estimate = lines.reduce((sum, line) => {
    const price = priceOf.get(line.product.trim().toLowerCase());
    const qty = quantityOf(line);
    return price !== undefined && Number.isInteger(qty) && qty > 0 ? sum + price * qty : sum;
  }, 0);

  // The same rules create_order applies, checked before the user presses
  // Submit so they can fix things here. The server still checks everything.
  function check(): string | null {
    const email = customer.trim().toLowerCase();
    if (!email) return "Choose a customer.";
    if (!choices.truncated.customers && !knownEmails.has(email)) return "Choose a customer from the list.";
    if (!orderDate || orderDate > todayUtc()) return "The order date can't be in the future.";
    const names = lines.map((l) => l.product.trim().toLowerCase());
    if (names.some((n) => !n)) return "Choose a product on every line, or remove the empty line.";
    if (new Set(names).size !== names.length) return "Each product may appear only once. Add the quantities together on one line.";
    if (!choices.truncated.products && names.some((n) => !priceOf.has(n))) return "Choose each product from the list.";
    for (const line of lines) {
      const qty = quantityOf(line);
      if (!Number.isInteger(qty) || qty < 1 || qty > ORDER_LIMITS.maxQuantity) {
        return `Quantities must be whole numbers from 1 to ${ORDER_LIMITS.maxQuantity}.`;
      }
    }
    return null;
  }

  async function submit() {
    if (submitting) return;
    const invalid = check();
    if (invalid) {
      setProblem(invalid);
      return;
    }
    setSubmitting(true);
    setProblem(null);
    try {
      // The call back through the host (see the top of this file).
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customer_email: customer.trim().toLowerCase(),
          order_date: orderDate,
          items: lines.map((l) => ({ product: l.product.trim(), quantity: quantityOf(l) })),
        },
      });
      const order = result.isError ? null : readCreated(result);
      if (!order) {
        // create_order's own message, e.g. an unknown product: written to be
        // shown as it is.
        setProblem(result.isError ? resultText(result) : "The order was sent, but the reply wasn't understood. Check the order list before trying again.");
        return;
      }
      onCreated(order);
      // Let the model know, without adding a message to the chat, so "what
      // did I just order?" or "show my orders" picks it up. Optional: not
      // every host supports it, and the receipt shows either way.
      app
        .updateModelContext({
          content: [
            {
              type: "text",
              // The customer's name is stored data, so it goes to the model
              // quoted, as data (step 16, src/untrusted.ts).
              text: `The user recorded order ${order.order_no} in the order form: customer ${JSON.stringify(order.customer)}, ${order.order_date}, ${order.lines.length} line(s), total ${order.total.toFixed(2)}.`,
            },
          ],
        })
        .catch(() => {});
    } catch {
      // The host didn't deliver the call (or the user declined it). Nothing
      // is known to be saved, so say so rather than guess.
      setProblem("The order couldn't be sent. Nothing was saved, so you can try again; if it keeps failing, ask in the chat instead.");
    } finally {
      setSubmitting(false);
    }
  }

  const chosen = new Set(lines.map((l) => l.product.trim().toLowerCase()));
  return (
    // Not a <form>: hosts sandbox the widget's iframe, and without the
    // sandbox's allow-forms permission (which a host may not grant) the
    // browser blocks form submission outright, so Submit would do nothing.
    // A plain button with a click handler works in every host.
    <div className="order-form" role="form" aria-label="New order">
      <div className="field-row">
        <label className="field grow">
          <span>Customer</span>
          {choices.truncated.customers ? (
            <>
              <input
                type="email"
                list={`${ids}-customers`}
                placeholder="Customer email"
                value={customer}
                onChange={(e) => setCustomer(e.target.value)}
                required
              />
              <datalist id={`${ids}-customers`}>
                {choices.customers.map((c) => (
                  <option key={c.email} value={c.email}>
                    {c.name}
                  </option>
                ))}
              </datalist>
            </>
          ) : (
            <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
              <option value="">Choose a customer…</option>
              {choices.customers.map((c) => (
                <option key={c.email} value={c.email}>
                  {c.name} · {c.city}
                </option>
              ))}
            </select>
          )}
        </label>
        <label className="field">
          <span>Order date</span>
          <input type="date" value={orderDate} max={todayUtc()} onChange={(e) => setOrderDate(e.target.value)} required />
        </label>
      </div>

      <fieldset className="lines">
        <legend>Products</legend>
        {lines.map((line, index) => {
          const price = priceOf.get(line.product.trim().toLowerCase());
          return (
            <div className="line" key={line.id}>
              <label className="field grow">
                <span className="visually-hidden">Product {index + 1}</span>
                {choices.truncated.products ? (
                  <>
                    <input
                      list={`${ids}-products`}
                      placeholder="Product name"
                      value={line.product}
                      onChange={(e) => setLines(lines.map((l) => (l.id === line.id ? { ...l, product: e.target.value } : l)))}
                    />
                    {index === 0 && (
                      <datalist id={`${ids}-products`}>
                        {choices.products.map((p) => (
                          <option key={p.name} value={p.name} />
                        ))}
                      </datalist>
                    )}
                  </>
                ) : (
                  <select
                    value={line.product}
                    onChange={(e) => setLines(lines.map((l) => (l.id === line.id ? { ...l, product: e.target.value } : l)))}
                  >
                    <option value="">Choose a product…</option>
                    {choices.products
                      // A product already on another line can't be picked twice.
                      .filter((p) => p.name === line.product || !chosen.has(p.name.toLowerCase()))
                      .map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.name} · {formatAmount(p.list_price)}
                        </option>
                      ))}
                  </select>
                )}
              </label>
              <label className="field qty">
                <span className="visually-hidden">Quantity for product {index + 1}</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={ORDER_LIMITS.maxQuantity}
                  step={1}
                  value={line.quantity}
                  onChange={(e) => setLines(lines.map((l) => (l.id === line.id ? { ...l, quantity: e.target.value } : l)))}
                />
              </label>
              <span className="line-amount" aria-label={`Line ${index + 1} estimate`}>
                {price !== undefined && Number(line.quantity) > 0 ? formatAmount(price * Number(line.quantity)) : "–"}
              </span>
              <button
                type="button"
                className="remove"
                onClick={() => setLines(lines.filter((l) => l.id !== line.id))}
                disabled={lines.length === 1}
                aria-label={`Remove product ${index + 1}`}
              >
                ×
              </button>
            </div>
          );
        })}
        <button
          type="button"
          onClick={() => {
            setLines([...lines, { id: nextId, product: "", quantity: "1" }]);
            setNextId(nextId + 1);
          }}
          disabled={lines.length >= ORDER_LIMITS.maxLines}
        >
          Add a product
        </button>
      </fieldset>

      <div className="form-footer">
        <div>
          <div className="estimate">Estimated total: {formatAmount(estimate)}</div>
          <div className="sr-muted small">At current list prices. The server sets the final prices when it records the order.</div>
        </div>
        <button type="button" className="primary" onClick={submit} disabled={submitting}>
          {submitting ? "Recording…" : "Record order"}
        </button>
      </div>
      {problem && (
        <p className="sr-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

function Receipt({ order, onAnother }: { order: CreateOrderOutput; onAnother: () => void }) {
  return (
    <section className="receipt" aria-label={`Order ${order.order_no} recorded`}>
      <p className="receipt-title" role="status">
        ✓ Order {order.order_no} recorded
      </p>
      <p className="sr-muted">
        {order.customer} · {order.city} · {formatDate(order.order_date)}
      </p>
      <table>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">
              Qty
            </th>
            <th scope="col" className="num">
              Price
            </th>
            <th scope="col" className="num">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {order.lines.map((l) => (
            <tr key={l.line_no}>
              <td>{l.product}</td>
              <td className="num">{l.quantity}</td>
              <td className="num">{formatAmount(l.unit_price)}</td>
              <td className="num">{formatAmount(l.amount)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={3}>
              Total
            </th>
            <td className="num">{formatAmount(order.total)}</td>
          </tr>
        </tfoot>
      </table>
      <button type="button" onClick={onAnother}>
        Enter another order
      </button>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderFormApp />
  </StrictMode>,
);
