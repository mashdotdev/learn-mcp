// PoCard: one purchase order, the screen for get_purchase_order,
// create_purchase_order, receive_delivery and approve_purchase_order.
//
// It shows the header (number, supplier, status, total), an overdue badge, a
// timeline and the lines ordered and received. Two actions, each a call to
// the same tool the chat would use:
//   - a manager can approve or reject an order awaiting approval. The tool
//     asks for confirmation first: in hosts that show the server's form the
//     host asks; otherwise the tool answers "confirmation required" and the
//     card asks the user to type the PO number, then calls again with the
//     token and what they typed. The card never types it for them.
//   - anyone can record a delivery against a sent order, with a request_id
//     kept until it succeeds, so a retry never adds the stock twice.
// can_approve only decides whether the buttons show. The server checks the
// role again on every call.
//
// Tenant isolation: the widget never names a company. Every call goes back
// through the host to /mcp with the user's token.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OrderHeader, OrderLine, OrderOutput, PoStatus } from "../../src/tool-shapes.ts";
import { newRequestId, type Status, StatusBadge } from "./shared/badges";
import { formatAmount, formatCount, formatDate, statusLabel } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./po-card.css";

function readOrder(result: CallToolResult): OrderOutput | null {
  const data = result.structuredContent as Partial<OrderOutput> | undefined;
  if (!data?.order || typeof data.order.po_number !== "string" || !Array.isArray(data.lines)) return null;
  return { order: data.order, lines: data.lines, can_approve: data.can_approve === true };
}

interface Confirmation {
  summary: string;
  confirm_word: string;
  confirmation_token: string;
}

function readConfirmation(result: CallToolResult): Confirmation | null {
  const data = result.structuredContent as Partial<Confirmation & { confirmation_required: boolean }> | undefined;
  if (data?.confirmation_required !== true || typeof data.confirmation_token !== "string" || typeof data.confirm_word !== "string") return null;
  return { summary: data.summary ?? "", confirm_word: data.confirm_word, confirmation_token: data.confirmation_token };
}

// How each status reads at a glance: icon + word, never colour alone.
const STATUS_LOOK: Record<PoStatus, Status> = {
  awaiting_approval: "warning",
  approved: "good",
  sent: "good",
  partially_received: "warning",
  received: "good",
  rejected: "serious",
  cancelled: "serious",
  expired: "serious",
};

function PoCardApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom purchase order");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading the order…</p>;
  // approve_purchase_order's first answer in hosts without a form: the
  // model asks the user in the chat, so the card only says it is waiting.
  if (readConfirmation(toolResult)) return <p className="sr-muted" role="status">Waiting for the user to confirm in the chat.</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const first = readOrder(toolResult);
  if (!first) return <p className="sr-muted">{resultText(toolResult)}</p>;
  return <PoCard key={resultSeq} app={app} first={first} />;
}

// decided_at is set only by an approval or a rejection (a rejection also
// closes the order at the same moment); closed_at by the end of any order.
function Timeline({ order }: { order: OrderHeader }) {
  const rejected = order.status === "rejected";
  const steps: { label: string; at: string | null }[] = [
    { label: "Created", at: order.created_at },
    ...(order.decided_at ? [{ label: rejected ? "Rejected" : "Approved", at: order.decided_at }] : []),
    // Awaiting approval: when it expires if nobody decides.
    ...(order.status === "awaiting_approval" && order.approval_expires_at ? [{ label: "Expires unapproved", at: order.approval_expires_at }] : []),
    ...(order.sent_at ? [{ label: "Sent", at: order.sent_at }] : []),
    ...(order.expected_by && !order.closed_at ? [{ label: order.overdue ? "Was expected" : "Expected", at: order.expected_by }] : []),
    ...(order.closed_at && !rejected ? [{ label: statusLabel(order.status), at: order.closed_at }] : []),
  ];
  return (
    <ol className="po-timeline" aria-label="Timeline">
      {steps.map((s) => (
        <li key={s.label}>
          <span className="po-timeline-label">{s.label}</span> <span className="sr-muted">{s.at ? formatDate(s.at.slice(0, 10)) : ""}</span>
        </li>
      ))}
    </ol>
  );
}

function PoCard({ app, first }: { app: App; first: OrderOutput }) {
  const [data, setData] = useState(first);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Approve or reject, waiting for the typed PO number.
  const [pending, setPending] = useState<{ decision: "approve" | "reject"; confirmation: Confirmation } | null>(null);
  const [typed, setTyped] = useState("");
  const [rejectNote, setRejectNote] = useState("");
  // Receiving: what arrived per line, and the request_id for this delivery.
  const [receiving, setReceiving] = useState<Record<string, string> | null>(null);
  const [deliveryId, setDeliveryId] = useState(newRequestId);

  const o = data.order;
  const outstanding = (l: OrderLine) => l.quantity_ordered - l.quantity_received;
  const canReceive = o.status === "sent" || o.status === "partially_received";

  // Shows the order the tool returned, and tells the model what changed.
  function accept(result: CallToolResult, what: string): boolean {
    const next = readOrder(result);
    if (result.isError || !next) {
      setMessage(resultText(result));
      return false;
    }
    setData(next);
    setDone(what);
    app
      .updateModelContext({ content: [{ type: "text", text: `On the purchase-order card the user ${what} ${next.order.po_number}; it is now ${statusLabel(next.order.status).toLowerCase()}.` }] })
      .catch(() => {});
    return true;
  }

  async function decide(decision: "approve" | "reject", confirmation?: { token: string; typed: string }) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await app.callServerTool({
        name: "approve_purchase_order",
        arguments: {
          po_number: o.po_number,
          decision,
          ...(decision === "reject" && rejectNote.trim() ? { note: rejectNote.trim() } : {}),
          ...(confirmation ? { confirmation_token: confirmation.token, confirm: confirmation.typed } : {}),
        },
      });
      const ask = readConfirmation(result);
      if (ask) {
        // The server wants the user's say-so: ask here.
        setPending({ decision, confirmation: ask });
        setTyped("");
        return;
      }
      setPending(null);
      accept(result, decision === "approve" ? "approved" : "rejected");
    } catch {
      setMessage("Couldn't reach the server. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  async function receive() {
    if (!receiving) return;
    const lines = data.lines
      .map((l) => ({ sku: l.sku, quantity: Number(receiving[l.sku] ?? "0") }))
      .filter((l) => Number.isInteger(l.quantity) && l.quantity > 0);
    if (lines.length === 0) {
      setMessage("Enter how many arrived of at least one product.");
      return;
    }
    const bad = lines.find((l) => l.quantity > outstanding(data.lines.find((x) => x.sku === l.sku)!));
    if (bad) {
      setMessage(`More ${bad.sku} than is still outstanding. Record any extra as a stock adjustment in the chat.`);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const result = await app.callServerTool({ name: "receive_delivery", arguments: { po_number: o.po_number, lines, request_id: deliveryId } });
      if (accept(result, "recorded a delivery against")) {
        setReceiving(null);
        // The next delivery is a new one.
        setDeliveryId(newRequestId());
      }
    } catch {
      setMessage("Couldn't reach the server. Press Record delivery again: it is sent with the same request, so the stock is never added twice.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="po" aria-label={`Purchase order ${o.po_number}`}>
      <header className="po-header">
        <div>
          <h2 className="po-number">{o.po_number}</h2>
          <div className="sr-muted">{o.supplier}</div>
        </div>
        <div className="po-badges">
          <StatusBadge status={STATUS_LOOK[o.status]} label={statusLabel(o.status)} />
          {o.overdue && <StatusBadge status="critical" label={`Overdue ${o.days_overdue} day${o.days_overdue === 1 ? "" : "s"}`} />}
          {o.flagged && <StatusBadge status="serious" label="Flagged for a manager" title="14 or more days late: past chasing, a manager decides what to do." />}
        </div>
        <div className="po-total">
          {formatAmount(o.total)} <span className="sr-muted">{o.currency}</span>
        </div>
      </header>

      <Timeline order={o} />

      <table className="po-lines">
        <caption className="visually-hidden">Lines of {o.po_number}</caption>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">
              Ordered
            </th>
            <th scope="col" className="num">
              Received
            </th>
            <th scope="col" className="num">
              Unit cost
            </th>
            <th scope="col" className="num">
              Total
            </th>
            {receiving && (
              <th scope="col" className="num">
                Arrived now
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {data.lines.map((l) => (
            <tr key={l.line_no}>
              <td>
                <span className="mono">{l.sku}</span> {l.name}
              </td>
              <td className="num">
                {formatCount(l.quantity_ordered)} <span className="sr-muted">{l.unit}</span>
              </td>
              <td className="num">{formatCount(l.quantity_received)}</td>
              <td className="num">{formatAmount(l.unit_cost)}</td>
              <td className="num">{formatAmount(l.line_total)}</td>
              {receiving && (
                <td className="num">
                  {outstanding(l) > 0 ? (
                    <input
                      className="qty"
                      inputMode="numeric"
                      aria-label={`Arrived now of ${l.sku}`}
                      value={receiving[l.sku] ?? ""}
                      disabled={busy}
                      onChange={(e) => setReceiving({ ...receiving, [l.sku]: e.target.value })}
                    />
                  ) : (
                    <span className="sr-muted">done</span>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>

      {o.note && <p className="po-note">Note: {o.note}</p>}
      {o.decision_note && <p className="po-note">Decision note: {o.decision_note}</p>}

      {pending ? (
        <div className="po-confirm" role="group" aria-label="Confirm">
          <p>{pending.confirmation.summary}</p>
          <label>
            Type {pending.confirmation.confirm_word} to {pending.decision} it
            <input value={typed} onChange={(e) => setTyped(e.target.value)} disabled={busy} autoComplete="off" />
          </label>
          <div className="po-actions">
            <button
              type="button"
              className="sr-primary"
              disabled={busy || typed.trim() === ""}
              onClick={() => decide(pending.decision, { token: pending.confirmation.confirmation_token, typed: typed.trim() })}
            >
              {pending.decision === "approve" ? "Approve" : "Reject"} {o.po_number}
            </button>
            <button type="button" disabled={busy} onClick={() => setPending(null)}>
              Keep it waiting
            </button>
          </div>
        </div>
      ) : (
        <>
          {o.status === "awaiting_approval" && data.can_approve && (
            <div className="po-actions">
              <button type="button" className="sr-primary" disabled={busy} onClick={() => decide("approve")}>
                Approve
              </button>
              <input
                className="po-reject-note"
                placeholder="Reason for rejecting (optional)"
                aria-label="Reason for rejecting"
                maxLength={500}
                value={rejectNote}
                onChange={(e) => setRejectNote(e.target.value)}
                disabled={busy}
              />
              <button type="button" disabled={busy} onClick={() => decide("reject")}>
                Reject
              </button>
            </div>
          )}
          {o.status === "awaiting_approval" && !data.can_approve && <p className="sr-muted">Waiting for a manager's approval.</p>}
          {canReceive &&
            (receiving ? (
              <div className="po-actions">
                <button type="button" className="sr-primary" disabled={busy} onClick={receive}>
                  {busy ? "Recording…" : "Record delivery"}
                </button>
                <button type="button" disabled={busy} onClick={() => setReceiving(null)}>
                  Cancel
                </button>
              </div>
            ) : (
              <div className="po-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setReceiving(Object.fromEntries(data.lines.map((l) => [l.sku, String(outstanding(l))])))}
                >
                  Receive a delivery
                </button>
              </div>
            ))}
        </>
      )}
      {done && !message && (
        <p className="sr-muted" role="status">
          Done: {done} {o.po_number}.
        </p>
      )}
      {message && (
        <p className="sr-error" role="alert">
          {message}
        </p>
      )}
    </article>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PoCardApp />
  </StrictMode>,
);
