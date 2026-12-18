// THE PURCHASE-ORDER CLOCK: approval expiry and the delivery chase, worked
// out from dates when an order is read (NOTES.md sections 6 and 7).
//
// The design first gave these to a Cloudflare Workflow (one run per order,
// waiting for the approval and sleeping until each reminder). Building it
// showed it wasn't needed: Stockroom sends no email (prompt 4), so a
// Workflow's "reminder" would reach nobody, and every state it would store
// follows from dates the order already has. So nothing runs in the
// background, and the answers are always current:
//
//   expired   awaiting approval, created APPROVAL_EXPIRES_AFTER_DAYS or more
//             ago. It can no longer be approved: the staff member makes a new
//             order, priced from today's prices.
//   overdue   sent or partly received, and its expected_by date (UTC) has
//             passed. days_overdue counts the days since.
//   flagged   overdue by FLAG_AFTER_DAYS_OVERDUE days or more: past chasing,
//             a manager decides (cancel the rest, or call the supplier).
//
// Each is a SQL fragment over a purchase_orders row aliased `o`, so every
// query that shows a status, counts it or filters by it uses the same rule.
// Only the database's clock is used (now()), never the Worker's, so one query
// can't mix two clocks.

export const APPROVAL_EXPIRES_AFTER_DAYS = 3;
export const FLAG_AFTER_DAYS_OVERDUE = 14;

// Today in UTC, as a date.
export const TODAY_SQL = "(now() AT TIME ZONE 'UTC')::date";

const EXPIRED = `(o.status = 'awaiting_approval' AND o.created_at <= now() - make_interval(days => ${APPROVAL_EXPIRES_AFTER_DAYS}))`;

// The status to show, count and filter by: the stored one, except that an
// order left awaiting approval too long reads as expired.
export const PO_STATUS_SQL = `(CASE WHEN ${EXPIRED} THEN 'expired' ELSE o.status END)`;

// True if the stored status says "awaiting approval" but time has run out.
export const EXPIRED_SQL = EXPIRED;

// When an order awaiting approval expires (ISO 8601 UTC), else null.
export const APPROVAL_EXPIRES_AT_SQL = `CASE WHEN o.status = 'awaiting_approval'
  THEN to_char((o.created_at + make_interval(days => ${APPROVAL_EXPIRES_AFTER_DAYS})) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END`;

export const OVERDUE_SQL = `(o.status IN ('sent', 'partially_received') AND o.expected_by < ${TODAY_SQL})`;
export const DAYS_OVERDUE_SQL = `(CASE WHEN ${OVERDUE_SQL} THEN (${TODAY_SQL} - o.expected_by) ELSE 0 END)`;
export const FLAGGED_SQL = `(${OVERDUE_SQL} AND ${TODAY_SQL} - o.expected_by >= ${FLAG_AFTER_DAYS_OVERDUE})`;
