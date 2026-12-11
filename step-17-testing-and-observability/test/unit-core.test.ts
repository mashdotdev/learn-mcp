// UNIT TESTS (step 17): pure functions on their own, with no MCP request, no
// database and no binding. They run in milliseconds and try the edge cases
// an integration test can't reach cheaply: what a cursor may persist while
// deliveries are in flight, which events a filter lets through, and what a
// scope challenge asks for. Each failure points at one function.
import { describe, expect, it } from "vitest";
import { watermark } from "../src/company-events";
import { matches } from "../src/event-consumer";
import { ORDER_CREATED, SALES_THRESHOLD_REACHED } from "../src/events";
import type { StoredEvent } from "../src/outbox";
import { SCOPE, scopesToRequest } from "../src/scopes";

describe("watermark: the cursor a subscriber may safely persist", () => {
  it("is the head when nothing is in flight", () => {
    expect(watermark({ head: 42, pending: [] })).toBe(42);
  });

  it("stops just before the oldest delivery still in flight, whatever order they are in", () => {
    expect(watermark({ head: 42, pending: [40, 37, 41] })).toBe(36);
  });

  it("never passes an undelivered event, even when the head is far ahead", () => {
    // If the cursor were the head, a restart would skip event 5 for ever.
    expect(watermark({ head: 1000, pending: [5] })).toBe(4);
  });
});

describe("matches: which events a subscription receives", () => {
  const order = (total: number): StoredEvent => ({
    pubSeq: 1,
    occurrence: {
      eventId: "evt-1",
      name: ORDER_CREATED,
      timestamp: "2026-12-11T10:00:00Z",
      data: { order_no: "SO-10001", order_date: "2026-12-11", total, currency: "USD", customer: "Harbor Foods" },
    },
  });
  const month: StoredEvent = {
    pubSeq: 2,
    occurrence: {
      eventId: "evt-2",
      name: SALES_THRESHOLD_REACHED,
      timestamp: "2026-12-11T10:00:00Z",
      data: { month: "2026-12", total: 50_200, threshold: 50_000, currency: "USD" },
    },
  };

  it("lets every order through when there is no min_total", () => {
    expect(matches({ name: ORDER_CREATED, arguments: {} }, order(0.01))).toBe(true);
  });

  it("applies min_total inclusively: equal passes, a cent below doesn't", () => {
    const big = { name: ORDER_CREATED, arguments: { min_total: 1000 } } as const;
    expect(matches(big, order(1000))).toBe(true);
    expect(matches(big, order(999.99))).toBe(false);
  });

  it("never sends one event type to a subscription for another", () => {
    expect(matches({ name: ORDER_CREATED, arguments: {} }, month)).toBe(false);
    expect(matches({ name: SALES_THRESHOLD_REACHED, arguments: {} }, order(5000))).toBe(false);
    expect(matches({ name: SALES_THRESHOLD_REACHED, arguments: {} }, month)).toBe(true);
  });
});

describe("scopesToRequest: what a step-up challenge asks for", () => {
  it("keeps every scope the token holds and adds the missing one", () => {
    expect(scopesToRequest(["offline_access", SCOPE.read, SCOPE.write], [SCOPE.admin])).toEqual([
      "offline_access",
      SCOPE.read,
      SCOPE.write,
      SCOPE.admin,
    ]);
  });

  it("names each scope once, so a client that replaces its scopes loses none", () => {
    const asked = scopesToRequest([SCOPE.read, SCOPE.write], [SCOPE.write, SCOPE.read]);
    expect(asked).toEqual([SCOPE.read, SCOPE.write]);
    expect(new Set(asked).size).toBe(asked.length);
  });
});
