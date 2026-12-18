// Formatting and sorting helpers for the widgets. Pure functions with no DOM
// and no React, so test/widget-format.test.ts can check them directly.

// "2026-03-14" -> "14 Mar 2026". Dates are calendar days, not instants, so
// they are formatted in UTC: a viewer west of Greenwich would otherwise see
// the day before.
export function formatDate(isoDate: string, locale?: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoDate;
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}

// "2026-03" -> "Mar 2026", in UTC for the same reason as formatDate.
export function formatMonth(isoMonth: string, locale?: string): string {
  const date = new Date(`${isoMonth}-01T00:00:00Z`);
  if (!/^\d{4}-\d{2}$/.test(isoMonth) || Number.isNaN(date.getTime())) return isoMonth;
  return new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}

// Today as YYYY-MM-DD in UTC, the day a form fills in when no date is given.
export function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// 1234.5 -> "1,234.50". Money from the tools has no currency attached
// (amounts are in the company's currency, from its settings), so the widget shows
// the amount only.
export function formatAmount(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

export function formatCount(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value);
}

// "partially_received" -> "Partially received": a purchase order's status as
// people say it.
export function statusLabel(status: string): string {
  const words = status.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Money to the cent, so a form's total is the sum the server will charge
// (the server rounds each line to 2 decimals the same way).
export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export type SortDirection = "asc" | "desc";

// A sorted copy (the input is left alone): numbers by value, everything else
// as text in the reader's locale. Ties keep their original order, so the
// newest-first order from the tool survives within equal values.
export function sortRows<Row extends Record<string, unknown>>(rows: Row[], key: keyof Row, direction: SortDirection): Row[] {
  const sign = direction === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const x = a.row[key];
      const y = b.row[key];
      // Empty cells (no category, no supplier) go last either way.
      const xEmpty = x === null || x === undefined;
      const yEmpty = y === null || y === undefined;
      if (xEmpty || yEmpty) return xEmpty && yEmpty ? a.index - b.index : xEmpty ? 1 : -1;
      const order =
        typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return order === 0 ? a.index - b.index : sign * order;
    })
    .map(({ row }) => row);
}
