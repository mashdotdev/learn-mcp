// CSV IMPORTS IN ONE CALL (prompt 6; src/csv.ts and src/imports.ts): a
// supplier's price list and a stock count, each checked row by row and written
// in one transaction, with the plan's import rows counted.
//
// One company, seeded with Harbor Hardware's sample inventory. The tests run in
// order and share it. After the seed: HH-EXT-4 5 on hand, HH-SCR-35 44,
// HH-BLT-M10 40; Ridge Tools Co prices HH-SCR-35 at 6.90 (min 5) and HH-TMS-5
// at 4.60 (min 6), and nothing for HH-EXT-4.
//
// Another company's supplier or SKU is tested in
// test/tenancy/cross-tenant.test.ts. Needs the staging branch; skipped without it.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CSV_LIMITS } from "../src/csv";
import { IMPORT_REASONS, rowRanges } from "../src/imports";
import { deleteCompanyRows, seedCompany } from "./inventory-db";
import { callTool, type ToolReply } from "./mcp";
import { type Connection, connectNewUser, joinCompany } from "./oauth";
import { withOwnerDb } from "./owner-db";

const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? r.error?.message ?? "";
const data = <T = Record<string, unknown>>(r: ToolReply) => r.result?.structuredContent as T;
const rid = (what: string) => `${what}-${crypto.randomUUID()}`;

interface Imported {
  kind: string;
  supplier: string | null;
  total_rows: number;
  changed_rows: number;
  unchanged_rows: number;
  failed_rows: number;
  failures: { reason: string; count: number; rows: string }[];
  replayed: boolean;
}

describe("rowRanges", () => {
  it("writes row numbers as short ranges, and says how many more it left out", () => {
    expect(rowRanges([1])).toBe("1");
    expect(rowRanges([2, 3, 4, 9])).toBe("2-4, 9");
    expect(rowRanges([1, 3, 5, 7], 2)).toBe("1, 3 and 2 more");
  });
});

describe.skipIf(!env.DATABASE_URL)("import_csv", { timeout: 120_000 }, () => {
  let boss: Connection;
  let staff: Connection;
  const made: string[] = [];

  beforeAll(async () => {
    boss = await connectNewUser("Import Manager");
    made.push(boss.orgId);
    staff = await joinCompany(await connectNewUser("Import Staff"), boss, "staff");
    await seedCompany(boss.orgId, "harbor");
  });
  afterAll(async () => {
    await deleteCompanyRows(made);
  });

  const usedRows = async () => {
    const plan = data<{ meters: { meter: string; used: number }[] }>(await callTool(boss.token, "get_my_plan", {}));
    return plan.meters.find((m) => m.meter === "importRows")?.used ?? -1;
  };
  const pricesOf = async (sku: string) =>
    data<{ suppliers: { supplier: string; unit_cost: number; min_order_qty: number }[] }>(await callTool(staff.token, "get_product", { sku })).suppliers;
  const onHand = async (sku: string) => data<{ product: { on_hand: number } }>(await callTool(staff.token, "get_product", { sku })).product.on_hand;

  const PRICE_CSV = [
    "sku,unit_cost",
    "HH-SCR-35,6.90", // 1: the price it already has
    "HH-TMS-5,4.75", // 2: a new price
    "hh-ext-4,8.10", // 3: Ridge's first price for it (any case)
    "HH-NOPE-1,2.00", // 4: no such product
    "HH-TMS-5,5.00", // 5: second row for the same SKU
    "HH-HAM-16,abc", // 6: not a price
    "HH-DRL-SET,9.90,extra", // 7: one value too many
    "not a sku!,1.00", // 8: not a SKU
  ].join("\n");

  it("asks the user to type IMPORT, with a summary that holds counts and the plan's share, never the file", async () => {
    const asked = await callTool(boss.token, "import_csv", { kind: "price_list", supplier: "Ridge Tools Co", csv: PRICE_CSV, request_id: rid("imp") }, undefined, { confirm: false });
    const d = data<{ confirmation_required: boolean; confirm_word: string; summary: string }>(asked);
    expect(d).toMatchObject({ confirmation_required: true, confirm_word: "IMPORT" });
    expect(d.summary).toContain("8 row(s)");
    expect(d.summary).toContain("import rows left this month");
    expect(d.summary).not.toContain("HH-TMS-5");
    // Nothing written before the user says yes.
    expect((await pricesOf("HH-TMS-5")).map((p) => p.unit_cost)).toEqual([4.6]);
  });

  it("a price list: good rows saved, unchanged ones counted, each bad row reported with a fixed reason", async () => {
    const before = await usedRows();
    const id = rid("imp");
    const r = await callTool(boss.token, "import_csv", { kind: "price_list", supplier: "ridge tools co", csv: PRICE_CSV, request_id: id });
    expect(r.result?.isError, textOf(r)).toBeFalsy();
    const d = data<Imported>(r);
    expect(d).toMatchObject({ kind: "price_list", supplier: "Ridge Tools Co", total_rows: 8, changed_rows: 2, unchanged_rows: 1, failed_rows: 5, replayed: false });
    expect(d.failures).toEqual(
      expect.arrayContaining([
        { reason: IMPORT_REASONS.noProduct, count: 1, rows: "4" },
        { reason: IMPORT_REASONS.duplicate, count: 1, rows: "5" },
        { reason: IMPORT_REASONS.unitCost, count: 1, rows: "6" },
        { reason: IMPORT_REASONS.columns, count: 1, rows: "7" },
        { reason: IMPORT_REASONS.sku, count: 1, rows: "8" },
      ]),
    );
    // The reply never repeats a value from the file, only fixed reasons.
    expect(textOf(r)).not.toContain("abc");
    expect(textOf(r)).toContain("new request_id");

    expect((await pricesOf("HH-TMS-5")).map((p) => [p.supplier, p.unit_cost])).toEqual([["Ridge Tools Co", 4.75]]);
    expect((await pricesOf("HH-EXT-4")).map((p) => [p.supplier, p.unit_cost, p.min_order_qty])).toEqual([
      ["Brightline Electrical Supply", 7.5, 10],
      ["Ridge Tools Co", 8.1, 1],
    ]);
    // Minimums the file didn't mention are kept.
    expect((await pricesOf("HH-SCR-35")).find((p) => p.supplier === "Ridge Tools Co")).toMatchObject({ unit_cost: 6.9, min_order_qty: 5 });
    // Every row in the file counts against the plan, failed ones included.
    expect(await usedRows()).toBe(before + 8);

    // A retry with the same key and file: the first answer, nothing written, nothing counted.
    const again = await callTool(boss.token, "import_csv", { kind: "price_list", supplier: "Ridge Tools Co", csv: PRICE_CSV, request_id: id });
    expect(data<Imported>(again)).toMatchObject({ changed_rows: 2, failed_rows: 5, replayed: true });
    expect(await usedRows()).toBe(before + 8);
    // The same key with another file is refused, and counts nothing.
    const other = await callTool(boss.token, "import_csv", { kind: "price_list", supplier: "Ridge Tools Co", csv: "sku,unit_cost\nHH-TMS-5,9.99", request_id: id });
    expect(other.result?.isError).toBe(true);
    expect(textOf(other)).toContain("already used for a different import");
    expect((await pricesOf("HH-TMS-5"))[0]?.unit_cost).toBe(4.75);
    expect(await usedRows()).toBe(before + 8);

    const records = await withOwnerDb(async (db) => (await db.query("SELECT kind, failed_rows FROM imports WHERE org_id = $1 AND request_id = $2", [boss.orgId, id])).rows);
    expect(records).toEqual([{ kind: "price_list", failed_rows: 5 }]);
  });

  it("a stock count sets each level through count movements, and its key can't be reused for a movement", async () => {
    const id = rid("count");
    const csv = "counted,sku\n9,HH-EXT-4\n44,HH-SCR-35\n3,HH-NOPE-1\n-1,HH-BLT-M10\n";
    const r = await callTool(boss.token, "import_csv", { kind: "stock_count", csv, request_id: id });
    expect(r.result?.isError, textOf(r)).toBeFalsy();
    expect(data<Imported>(r)).toMatchObject({ kind: "stock_count", supplier: null, total_rows: 4, changed_rows: 1, unchanged_rows: 1, failed_rows: 2 });
    expect(await onHand("HH-EXT-4")).toBe(9);
    expect(await onHand("HH-SCR-35")).toBe(44);
    expect(await onHand("HH-BLT-M10")).toBe(40);

    const moves = await withOwnerDb(
      async (db) =>
        (
          await db.query(
            "SELECT m.quantity, m.reason, i.kind FROM stock_movements m JOIN imports i ON i.org_id = m.org_id AND i.import_id = m.import_id WHERE m.org_id = $1 AND m.request_id = $2",
            [boss.orgId, id],
          )
        ).rows,
    );
    expect(moves).toEqual([{ quantity: 4, reason: "count", kind: "stock_count" }]);

    const reused = await callTool(staff.token, "record_stock_movement", { sku: "HH-EXT-4", reason: "sale", quantity: 1, request_id: id });
    expect(reused.result?.isError).toBe(true);
    expect(await onHand("HH-EXT-4")).toBe(9);
    // And a movement's key can't be reused for an import.
    const saleId = rid("sale");
    await callTool(staff.token, "record_stock_movement", { sku: "HH-EXT-4", reason: "sale", quantity: 1, request_id: saleId });
    const clash = await callTool(boss.token, "import_csv", { kind: "stock_count", csv: "sku,counted\nHH-EXT-4,20", request_id: saleId });
    expect(textOf(clash)).toContain("already used for a different action");
    expect(await onHand("HH-EXT-4")).toBe(8);
  });

  it("refuses staff, wrong arguments and broken files before asking, and counts nothing", async () => {
    const before = await usedRows();
    const asStaff = await callTool(staff.token, "import_csv", { kind: "stock_count", csv: "sku,counted\nHH-EXT-4,1", request_id: rid("imp") });
    expect(textOf(asStaff)).toContain("Forbidden (403)");

    const refusals: [Record<string, unknown>, string][] = [
      [{ kind: "price_list", csv: "sku,unit_cost\nHH-EXT-4,1.00" }, "pass supplier"],
      [{ kind: "stock_count", supplier: "Ridge Tools Co", csv: "sku,counted\nHH-EXT-4,1" }, "leave out supplier"],
      [{ kind: "price_list", supplier: "Nobody Ltd", csv: "sku,unit_cost\nHH-EXT-4,1.00" }, "No supplier named"],
      [{ kind: "stock_count", csv: "sku,quantity\nHH-EXT-4,1" }, "must be a header with the columns sku,counted"],
      [{ kind: "stock_count", csv: "sku,counted\n" }, "a header but no rows"],
      [{ kind: "stock_count", csv: 'sku,counted\n"HH-EXT-4,1' }, "double quotes don't match"],
      [{ kind: "stock_count", csv: `sku,counted\n${Array.from({ length: CSV_LIMITS.maxRows + 1 }, (_, i) => `X-${i},1`).join("\n")}` }, `at most ${CSV_LIMITS.maxRows}`],
    ];
    for (const [args, expected] of refusals) {
      const r = await callTool(boss.token, "import_csv", { ...args, request_id: rid("imp") });
      expect(r.result?.isError, JSON.stringify(args).slice(0, 80)).toBe(true);
      expect(textOf(r)).toContain(expected);
    }
    expect(await onHand("HH-EXT-4")).toBe(8);
    expect(await usedRows()).toBe(before);
  });
});
