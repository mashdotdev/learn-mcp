// UNIT TESTS for the widgets' formatting and sorting helpers
// (widgets/src/shared/format.ts). They are pure functions, so they are
// tested here directly; the rendered widgets are checked by hand in each
// client during the eval pass (evals/), because no test here runs a browser.
import { describe, expect, it } from "vitest";
import { formatAmount, formatCount, formatDate, formatMonth, roundMoney, sortRows, statusLabel, todayUtc } from "../widgets/src/shared/format";

describe("dates", () => {
  it("formats a calendar day in UTC, so no reader sees the day before", () => {
    expect(formatDate("2026-03-01", "en-GB")).toBe("1 Mar 2026");
    expect(formatDate("2026-12-31", "en-GB")).toBe("31 Dec 2026");
  });

  it("shows a month as month and year", () => {
    expect(formatMonth("2026-03", "en-GB")).toBe("Mar 2026");
  });

  it("returns text it can't read unchanged, instead of 'Invalid Date'", () => {
    expect(formatDate("not-a-date", "en-GB")).toBe("not-a-date");
    expect(formatMonth("2026-3", "en-GB")).toBe("2026-3");
    expect(formatMonth("March", "en-GB")).toBe("March");
  });

  it("takes today from UTC", () => {
    expect(todayUtc(new Date("2026-12-11T23:59:59Z"))).toBe("2026-12-11");
  });
});

describe("numbers", () => {
  it("shows money with two decimals and no currency (the tool doesn't name one)", () => {
    expect(formatAmount(1234.5, "en-US")).toBe("1,234.50");
    expect(formatAmount(0, "en-US")).toBe("0.00");
  });

  it("shows counts as whole numbers", () => {
    expect(formatCount(1234.6, "en-US")).toBe("1,235");
  });
});

describe("sortRows", () => {
  const rows = [
    { order_no: "SO-10", total: 50 },
    { order_no: "SO-9", total: 200 },
    { order_no: "SO-100", total: 50 },
  ];

  it("sorts numbers by value, both ways", () => {
    expect(sortRows(rows, "total", "desc").map((r) => r.total)).toEqual([200, 50, 50]);
    expect(sortRows(rows, "total", "asc").map((r) => r.total)).toEqual([50, 50, 200]);
  });

  it("sorts text with numbers in it as a person would (SO-9 before SO-10)", () => {
    expect(sortRows(rows, "order_no", "asc").map((r) => r.order_no)).toEqual(["SO-9", "SO-10", "SO-100"]);
  });

  it("keeps ties in the tool's order, and leaves the input alone", () => {
    const before = JSON.stringify(rows);
    expect(sortRows(rows, "total", "asc").map((r) => r.order_no)).toEqual(["SO-10", "SO-100", "SO-9"]);
    expect(JSON.stringify(rows)).toBe(before);
  });

  it("puts empty cells last in both directions", () => {
    const withGaps = [{ category: null }, { category: "Tools" }, { category: "Electrical" }];
    expect(sortRows(withGaps, "category", "asc").map((r) => r.category)).toEqual(["Electrical", "Tools", null]);
    expect(sortRows(withGaps, "category", "desc").map((r) => r.category)).toEqual(["Tools", "Electrical", null]);
  });
});

describe("purchase-order helpers", () => {
  it("writes a status as people say it", () => {
    expect(statusLabel("partially_received")).toBe("Partially received");
    expect(statusLabel("sent")).toBe("Sent");
  });

  it("rounds money to the cent, as the server does", () => {
    expect(roundMoney(3 * 0.85 + 0.1 + 0.2)).toBe(2.85);
    expect(roundMoney(18 * 4.6)).toBe(82.8);
  });
});
