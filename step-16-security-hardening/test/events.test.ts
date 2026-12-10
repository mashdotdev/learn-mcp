// The two event types (step 15): what clients are told about them, and what
// the server refuses to store or send.
import { describe, expect, it } from "vitest";
import {
  checkArguments,
  checkPayload,
  eventDescriptors,
  isEventName,
  ORDER_CREATED,
  orderCreatedMatches,
  SALES_THRESHOLD_REACHED,
} from "../src/events";

const ORDER = { order_no: "SO-10045", order_date: "2026-12-09", total: 1250.5, currency: "USD", customer: "Harbor Foods" };
const MONTH = { month: "2026-12", total: 50200, threshold: 50000, currency: null };

describe("events/list descriptors", () => {
  const byName = Object.fromEntries(eventDescriptors().map((d) => [d.name, d]));

  it("lists exactly the two events, by poll and webhook", () => {
    expect(Object.keys(byName).sort()).toEqual([ORDER_CREATED, SALES_THRESHOLD_REACHED]);
    for (const d of Object.values(byName)) {
      expect(d.delivery).toEqual(["poll", "webhook"]);
      expect(d.description.length).toBeGreaterThan(40);
    }
  });

  it("shows clients the same rules the server checks", () => {
    const order = byName[ORDER_CREATED]!;
    expect(order.inputSchema).toMatchObject({ type: "object", additionalProperties: false, properties: { min_total: { type: "number" } } });
    expect(order.inputSchema).not.toHaveProperty("required");
    expect(order.payloadSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["order_no", "order_date", "total", "currency", "customer"],
    });
    const month = byName[SALES_THRESHOLD_REACHED]!;
    expect(month.inputSchema).toMatchObject({ type: "object", additionalProperties: false, properties: {} });
    expect(month.payloadSchema).toMatchObject({ required: ["month", "total", "threshold", "currency"] });
    expect(JSON.stringify(eventDescriptors())).not.toContain("$schema");
  });
});

describe("payloads", () => {
  it("accepts the small payloads", () => {
    expect(checkPayload(ORDER_CREATED, ORDER)).toEqual(ORDER);
    expect(checkPayload(SALES_THRESHOLD_REACHED, MONTH)).toEqual(MONTH);
  });

  it("refuses anything extra, so personal data can't creep in", () => {
    expect(() => checkPayload(ORDER_CREATED, { ...ORDER, email: "a@example.com" } as never)).toThrow();
    expect(() => checkPayload(SALES_THRESHOLD_REACHED, { ...MONTH, orgId: "x" } as never)).toThrow();
  });

  it("refuses malformed fields", () => {
    for (const bad of [{ order_no: "10045" }, { order_date: "9 Dec" }, { total: -1 }, { total: 1.005 }, { currency: "usd" }, { customer: "" }]) {
      expect(() => checkPayload(ORDER_CREATED, { ...ORDER, ...bad } as never)).toThrow();
    }
    for (const bad of [{ month: "2026-13" }, { month: "2026-12-01" }, { threshold: -5 }]) {
      expect(() => checkPayload(SALES_THRESHOLD_REACHED, { ...MONTH, ...bad } as never)).toThrow();
    }
  });
});

describe("subscription arguments", () => {
  it("accepts what each event allows, and nothing else", () => {
    expect(checkArguments(ORDER_CREATED, { min_total: 500 })).toEqual({ ok: true, args: { min_total: 500 } });
    expect(checkArguments(ORDER_CREATED, undefined)).toEqual({ ok: true, args: {} });
    expect(checkArguments(SALES_THRESHOLD_REACHED, {})).toEqual({ ok: true, args: {} });
    expect(checkArguments(ORDER_CREATED, { min_total: "lots" }).ok).toBe(false);
    expect(checkArguments(ORDER_CREATED, { company: "other" }).ok).toBe(false);
    expect(checkArguments(SALES_THRESHOLD_REACHED, { threshold: 1 }).ok).toBe(false);
  });

  it("filters order.created by min_total", () => {
    expect(orderCreatedMatches({}, checkPayload(ORDER_CREATED, ORDER))).toBe(true);
    expect(orderCreatedMatches({ min_total: 1250.5 }, ORDER)).toBe(true);
    expect(orderCreatedMatches({ min_total: 2000 }, ORDER)).toBe(false);
  });

  it("knows only its own event names", () => {
    expect(isEventName(ORDER_CREATED)).toBe(true);
    expect(isEventName("order.deleted")).toBe(false);
    expect(isEventName("toString")).toBe(false);
  });
});
