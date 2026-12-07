// The three sales tools, called through /mcp the way Claude and ChatGPT call
// them, against your step-11-dev branch. Alice's company gets a copy of the
// demo data; Bob's company stays empty, so every test also checks that one
// company never sees the other's sales. Both companies' rows are deleted at
// the end. Skipped without a DATABASE_URL (see vitest.config.ts).
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { withOwnerDb } from "./owner-db";
import { copyDemoData } from "../src/demo-data";
import { callTool, type ToolReply } from "./mcp";
import { connectNewUser } from "./oauth";

type Row = Record<string, unknown>;
const rowsOf = (reply: ToolReply) => (reply.result?.structuredContent?.rows ?? []) as Row[];

describe.skipIf(!env.DATABASE_URL)("sales tools", () => {
  let alice: { token: string; orgId: string; dbBinding: string };
  let bob: { token: string; orgId: string; dbBinding: string };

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

  describe("list_orders", () => {
    type Order = { order_no: string; order_date: string; customer: string; total: number };
    const ordersOf = (reply: ToolReply) => (reply.result?.structuredContent?.orders ?? []) as Order[];
    const cursorOf = (reply: ToolReply) => reply.result?.structuredContent?.next_cursor as string | null;

    it("pages through every order exactly once, newest first", async () => {
      const seen: Order[] = [];
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const reply = await callTool(alice.token, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
        expect(reply.result?.isError).toBeFalsy();
        expect(ordersOf(reply).length).toBeLessThanOrEqual(50);
        seen.push(...ordersOf(reply));
        cursor = cursorOf(reply);
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(4); // 167 orders: 50 + 50 + 50 + 17
      expect(new Set(seen.map((o) => o.order_no)).size).toBe(167);
      const dates = seen.map((o) => o.order_date);
      expect([...dates].sort().reverse()).toEqual(dates);
      const revenue = seen.reduce((sum, o) => sum + o.total, 0);
      expect(revenue).toBeCloseTo(25172.4, 2);
    });

    it("filters by date range, customer and product", async () => {
      const march = ordersOf(await callTool(alice.token, "list_orders", { from: "2026-03-01", to: "2026-03-31", limit: 50 }));
      expect(march.length).toBeGreaterThan(0);
      expect(march.every((o) => o.order_date >= "2026-03-01" && o.order_date <= "2026-03-31")).toBe(true);

      const deli = ordersOf(await callTool(alice.token, "list_orders", { customer: "blue bay", limit: 50 }));
      expect(deli.length).toBeGreaterThan(0);
      expect(deli.every((o) => o.customer === "Blue Bay Deli")).toBe(true);

      const saffron = ordersOf(await callTool(alice.token, "list_orders", { product: "saffron" }));
      expect(saffron).toHaveLength(1); // the product sold only once

      // Wildcards in the text match literally, not as patterns.
      const percent = await callTool(alice.token, "list_orders", { customer: "%" });
      expect(ordersOf(percent)).toEqual([]);
      expect(percent.result?.content[0]?.text).toContain("No orders match");
    });

    it("refuses a made-up cursor and a backwards date range with a recoverable error", async () => {
      const bad = await callTool(alice.token, "list_orders", { cursor: "not-a-cursor" });
      expect(bad.result?.isError).toBe(true);
      expect(bad.result?.content[0]?.text).toContain("next_cursor");

      const backwards = await callTool(alice.token, "list_orders", { from: "2026-06-01", to: "2026-01-01" });
      expect(backwards.result?.isError).toBe(true);
    });

    it("keeps the first page small for the model's context", async () => {
      const reply = await callTool(alice.token, "list_orders", {});
      expect(ordersOf(reply)).toHaveLength(20);
      expect(JSON.stringify(reply.result).length).toBeLessThan(8_000);
      expect(reply.result?.content[0]?.text).toContain("cursor");
    });
  });

  describe("get_sales_summary", () => {
    it("gives totals that match the spreadsheet, grouped by month", async () => {
      const reply = await callTool(alice.token, "get_sales_summary", { group_by: "month" });
      const sc = reply.result?.structuredContent as { totals: Row; groups: Row[]; truncated: boolean };
      expect(sc.totals).toMatchObject({ orders: 167, revenue: 25172.4 });
      expect(sc.groups).toHaveLength(12);
      expect(sc.truncated).toBe(false);
      expect(sc.groups.at(-1)).toMatchObject({ month: "2026-11" });
    });

    it("keeps only the latest months, or the top products and customers, within the limit", async () => {
      const months = await callTool(alice.token, "get_sales_summary", { group_by: "month", limit: 3 });
      const m = months.result?.structuredContent as { groups: Row[]; truncated: boolean };
      expect(m.groups.map((g) => g.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
      expect(m.truncated).toBe(true);
      expect(months.result?.content[0]?.text).toContain("latest 3 only");

      const products = await callTool(alice.token, "get_sales_summary", { group_by: "product", limit: 5 });
      const p = products.result?.structuredContent as { groups: Row[]; truncated: boolean };
      expect(p.groups).toHaveLength(5);
      expect(p.truncated).toBe(true);
      const revenues = p.groups.map((g) => g.revenue as number);
      expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);

      const customers = await callTool(alice.token, "get_sales_summary", {
        group_by: "customer",
        from: "2026-01-01",
        to: "2026-03-31",
      });
      expect(customers.result?.isError).toBeFalsy();
      expect(customers.result?.content[0]?.text).toContain("(2026-01-01 to 2026-03-31)");
    });

    it("says so when a period has no orders", async () => {
      const reply = await callTool(alice.token, "get_sales_summary", { group_by: "month", from: "2030-01-01" });
      expect(reply.result?.structuredContent?.totals).toBeNull();
      expect(reply.result?.content[0]?.text).toContain("No orders");
    });
  });

  describe("tenant isolation", () => {
    it("shows Bob no orders and no summary of Alice's", async () => {
      const orders = await callTool(bob.token, "list_orders", { limit: 50 });
      expect(orders.result?.structuredContent?.orders).toEqual([]);
      expect(orders.result?.content[0]?.text).toContain("no sales data yet");

      // Alice's cursor was made for her: Bob's call with it is refused, with
      // a recoverable error that names nothing of hers (book 18.12, rule 4).
      const alicePage = await callTool(alice.token, "list_orders", { limit: 1 });
      const cursor = alicePage.result?.structuredContent?.next_cursor as string;
      const withHerCursor = await callTool(bob.token, "list_orders", { cursor });
      expect(withHerCursor.result?.isError).toBe(true);
      expect(withHerCursor.result?.structuredContent).toBeUndefined();
      expect(withHerCursor.result?.content[0]?.text).toContain("different connection");

      const summary = await callTool(bob.token, "get_sales_summary", { group_by: "customer" });
      expect(summary.result?.structuredContent?.totals).toBeNull();
      expect(summary.result?.structuredContent?.groups).toEqual([]);
    });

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

  // Runs last: the tests above count the demo company's 167 orders.
  // How many orders a company has, counted as the owner (no RLS), so a test
  // can see exactly what a write did.
  const ordersIn = (orgId: string) =>
    withOwnerDb(async (db) => {
      const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
      return rows[0]!.n;
    });

  describe("create_order", () => {
    type Created = {
      order_no: string;
      order_date: string;
      customer: string;
      lines: { line_no: number; product: string; quantity: number; unit_price: number; amount: number }[];
      total: number;
    };

    it("records the order and its lines, with today's list prices copied onto the lines", async () => {
      const before = await ordersIn(alice.orgId);
      const reply = await callTool(alice.token, "create_order", {
        customer_email: "Orders@BlueBayDeli.com",
        items: [
          { product: "extra virgin olive oil 1l", quantity: 2 },
          { product: "Sparkling Water 12-pack", quantity: 3 },
        ],
      });
      expect(reply.result?.isError, reply.result?.content[0]?.text).toBeFalsy();
      const order = reply.result?.structuredContent as Created;
      expect(order.order_no).toBe("SO-10168");
      expect(order.customer).toBe("Blue Bay Deli");
      expect(order.order_date).toBe(new Date().toISOString().slice(0, 10));
      // Olive oil's list price went from 9.80 to 10.90; the new line gets 10.90.
      expect(order.lines[0]).toEqual({
        line_no: 1, product: "Extra Virgin Olive Oil 1L", quantity: 2, unit_price: 10.9, amount: 21.8,
      });
      expect(order.lines[1]).toMatchObject({ line_no: 2, product: "Sparkling Water 12-pack", quantity: 3 });
      expect(order.total).toBeCloseTo(order.lines[0]!.amount + order.lines[1]!.amount, 2);
      expect(await ordersIn(alice.orgId)).toBe(before + 1);

      // It shows up first in list_orders, with the same total.
      const newest = await callTool(alice.token, "list_orders", { limit: 1, customer: "blue bay" });
      expect((newest.result?.structuredContent?.orders as { order_no: string; total: number }[])[0]).toMatchObject({
        order_no: "SO-10168",
        total: order.total,
      });

      // The next order gets the next number.
      const second = await callTool(alice.token, "create_order", {
        customer_email: "orders@bluebaydeli.com",
        order_date: "2026-11-30",
        items: [{ product: "Saffron 1g", quantity: 1 }],
      });
      expect((second.result?.structuredContent as Created).order_no).toBe("SO-10169");
    });

    it("refuses an unknown customer or product with a recoverable error, saving nothing", async () => {
      const before = await ordersIn(alice.orgId);
      const noCustomer = await callTool(alice.token, "create_order", {
        customer_email: "nobody@example.com",
        items: [{ product: "Saffron 1g", quantity: 1 }],
      });
      expect(noCustomer.result?.isError).toBe(true);
      expect(noCustomer.result?.content[0]?.text).toContain("No customer with the email nobody@example.com");

      const noProduct = await callTool(alice.token, "create_order", {
        customer_email: "orders@bluebaydeli.com",
        items: [
          { product: "Saffron 1g", quantity: 1 },
          { product: "Gold Bars", quantity: 1 },
        ],
      });
      expect(noProduct.result?.isError).toBe(true);
      expect(noProduct.result?.content[0]?.text).toContain("'Gold Bars'");
      expect(noProduct.result?.content[0]?.text).toContain("slow_moving_products");
      expect(await ordersIn(alice.orgId)).toBe(before);
    });

    it("validates every input strictly", async () => {
      const good = { customer_email: "orders@bluebaydeli.com", items: [{ product: "Saffron 1g", quantity: 1 }] };
      const cases: [Record<string, unknown>, string][] = [
        [{ ...good, customer_email: "not-an-email" }, "customer_email"],
        [{ ...good, items: [] }, "at least one line"],
        [{ ...good, items: [{ product: "Saffron 1g", quantity: 0 }] }, "at least 1"],
        [{ ...good, items: [{ product: "Saffron 1g", quantity: 2.5 }] }, "whole number"],
        [{ ...good, items: [{ product: "Saffron 1g", quantity: 10_001 }] }, "at most 10000"],
        [{ ...good, items: [{ product: "Saffron 1g", quantity: 1 }, { product: "saffron 1g", quantity: 2 }] }, "only once"],
        [{ ...good, order_date: "2026-02-30" }, "order_date"],
        [{ ...good, order_date: "2999-01-01" }, "in the future"],
        [{ ...good, items: [{ product: "Saffron 1g", quantity: 1, unit_price: 0.01 }] }, ""],
      ];
      const before = await ordersIn(alice.orgId);
      for (const [args, message] of cases) {
        const reply = await callTool(alice.token, "create_order", args);
        if (message) {
          expect(reply.result?.isError, JSON.stringify(args)).toBe(true);
          expect(reply.result?.content[0]?.text, JSON.stringify(args)).toContain(message);
        } else if (!reply.result?.isError) {
          // An extra unit_price is ignored, never used: the price is the list price.
          const line = (reply.result?.structuredContent as Created).lines[0]!;
          expect(line.unit_price).not.toBe(0.01);
        }
      }
      expect(await ordersIn(alice.orgId)).toBeLessThanOrEqual(before + 1);
    });

    it("treats another company's customer exactly like an unknown one", async () => {
      const reply = await callTool(bob.token, "create_order", {
        customer_email: "orders@bluebaydeli.com",
        items: [{ product: "Saffron 1g", quantity: 1 }],
      });
      expect(reply.result?.isError).toBe(true);
      const unknown = await callTool(bob.token, "create_order", {
        customer_email: "nobody@example.com",
        items: [{ product: "Saffron 1g", quantity: 1 }],
      });
      const shape = (r: ToolReply, email: string) => r.result?.content[0]?.text.replace(email, "<email>");
      expect(shape(reply, "orders@bluebaydeli.com")).toBe(shape(unknown, "nobody@example.com"));
      expect(await ordersIn(bob.orgId)).toBe(0);
    });

    it("rolls the whole transaction back when anything fails half-way", async () => {
      const before = await ordersIn(alice.orgId);
      await expect(
        forTenant(alice, async (db) => {
          await db.query(
            `INSERT INTO orders (org_id, order_no, customer_id, order_date)
             SELECT org_id, 'SO-ROLLBACK', customer_id, DATE '2026-11-30' FROM customers WHERE org_id = $1 LIMIT 1`,
            [alice.orgId],
          );
          throw new Error("something failed after the order row was written");
        }),
      ).rejects.toThrow("something failed");
      expect(await ordersIn(alice.orgId)).toBe(before);
    });
  });

  // Step 9: the OrderForm widget's whole flow, as the host relays it. The
  // form opens with open_order_form; pressing Submit makes exactly the
  // create_order call below (widgets/src/order-form.tsx), sent by the host
  // to /mcp with the user's token, like any call from the model.
  describe("open_order_form", () => {
    it("offers the company's customers and products, sorted, at list prices", async () => {
      const reply = await callTool(alice.token, "open_order_form", {});
      expect(reply.result?.isError).toBeFalsy();
      const form = reply.result?.structuredContent as {
        customers: { name: string; email: string; city: string }[];
        products: { name: string; list_price: number }[];
        truncated: { customers: boolean; products: boolean };
      };
      expect(form.customers.length).toBeGreaterThan(0);
      expect(form.products.length).toBeGreaterThan(0);
      expect(form.truncated).toEqual({ customers: false, products: false });
      expect(form.customers.map((c) => c.name)).toEqual([...form.customers.map((c) => c.name)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
      for (const p of form.products) expect(typeof p.list_price).toBe("number");
      // The text says nothing is recorded yet, for the model and for apps
      // without widgets.
      expect(reply.result?.content[0]?.text).toContain("recorded only then");
    });

    it("records an order from the form's own choices, as the widget's Submit does", async () => {
      const opened = await callTool(alice.token, "open_order_form", {});
      const form = opened.result?.structuredContent as {
        customers: { email: string }[];
        products: { name: string; list_price: number }[];
      };
      const before = await ordersIn(alice.orgId);
      const [first, second] = form.products;
      const submitted = await callTool(alice.token, "create_order", {
        customer_email: form.customers[0]!.email,
        order_date: new Date().toISOString().slice(0, 10),
        items: [
          { product: first!.name, quantity: 2 },
          { product: second!.name, quantity: 1 },
        ],
      });
      expect(submitted.result?.isError).toBeFalsy();
      const order = submitted.result?.structuredContent as { order_no: string; total: number };
      // The form's estimate (list price x quantity) is what the server charged.
      expect(order.total).toBeCloseTo(first!.list_price * 2 + second!.list_price, 2);
      expect(await ordersIn(alice.orgId)).toBe(before + 1);
    });

    it("gives an empty company an honest empty form", async () => {
      const reply = await callTool(bob.token, "open_order_form", {});
      expect(reply.result?.structuredContent).toMatchObject({ customers: [], products: [] });
      expect(reply.result?.content[0]?.text).toContain("nothing to order yet");
    });
  });
});
