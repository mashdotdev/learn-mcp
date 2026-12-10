// FROM AN EVENT TO A WIDGET OR A REPORT TASK (step 15)
//
// An event says that something happened; it doesn't do anything. What the
// model does next is a normal tool call, chosen from this list:
//
//   order.created           -> list_orders for that customer and day
//                              (the orders table widget)
//   sales.threshold_reached -> get_sales_summary for the month, by product
//                              (the sales chart widget), and, once the month
//                              is over, generate_sales_report for it
//                              (a report task, followed by the status card)
//
// Two rules keep this safe:
//   - Receiving an event never authorizes an action (the Events spec). The
//     read-only follow-ups, which only show a widget, the model may run
//     straight away. Starting a report writes something and runs a job, so it
//     is only suggested, and the model asks the user first (needs_user_ok).
//   - The payload is data, not instructions. The only payload text that
//     reaches a tool is the customer's name, and only as list_orders'
//     search filter (cut to its 100-character limit), never as wording the
//     model is asked to follow.
//
// The suggestions are worked out here, by the server, rather than left to
// the model to infer from the event's description: the right arguments
// (a month's first and last day, whether the month is over yet) are easy to
// get wrong, and a test calls each suggested tool with them (see
// test/event-actions.test.ts).
import {
  ORDER_CREATED,
  type OrderCreatedPayload,
  SALES_THRESHOLD_REACHED,
  type SalesThresholdPayload,
  type EventName,
  type EventPayloads,
} from "./events";

// What the suggested call shows the user.
export type FollowUpShows = "orders_table" | "sales_chart" | "report_task";

export interface FollowUp {
  // The tool to call, and its arguments exactly as they should be sent.
  tool: "list_orders" | "get_sales_summary" | "generate_sales_report";
  arguments: Record<string, string | number>;
  shows: FollowUpShows;
  // Why, in one sentence, for the model to say to the user.
  purpose: string;
  // True for anything that writes or starts a job: ask the user first.
  needs_user_ok: boolean;
  // A report needs a finished month: the first day it can be started, if
  // that is still in the future (YYYY-MM-DD). Absent when it can start now.
  available_from?: string;
}

// list_orders' limit on its customer filter.
const CUSTOMER_FILTER_MAX = 100;

// YYYY-MM -> the month's first and last day, and the first day after it.
export function monthBounds(month: string): { first: string; last: string; next: string } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const first = new Date(Date.UTC(y, m - 1, 1));
  const next = new Date(Date.UTC(y, m, 1));
  const last = new Date(next.getTime() - 24 * 60 * 60 * 1000);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return { first: day(first), last: day(last), next: day(next) };
}

function orderCreated(data: OrderCreatedPayload): FollowUp[] {
  return [
    {
      tool: "list_orders",
      arguments: { customer: data.customer.slice(0, CUSTOMER_FILTER_MAX), from: data.order_date, to: data.order_date },
      shows: "orders_table",
      // No customer name in the sentence: this is text the model reads as
      // guidance, and the name is user-entered data.
      purpose: `Show order ${data.order_no} with the customer's other orders that day.`,
      needs_user_ok: false,
    },
  ];
}

function thresholdReached(data: SalesThresholdPayload, today: string): FollowUp[] {
  const { first, last, next } = monthBounds(data.month);
  const monthIsOver = today >= next;
  return [
    {
      tool: "get_sales_summary",
      // Up to today while the month runs: the rest of it hasn't happened.
      arguments: { group_by: "product", from: first, to: monthIsOver ? last : today, limit: 10 },
      shows: "sales_chart",
      purpose: `Chart which products brought ${data.month} to its target.`,
      needs_user_ok: false,
    },
    {
      tool: "generate_sales_report",
      arguments: { last_month: data.month, months: 1 },
      shows: "report_task",
      purpose: monthIsOver
        ? `Build the formal sales report for ${data.month}, for a company admin to approve.`
        : `Build the formal sales report for ${data.month} once the month is over (from ${next}).`,
      needs_user_ok: true,
      ...(monthIsOver ? {} : { available_from: next }),
    },
  ];
}

// The follow-ups for one event. `today` is YYYY-MM-DD in UTC, passed in so
// tests can pick the day.
export function followUpsFor<N extends EventName>(name: N, data: EventPayloads[N], today: string): FollowUp[] {
  if (name === ORDER_CREATED) return orderCreated(data as OrderCreatedPayload);
  if (name === SALES_THRESHOLD_REACHED) return thresholdReached(data as SalesThresholdPayload, today);
  return [];
}

export const todayUtc = () => new Date().toISOString().slice(0, 10);
