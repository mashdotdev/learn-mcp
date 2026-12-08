// Reads the CSV text given to bulk_import_orders (step 12).
//
// Only the file as a whole is judged here: its size, its header, its quoting.
// Whether one row makes a valid order (a real date, a known customer) is
// decided later, by the queue consumer, so one bad row never stops the rest.

// Small on purpose: the whole file passes through the model's context.
export const CSV_LIMITS = { maxRows: 500, maxBytes: 50_000 } as const;

export const CSV_COLUMNS = ["customer_email", "order_date", "product", "quantity", "unit_price"] as const;
export type CsvColumn = (typeof CSV_COLUMNS)[number];

// One row, as it travels in a queue message. `row` 1 is the first row after
// the header. Values are still text.
export type CsvRow =
  | { row: number; values: Record<CsvColumn, string> }
  // It doesn't have one value per column, so nobody knows which is which.
  | { row: number; problem: "wrong_columns" };

export type CsvResult = { ok: true; rows: CsvRow[] } | { ok: false; reason: string };

// Splits CSV text into rows of cells. A cell in double quotes may contain
// commas, line breaks, and "" for one quote. Returns null for broken quoting.
export function parseCsv(text: string): string[][] | null {
  const rows: string[][] = [];
  let cells: string[] = [];
  let i = 0;
  while (i < text.length) {
    let cell = "";
    if (text[i] === '"') {
      i++;
      for (;;) {
        const end = text.indexOf('"', i);
        if (end === -1) return null; // never closed
        cell += text.slice(i, end);
        i = end + 1;
        if (text[i] !== '"') break;
        cell += '"';
        i++;
      }
      // Only the end of the cell may follow its closing quote.
      if (i < text.length && !",\r\n".includes(text[i]!)) return null;
    } else {
      const start = i;
      while (i < text.length && !",\r\n".includes(text[i]!)) i++;
      cell = text.slice(start, i);
      if (cell.includes('"')) return null;
    }
    cells.push(cell.trim());
    if (text[i] === ",") {
      i++;
      // A comma at the very end of the text is followed by one empty cell.
      if (i === text.length) cells.push("");
      else continue;
    }
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    // A blank line is skipped, not counted as a row.
    if (cells.length > 1 || cells[0] !== "") rows.push(cells);
    cells = [];
  }
  return rows;
}

export function readOrdersCsv(csv: string): CsvResult {
  if (new TextEncoder().encode(csv).length > CSV_LIMITS.maxBytes) {
    return {
      ok: false,
      reason: `The CSV is larger than ${CSV_LIMITS.maxBytes / 1000} KB. Split it into smaller files, each with the header, and import them one at a time.`,
    };
  }
  // Postgres can't store some control characters, and none belongs here.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(csv)) {
    return { ok: false, reason: "The CSV contains control characters. Save it again as plain UTF-8 text." };
  }
  // Spreadsheets often save a byte order mark first.
  const parsed = parseCsv(csv.replace(/^﻿/, ""));
  if (!parsed) {
    return {
      ok: false,
      reason: `The CSV's double quotes don't match up. Put quotes around the whole value, and write a quote inside it twice, like "5"" jar".`,
    };
  }
  const [header = [], ...lines] = parsed;
  const names = header.map((name) => name.toLowerCase());
  if (names.length !== CSV_COLUMNS.length || !CSV_COLUMNS.every((column) => names.includes(column))) {
    return {
      ok: false,
      reason: `The CSV's first line must be a header with exactly these columns, in any order: ${CSV_COLUMNS.join(",")}.`,
    };
  }
  if (lines.length === 0) return { ok: false, reason: "The CSV has a header but no rows." };
  if (lines.length > CSV_LIMITS.maxRows) {
    return {
      ok: false,
      reason: `The CSV has ${lines.length} rows, and an import can have at most ${CSV_LIMITS.maxRows}. Split it into smaller files, each with the header, and import them one at a time.`,
    };
  }
  const rows = lines.map((cells, n): CsvRow => {
    const row = n + 1;
    if (cells.length !== names.length) return { row, problem: "wrong_columns" };
    const value = (column: CsvColumn) => cells[names.indexOf(column)]!;
    return {
      row,
      values: {
        customer_email: value("customer_email"),
        order_date: value("order_date"),
        product: value("product"),
        quantity: value("quantity"),
        unit_price: value("unit_price"),
      },
    };
  });
  return { ok: true, rows };
}
