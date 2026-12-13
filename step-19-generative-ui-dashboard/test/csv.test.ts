// The CSV reader behind bulk_import_orders (step 12).
import { describe, expect, it } from "vitest";
import { CSV_LIMITS, parseCsv, readOrdersCsv } from "../src/csv";

const HEADER = "customer_email,order_date,product,quantity,unit_price";
const ROW = "a@example.com,2026-01-02,Olive Oil,3,9.80";
const reason = (csv: string) => {
  const result = readOrdersCsv(csv);
  return result.ok ? "ok" : result.reason;
};

describe("parseCsv", () => {
  it("handles quotes, line endings, blank lines and empty cells", () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n\r\n d ,"two\nlines",\n')).toEqual([
      ["a", "b, c", 'say "hi"'],
      ["d", "two\nlines", ""],
    ]);
    expect(parseCsv("a,b,")).toEqual([["a", "b", ""]]);
    expect(parseCsv("a,\nb")).toEqual([["a", ""], ["b"]]);
  });

  it("refuses broken quoting", () => {
    for (const bad of ['a,"b', '"a"b,c', 'a"b,c']) expect(parseCsv(bad), bad).toBeNull();
  });
});

describe("readOrdersCsv", () => {
  it("reads columns in any order and any case, after a byte order mark", () => {
    const expected = {
      ok: true,
      rows: [{ row: 1, values: { customer_email: "a@example.com", order_date: "2026-01-02", product: "Olive Oil", quantity: "3", unit_price: "9.80" } }],
    };
    expect(readOrdersCsv(`${HEADER}\n${ROW}`)).toEqual(expected);
    expect(readOrdersCsv("﻿Product,Unit_Price,QUANTITY,order_date,customer_email\r\nOlive Oil,9.80,3,2026-01-02,a@example.com\r\n")).toEqual(expected);
  });

  it("keeps a row with the wrong number of values, as a problem, and goes on", () => {
    const result = readOrdersCsv(`${HEADER}\nonly,three,values\n${ROW}`);
    expect(result.ok && result.rows[0]).toEqual({ row: 1, problem: "wrong_columns" });
    expect(result.ok && result.rows[1]).toMatchObject({ row: 2, values: { quantity: "3" } });
  });

  it("refuses a missing, misspelled, repeated or extra column", () => {
    for (const header of ["", "customer_email,order_date,product,quantity", HEADER.replace("product", "item"), HEADER.replace("product", "quantity"), `${HEADER},note`]) {
      expect(reason(`${header}\n${ROW}`), header).toContain("must be a header");
    }
  });

  it("refuses a file with no rows, too many rows, too many bytes or control characters", () => {
    expect(reason(HEADER)).toContain("no rows");
    expect(reason([HEADER, ...Array(CSV_LIMITS.maxRows).fill(ROW)].join("\n"))).toBe("ok");
    expect(reason([HEADER, ...Array(CSV_LIMITS.maxRows + 1).fill(ROW)].join("\n"))).toContain("501 rows");
    // Fewer characters than the limit, but more bytes.
    expect(reason(`${HEADER}\n${"é".repeat(CSV_LIMITS.maxBytes / 2)}`)).toContain("50 KB");
    expect(reason(`${HEADER}\n${ROW}\u0000`)).toContain("control characters");
    expect(reason(`${HEADER}\n"${ROW}`)).toContain("quotes");
  });
});
