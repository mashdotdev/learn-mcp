// The three sales tools, called through /mcp the way Claude and ChatGPT call
// them, against your step-06-dev branch. Alice's company gets a copy of the
// demo data; Bob's company stays empty, so every test also checks that one
// company never sees the other's sales. Both companies' rows are deleted at
// the end. Skipped without a DATABASE_URL (see vitest.config.ts).
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOwnerDb } from "./owner-db";
import { copyDemoData } from "../src/demo-data";
import { connectNewUser } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

interface ToolReply {
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        name,
        arguments: args,
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text.split("\n").find((l) => l.startsWith("data: "))?.slice("data: ".length);
  return JSON.parse(json ?? "{}") as ToolReply;
}

type Row = Record<string, unknown>;
const rowsOf = (reply: ToolReply) => (reply.result?.structuredContent?.rows ?? []) as Row[];

describe.skipIf(!env.DATABASE_URL)("sales tools", () => {
  let alice: { token: string; orgId: string };
  let bob: { token: string; orgId: string };

  beforeAll(async () => {
    alice = await connectNewUser("Alice Seller");
    bob = await connectNewUser("Bob Empty");
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await copyDemoData(db, alice.orgId);
      await db.query("COMMIT");
    });
  });

  // Leave the dev branch as we found it. Order lines go with their orders
  // (ON DELETE CASCADE); then products before categories, orders before
  // customers, because the foreign keys require it.
  afterAll(async () => {
    const orgs = [alice?.orgId, bob?.orgId].filter(Boolean);
    await withOwnerDb(async (db) => {
      for (const table of ["orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  describe("answer_business_question", () => {
    it("answers monthly_revenue with a year that adds up to the spreadsheet's total", async () => {
      const reply = await callTool(alice.token, "answer_business_question", { question: "monthly_revenue" });
      expect(reply.result?.isError).toBeFalsy();
      const rows = rowsOf(reply);
      expect(rows).toHaveLength(12);
      expect(rows[0]).toMatchObject({ month: "2025-12" });
      const total = rows.reduce((sum, r) => sum + (r.revenue as number), 0);
      expect(total).toBeCloseTo(25172.4, 2);
      expect(reply.result?.content[0]?.text).toContain("Revenue by month");
    });

    it("answers every one of the ten questions", async () => {
      const questions = [
        "monthly_revenue", "top_products", "top_customers", "revenue_by_category", "revenue_by_city",
        "average_order_value", "price_changes", "lapsed_customers", "slow_moving_products", "orders_by_weekday",
      ];
      for (const question of questions) {
        const reply = await callTool(alice.token, "answer_business_question", { question });
        expect(reply.result?.isError, question).toBeFalsy();
        expect(rowsOf(reply).length, question).toBeGreaterThan(0);
      }
    });

    it("applies the limit and the date range as parameters", async () => {
      const top = await callTool(alice.token, "answer_business_question", { question: "top_products", limit: 3 });
      expect(rowsOf(top)).toHaveLength(3);

      const q1 = await callTool(alice.token, "answer_business_question", {
        question: "monthly_revenue",
        from: "2026-01-01",
        to: "2026-03-31",
      });
      expect(rowsOf(q1).map((r) => r.month)).toEqual(["2026-01", "2026-02", "2026-03"]);
    });

    it("shows olive oil and coffee sold at two prices", async () => {
      const reply = await callTool(alice.token, "answer_business_question", { question: "price_changes" });
      const products = rowsOf(reply).map((r) => r.product);
      expect(products).toEqual(["Arabica Coffee Beans 1kg", "Extra Virgin Olive Oil 1L"]);
    });

    it("refuses a question that isn't on the list, and a backwards date range", async () => {
      const unknown = await callTool(alice.token, "answer_business_question", { question: "DROP TABLE orders" });
      expect(unknown.result?.isError).toBe(true);
      expect(unknown.result?.content[0]?.text).toContain("monthly_revenue");

      const backwards = await callTool(alice.token, "answer_business_question", {
        question: "monthly_revenue",
        from: "2026-06-01",
        to: "2026-01-01",
      });
      expect(backwards.result?.isError).toBe(true);
      expect(backwards.result?.content[0]?.text).toContain("Swap them");
    });

    it("never accepts SQL: extra arguments are not used", async () => {
      const reply = await callTool(alice.token, "answer_business_question", {
        question: "top_customers",
        sql: "SELECT * FROM customers",
      });
      // Either rejected or ignored; never executed.
      if (!reply.result?.isError) {
        expect(Object.keys(rowsOf(reply)[0] ?? {})).toEqual(["customer", "city", "orders", "revenue"]);
      }
    });
  });

  describe("tenant isolation", () => {
    it("shows Bob none of Alice's sales, and says his company has no data", async () => {
      for (const question of ["top_customers", "monthly_revenue", "slow_moving_products"]) {
        const reply = await callTool(bob.token, "answer_business_question", { question });
        expect(rowsOf(reply), question).toEqual([]);
        expect(reply.result?.content[0]?.text, question).toContain("no sales data yet");
      }
      const schema = await callTool(bob.token, "describe_schema", {});
      const tables = schema.result?.structuredContent?.tables as { rowsInYourCompany: number }[];
      expect(tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);
    });

    it("gives compare_designs an empty normalized side for Bob", async () => {
      const reply = await callTool(bob.token, "compare_designs", { comparison: "customer_details" });
      expect(reply.result?.structuredContent?.normalized).toEqual([]);
      expect(reply.result?.content[0]?.text).toContain("no sales data yet");
    });
  });

  describe("describe_schema", () => {
    it("describes the five tables with the company in every key", async () => {
      const reply = await callTool(alice.token, "describe_schema", {});
      const tables = reply.result?.structuredContent?.tables as {
        table: string;
        rowsInYourCompany: number;
        primaryKey: string[];
        foreignKeys: { columns: string[]; references: string; referencedColumns: string[] }[];
      }[];
      expect(tables.map((t) => t.table)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
      for (const t of tables) expect(t.primaryKey[0], t.table).toBe("org_id");

      const orders = tables.find((t) => t.table === "orders")!;
      expect(orders.rowsInYourCompany).toBe(167);
      expect(orders.foreignKeys).toContainEqual({
        columns: ["org_id", "customer_id"],
        references: "customers",
        referencedColumns: ["org_id", "customer_id"],
      });
    });

    it("describes just one table when asked", async () => {
      const reply = await callTool(alice.token, "describe_schema", { table: "order_items" });
      const tables = reply.result?.structuredContent?.tables as { table: string }[];
      expect(tables.map((t) => t.table)).toEqual(["order_items"]);
    });
  });

  describe("compare_designs", () => {
    it("finds Hilltop Market's two cities and Blue Bay Deli's two emails", async () => {
      const reply = await callTool(alice.token, "compare_designs", { comparison: "customer_details" });
      const differences = reply.result?.structuredContent?.differences as string[];
      expect(differences.join("\n")).toContain("Hilltop Market");
      expect(differences.join("\n")).toContain("Austin, Round Rock");
      expect(differences.join("\n")).toContain("Blue Bay Deli");
      expect(reply.result?.content[0]?.text).toContain("Update anomaly");
    });

    it("shows the spreadsheet's total falling short of the normalized total", async () => {
      const reply = await callTool(alice.token, "compare_designs", { comparison: "total_revenue" });
      const flat = (reply.result?.structuredContent?.flat as Row[])[0]!;
      const normalized = (reply.result?.structuredContent?.normalized as Row[])[0]!;
      expect(normalized.revenue).toBeCloseTo(25172.4, 2);
      expect(flat.revenue as number).toBeLessThan(normalized.revenue as number);
      expect(flat.rows_left_out).toBe(5);
    });

    it("reports the stray category and the product sold only once", async () => {
      const byCategory = await callTool(alice.token, "compare_designs", { comparison: "revenue_by_category" });
      expect((byCategory.result?.structuredContent?.anomalies as string[]).join("\n")).toContain("'Breakfast'");

      const catalog = await callTool(alice.token, "compare_designs", { comparison: "product_catalog" });
      expect((catalog.result?.structuredContent?.anomalies as string[]).join("\n")).toContain(
        "Delete anomaly: Saffron 1g",
      );
    });
  });
});
