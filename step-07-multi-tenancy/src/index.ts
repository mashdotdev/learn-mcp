import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { type AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { type Auth, createAuth, ORG_CLAIM } from "./auth";
import { COMPARISONS, compareDesigns, comparisonHelp } from "./compare";
import { forTenant } from "./db";
import { listCompanyMembers } from "./members";
import { renderPage } from "./pages";
import { createOrder, decodeCursor, listOrders } from "./orders";
import {
  answerQuestion,
  companyHasOrders,
  QUESTIONS,
  questionHelp,
  questionTitle,
  SUMMARY_GROUPS,
  salesSummary,
} from "./questions";
import { describeSchema, TABLES } from "./schema-info";
import { resolveTenant, type TenantContext, tenantAuthExtra, tenantFrom } from "./tenant";

// Read-only tools only read, and only from the caller's own company.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

// Said whenever a company has no sales rows, so the model explains why instead
// of reporting zero sales as if they were real.
const NO_SALES_DATA =
  "This company has no sales data yet. Tell the user that whoever runs this Stockroom server can load the demo sales data into their company with `npm run db:seed`.";

// A cell in a result row: what the queries return, made JSON-safe.
const cell = z.union([z.string(), z.number(), z.null(), z.array(z.string())]);
const resultRow = z.record(z.string(), cell);

// "- key: value, key: value" lines: the short text summary next to the
// structured rows.
function formatRows(rows: Record<string, unknown>[]): string {
  return rows
    .map(
      (row) =>
        "- " +
        Object.entries(row)
          .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(" | ") : String(value)}`)
          .join(", "),
    )
    .join("\n");
}

// A recoverable error: isError tells the client the call failed, and the text
// tells the model what went wrong and what to try next.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Wraps every tool handler. It does two jobs:
//
// 1. Writes one log line per tool call (book lesson 18.12, rule 6): the
//    company, the person, the request, the tool, the outcome and how long it
//    took. Never the inputs, the results, SQL or a token: logs are read by
//    people and systems that must not see one company's data.
//    Outcomes: "ok", "refused" (the tool answered with a recoverable error,
//    such as a 403 or a bad date range) and "failed" (it threw).
//
// 2. Turns an unexpected failure (a database that can't be reached, a query
//    that breaks) into a safe, recoverable error instead of a thrown one. The
//    SDK would otherwise send the raw exception message to the model, which
//    it can't act on and which may expose internal details. For a failure,
//    the log line adds only the error's name, Postgres code and constraint,
//    never its message or detail, which can quote row values ("Key (org_id,
//    email)=(..., ...) already exists", lesson 19.10).
function safely<Args extends unknown[], Result extends object>(
  tool: string,
  ctx: TenantContext,
  handler: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | ReturnType<typeof toolError>> {
  return async (...args) => {
    const started = Date.now();
    const line = (outcome: "ok" | "refused" | "failed", extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        event: "tool_call",
        orgId: ctx.orgId,
        userId: ctx.userId,
        requestId: ctx.requestId,
        tool,
        outcome,
        durationMs: Date.now() - started,
        ...extra,
      });
    try {
      const result = await handler(...args);
      console.log(line("isError" in result && result.isError === true ? "refused" : "ok"));
      return result;
    } catch (err) {
      const e = err as { name?: string; code?: string; constraint?: string };
      console.error(line("failed", { error: e.name ?? "Error", code: e.code ?? null, constraint: e.constraint ?? null }));
      return toolError(
        `${tool} failed because of a temporary server problem, not a problem with your input. Try once more, and if it fails again, tell the user the Stockroom data service is unavailable.`,
      );
    }
  };
}

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so nothing about one caller is kept for the next.
function createServer({ authInfo }: { authInfo?: AuthInfo }): McpServer {
  // The request's tenant context (src/tenant.ts): the company and user from
  // the verified token, the role read from the membership table on this very
  // request, and the company's tier. Every handler below closes over it and
  // takes the company from here, never from its arguments.
  const ctx = tenantFrom(authInfo);
  const server = new McpServer({ name: "learn-mcp-step-07", version: "0.7.0" });

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company with their name, email, role (admin or member) and when they joined. Only company admins may use it; for anyone else it returns a permission error. Use when an admin asks who is in their company or who has which role.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string(),
            joinedAt: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    safely("list_company_members", ctx, async () => {
      // The role was read from the membership table on this request, so a
      // demoted admin loses this tool on their very next call.
      if (ctx.role !== "admin") {
        return toolError(
          `Forbidden (403): only company admins can list members, and your role is '${ctx.role}'. Tell the user to ask an admin of their company.`,
        );
      }
      const members = await listCompanyMembers(env.AUTH_DB, ctx.orgId);
      const lines = members.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
      return {
        content: [
          {
            type: "text",
            text: `${members.length} member(s):\n${lines.join("\n")}`,
          },
        ],
        structuredContent: { members },
      };
    }),
  );

  // --- Sales data on Neon: three read-only tools ----------------------------
  // None of them accepts SQL. The model chooses from fixed options (a table, a
  // named question, a named comparison) and may pass dates and a limit, which
  // reach the database only as query parameters. The company is always
  // ctx.orgId from the verified token.

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the company's sales data is organized: the tables (categories, customers, products, orders, order_items), what each one holds, their columns and types, primary keys, foreign keys, unique rules and checks, and how many rows the user's company has in each. Use when the user asks what data exists, how the tables relate, what a key or constraint means, or to explain the database design. Pass table to describe just one. To get actual sales figures, use answer_business_question instead.",
      inputSchema: z.object({
        table: z
          .enum(TABLES, {
            error: `table must be one of: ${TABLES.join(", ")}. Omit it to describe all tables.`,
          })
          .optional()
          .describe("Describe only this table. Omit to describe all five."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            purpose: z.string(),
            rowsInYourCompany: z.number(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(
              z.object({
                columns: z.array(z.string()),
                references: z.string(),
                referencedColumns: z.array(z.string()),
              }),
            ),
            unique: z.array(z.array(z.string())),
            checks: z.array(z.string()),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    safely("describe_schema", ctx, async ({ table }) => {
      const tables = await forTenant(ctx, (db) => describeSchema(db, ctx.orgId, table), { readOnly: true });
      const text = tables
        .map((t) => {
          const fks = t.foreignKeys
            .map((f) => `(${f.columns.join(", ")}) -> ${f.references}(${f.referencedColumns.join(", ")})`)
            .join("; ");
          return [
            `${t.table}: ${t.purpose} Your company has ${t.rowsInYourCompany} row(s).`,
            `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}`,
            `  primary key: (${t.primaryKey.join(", ")})`,
            fks ? `  foreign keys: ${fks}` : "  foreign keys: none",
          ].join("\n");
        })
        .join("\n");
      const empty = tables.every((t) => t.rowsInYourCompany === 0) ? `\n\n${NO_SALES_DATA}` : "";
      return {
        content: [
          {
            type: "text",
            text: `${text}\n\nEvery key starts with org_id, the company, so rows can only reference rows of the same company.${empty}`,
          },
        ],
        structuredContent: { tables },
      };
    }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description: `Answer one of ten fixed business questions about the user's company's sales, from its normalized sales tables. Use whenever the user asks about revenue, best or worst sellers, customers, categories, cities, order sizes, price changes, lapsed customers or busy weekdays. Pick the closest question; it can't run anything else, so if none fits, say which questions are available. Optionally limit to a date range (from/to, inclusive) and the number of rows. The questions:\n${questionHelp}`,
      inputSchema: z.object({
        question: z
          .enum(QUESTIONS, {
            error: `question must be one of: ${QUESTIONS.join(", ")}.`,
          })
          .describe("Which question to answer."),
        from: z.iso
          .date({ error: "from must be a date like '2026-01-01'." })
          .optional()
          .describe("Only count orders on or after this date, YYYY-MM-DD. Omit for the start of the data."),
        to: z.iso
          .date({ error: "to must be a date like '2026-06-30'." })
          .optional()
          .describe("Only count orders on or before this date, YYYY-MM-DD. Omit for the end of the data."),
        limit: z
          .number({ error: "limit must be a number from 1 to 25." })
          .int({ error: "limit must be a whole number from 1 to 25." })
          .min(1, { error: "limit must be at least 1." })
          .max(25, { error: "limit can be at most 25." })
          .default(10)
          .describe(
            "How many rows to return for ranked questions (top_*, revenue_by_*, price_changes, lapsed_customers, slow_moving_products), from 1 to 25. Defaults to 10. Ignored by the others.",
          ),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTIONS),
        title: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: z.array(resultRow),
      }),
      annotations: READ_ONLY,
    },
    safely("answer_business_question", ctx, async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them, or omit one.`);
      }
      const { rows, hasOrders } = await forTenant(ctx, async (db) => {
        const rows = await answerQuestion(db, question, { orgId: ctx.orgId, from, to, limit });
        return { rows, hasOrders: rows.length > 0 || (await companyHasOrders(db, ctx.orgId)) };
      }, { readOnly: true });
      const title = questionTitle(question);
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "end"})` : "";
      const text = !hasOrders
        ? NO_SALES_DATA
        : rows.length === 0
          ? `${title}${period}: no orders match. Try a wider date range.`
          : `${title}${period}:\n${formatRows(rows)}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { question, title, from: from ?? null, to: to ?? null, rows },
      };
    }),
  );

  // --- Production data tools (step 6): pages and summaries ------------------
  // Both keep their replies small on purpose: a page of at most 50 orders, or
  // at most 25 groups plus one totals row. The model asks for more only if it
  // needs it, instead of receiving a whole table.

  // Date filters shared by the step 6 tools.
  const fromDate = z.iso
    .date({ error: "from must be a date like '2026-01-01'." })
    .optional()
    .describe("Only orders on or after this date, YYYY-MM-DD. Omit for no lower bound.");
  const toDate = z.iso
    .date({ error: "to must be a date like '2026-06-30'." })
    .optional()
    .describe("Only orders on or before this date, YYYY-MM-DD. Omit for no upper bound.");

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the user's company's individual orders, newest first, one page at a time: order number, date, customer, city, number of lines, units and order total. Use when the user wants to see, find or browse specific orders, e.g. 'orders from Blue Bay Deli in March' or 'recent orders with olive oil'. Filter by date range, customer (part of the name or email) and product (part of the name). If next_cursor is not null there are more orders: call again with the same filters and cursor set to next_cursor, but only if the user needs more. For totals or rankings use get_sales_summary instead of paging through everything.",
      inputSchema: z.object({
        from: fromDate,
        to: toDate,
        customer: z
          .string()
          .trim()
          .min(1, { error: "customer can't be empty. Omit it to include all customers." })
          .max(100, { error: "customer can be at most 100 characters." })
          .optional()
          .describe("Only orders from customers whose name or email contains this text (case-insensitive)."),
        product: z
          .string()
          .trim()
          .min(1, { error: "product can't be empty. Omit it to include all products." })
          .max(100, { error: "product can be at most 100 characters." })
          .optional()
          .describe("Only orders with at least one line for a product whose name contains this text (case-insensitive)."),
        limit: z
          .number({ error: "limit must be a number from 1 to 50." })
          .int({ error: "limit must be a whole number from 1 to 50." })
          .min(1, { error: "limit must be at least 1." })
          .max(50, { error: "limit can be at most 50." })
          .default(20)
          .describe("Orders per page, 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .max(300, { error: "cursor is too long. Pass next_cursor exactly as returned." })
          .optional()
          .describe("next_cursor from the previous page, unchanged. Omit for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_no: z.string(),
            order_date: z.string(),
            customer: z.string(),
            city: z.string(),
            lines: z.number(),
            units: z.number(),
            total: z.number(),
          }),
        ),
        next_cursor: z.string().nullable(),
      }),
      annotations: READ_ONLY,
    },
    safely("list_orders", ctx, async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them, or omit one.`);
      }
      let after: { d: string; id: number } | undefined;
      if (cursor !== undefined) {
        const decoded = decodeCursor(ctx, cursor);
        if (!decoded.ok) {
          return toolError(
            decoded.reason === "not_yours"
              ? "This cursor was made for a different connection, so it can't be used here. Omit cursor to start again from the newest order."
              : "cursor isn't a valid next_cursor. Pass next_cursor exactly as the previous page returned it, or omit cursor to start from the newest order.",
          );
        }
        after = decoded.position;
      }
      const { orders, nextCursor, hasOrders } = await forTenant(ctx, async (db) => {
        const page = await listOrders(db, ctx, { from, to, customer, product }, limit, after);
        return { ...page, hasOrders: page.orders.length > 0 || (await companyHasOrders(db, ctx.orgId)) };
      }, { readOnly: true });
      const lines = orders.map(
        (o) =>
          `- ${o.order_no} ${o.order_date} ${o.customer} (${o.city}): ${o.lines} line(s), ${o.units} unit(s), ${o.total.toFixed(2)}`,
      );
      const text = !hasOrders
        ? NO_SALES_DATA
        : orders.length === 0
          ? after
            ? "No more orders: that was the last page."
            : "No orders match these filters. Try a wider date range or a shorter customer or product text."
          : [
              `${orders.length} order(s), newest first:`,
              ...lines,
              nextCursor
                ? `More orders match. For the next page, call list_orders again with the same filters and cursor "${nextCursor}".`
                : "That is the last page.",
            ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { orders, next_cursor: nextCursor },
      };
    }),
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Summarize the user's company's sales for a period: overall totals (orders, revenue, average, smallest and largest order) plus revenue and orders grouped by month, product or customer. Use for questions like 'how did we do this quarter', 'sales by month', 'which products or customers bring in the most'. group_by=month gives the latest months in the range, oldest first; product and customer give the highest revenue first. For individual orders use list_orders; for other analyses (categories, cities, price changes, lapsed customers, weekdays) use answer_business_question.",
      inputSchema: z.object({
        group_by: z
          .enum(SUMMARY_GROUPS, { error: `group_by must be one of: ${SUMMARY_GROUPS.join(", ")}.` })
          .describe("Group revenue by month, product or customer."),
        from: fromDate,
        to: toDate,
        limit: z
          .number({ error: "limit must be a number from 1 to 25." })
          .int({ error: "limit must be a whole number from 1 to 25." })
          .min(1, { error: "limit must be at least 1." })
          .max(25, { error: "limit can be at most 25." })
          .default(12)
          .describe("At most this many groups (months, products or customers), 1 to 25. Defaults to 12."),
      }),
      outputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS),
        from: z.string().nullable(),
        to: z.string().nullable(),
        totals: resultRow.nullable(),
        groups: z.array(resultRow),
        truncated: z.boolean(),
      }),
      annotations: READ_ONLY,
    },
    safely("get_sales_summary", ctx, async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them, or omit one.`);
      }
      const { summary, hasOrders } = await forTenant(ctx, async (db) => {
        const summary = await salesSummary(db, group_by, { orgId: ctx.orgId, from, to, limit });
        return { summary, hasOrders: summary.totals !== null || (await companyHasOrders(db, ctx.orgId)) };
      }, { readOnly: true });
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "end"})` : "";
      const t = summary.totals;
      const text = !hasOrders
        ? NO_SALES_DATA
        : !t
          ? `No orders${period}. Try a wider date range.`
          : [
              `Sales${period}: ${t.orders} orders, revenue ${t.revenue}, average order ${t.average_order_value} (smallest ${t.smallest_order}, largest ${t.largest_order}).`,
              `By ${group_by}${summary.truncated ? ` (${group_by === "month" ? "latest" : "top"} ${summary.groups.length} only; raise limit or narrow the dates for more)` : ""}:`,
              formatRows(summary.groups),
            ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { group_by, from: from ?? null, to: to ?? null, ...summary },
      };
    }),
  );

  // --- The first write tool ---------------------------------------------------
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for an existing customer of the user's company: the customer's email, the order date (defaults to today) and 1 to 20 lines of product name and quantity. Each line's price is the product's current list price, set by the server; prices can't be chosen. Returns the new order number, lines and total. Only call this when the user has clearly asked to record an order, and confirm the customer, products and quantities with them first: each call creates a new order, so calling twice records it twice. It can't create customers or products, or change or delete orders.",
      inputSchema: z.object({
        customer_email: z
          .email({ error: "customer_email must be an email address like orders@example.com." })
          .max(254, { error: "customer_email can be at most 254 characters." })
          .describe("The email of an existing customer of the user's company."),
        order_date: z.iso
          .date({ error: "order_date must be a date like '2026-11-30'." })
          .optional()
          .describe("The order date, YYYY-MM-DD, not in the future. Omit for today (UTC)."),
        items: z
          .array(
            z.object({
              product: z
                .string()
                .trim()
                .min(1, { error: "Each item needs a product name." })
                .max(100, { error: "A product name can be at most 100 characters." })
                .describe("The product's exact name (case doesn't matter)."),
              quantity: z
                .number({ error: "quantity must be a number from 1 to 10000." })
                .int({ error: "quantity must be a whole number from 1 to 10000." })
                .min(1, { error: "quantity must be at least 1." })
                .max(10_000, { error: "quantity can be at most 10000." })
                .describe("How many units, 1 to 10000."),
            }),
          )
          .min(1, { error: "items needs at least one line." })
          .max(20, { error: "items can have at most 20 lines." })
          .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
            error: "Each product may appear only once in items. Add the quantities together into one line.",
          })
          .describe("The order lines, each product at most once."),
      }),
      outputSchema: z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(
          z.object({
            line_no: z.number(),
            product: z.string(),
            quantity: z.number(),
            unit_price: z.number(),
            amount: z.number(),
          }),
        ),
        total: z.number(),
      }),
      annotations: {
        // It writes, so hosts should ask before running it.
        readOnlyHint: false,
        // It only adds a new order; nothing existing is changed or removed.
        destructiveHint: false,
        // Calling it twice creates two orders.
        idempotentHint: false,
        // It only touches this server's own database.
        openWorldHint: false,
      },
    },
    safely("create_order", ctx, async ({ customer_email, order_date, items }) => {
      const today = new Date().toISOString().slice(0, 10);
      const orderDate = order_date ?? today;
      if (orderDate > today) {
        return toolError(`order_date (${orderDate}) is in the future. Use today (${today}) or an earlier date.`);
      }
      if (orderDate < "2000-01-01") {
        return toolError(`order_date (${orderDate}) is before 2000. Check the date with the user.`);
      }
      let result;
      try {
        // One transaction for the lookups, the order and all its lines.
        result = await forTenant(ctx, (db) =>
          createOrder(db, ctx.orgId, { customerEmail: customer_email.toLowerCase(), orderDate, items }),
        );
      } catch (err) {
        // A rule in the database refused the write (a check, a unique key or
        // a foreign key: Postgres codes 23xxx). Name the rule, never the row
        // values in the error's detail. The whole order was rolled back.
        const code = (err as { code?: unknown }).code;
        if (typeof code === "string" && code.startsWith("23")) {
          const rule = (err as { constraint?: string }).constraint ?? "a data rule";
          return toolError(
            `The database refused this order (${rule}), so nothing was saved. Check the customer, products, quantities and date with the user and try again.`,
          );
        }
        throw err;
      }
      if (!result.ok) return toolError(result.reason);
      const o = result.order;
      const lines = o.lines.map(
        (l) => `- ${l.line_no}. ${l.product}: ${l.quantity} x ${l.unit_price.toFixed(2)} = ${l.amount.toFixed(2)}`,
      );
      return {
        content: [
          {
            type: "text",
            text: [
              `Created order ${o.order_no} for ${o.customer} (${o.city}) on ${o.order_date}:`,
              ...lines,
              `Total: ${o.total.toFixed(2)}`,
            ].join("\n"),
          },
        ],
        structuredContent: o,
      };
    }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare spreadsheet and normalized designs",
      description: `Answer one question twice, once from the original flat sales spreadsheet (staging.flat_sales: the demo company's export, the same sample for everyone) and once from the user's company's normalized tables, then list the differences and the data anomalies (update, insert, delete, 1NF) that explain them. Use when the user asks why the database was normalized, why the spreadsheet gave wrong or inconsistent answers (such as a customer with two cities), or to compare the old and new design. Not for ordinary sales questions: use answer_business_question for those. The comparisons:\n${comparisonHelp}`,
      inputSchema: z.object({
        comparison: z
          .enum(COMPARISONS, {
            error: `comparison must be one of: ${COMPARISONS.join(", ")}.`,
          })
          .describe("Which question to compare."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISONS),
        title: z.string(),
        flat: z.array(resultRow),
        normalized: z.array(resultRow),
        differences: z.array(z.string()),
        anomalies: z.array(z.string()),
      }),
      annotations: READ_ONLY,
    },
    safely("compare_designs", ctx, async ({ comparison }) => {
      const { result, hasOrders } = await forTenant(ctx, async (db) => ({
        result: await compareDesigns(db, ctx.orgId, comparison),
        hasOrders: await companyHasOrders(db, ctx.orgId),
      }), { readOnly: true });
      const text = [
        `${result.title}: flat spreadsheet vs your company's normalized tables.`,
        "Differences:",
        ...(result.differences.length > 0 ? result.differences.map((d) => `- ${d}`) : ["- none"]),
        "Anomalies:",
        ...result.anomalies.map((a) => `- ${a}`),
        ...(hasOrders ? [] : ["", `The normalized side is empty. ${NO_SALES_DATA}`]),
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: result };
    }),
  );

  return server;
}

// Created once, when the Worker starts. It holds only the factory, never a
// server instance or anything about a request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// The auth server, created on the first request and then reused. Not at
// startup, because Better Auth reads D1 when it starts, and Workers allow I/O
// only inside a request. Like the MCP handler it keeps nothing about a
// request in memory: users, sessions and tokens all live in D1.
let auth: Auth | undefined;
const getAuth = () => (auth ??= createAuth(env));

// The protected resource that access tokens must be issued for (their aud).
const MCP_RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;

// A 403 in the shape MCP clients expect: a JSON-RPC error with a message
// that tells the user what to do. The token is valid, so asking for a new
// one (a 401) wouldn't help.
function forbidden(message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32001, message }, id: null },
    { status: 403 },
  );
}

// The /mcp gate. requireMcpAuth checks the bearer token's signature (against
// our JWKS, in-process), issuer, audience (it must be MCP_RESOURCE) and
// expiry. With no token, or a bad one, it answers 401 with
// WWW-Authenticate: Bearer resource_metadata="<host>/.well-known/oauth-protected-resource",
// which is how Claude and ChatGPT find out where to sign in.
// Created on first use, for the same reason as getAuth.
let mcpGate: ((request: Request) => Promise<Response>) | undefined;
const getMcpGate = () =>
  (mcpGate ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      // Resolve the tenant context once for this request (src/tenant.ts):
      // the user and company from the verified token, membership and the
      // current role from D1, so removing or demoting someone takes effect
      // on their next call. The only place a company is chosen.
      const resolved = await resolveTenant(env.AUTH_DB, { userId: claims.sub, orgId: claims[ORG_CLAIM] });
      if (!resolved.ok) {
        // The token itself was valid, so the refusal is logged (never the
        // token): a removed member who keeps calling is worth seeing.
        console.log(
          JSON.stringify({
            event: "mcp_refused",
            reason: resolved.reason,
            orgId: typeof claims[ORG_CLAIM] === "string" ? claims[ORG_CLAIM] : null,
            userId: typeof claims.sub === "string" ? claims.sub : null,
          }),
        );
        return forbidden(
          resolved.reason === "no_company"
            ? "This connection has no company. Disconnect the Stockroom connector and connect again."
            : resolved.reason === "not_member"
              ? "You are no longer a member of the company this connection was made for. Disconnect the Stockroom connector and connect again with a company you belong to."
              : "Your company isn't set up on this Stockroom server yet. Tell the user to ask whoever runs the server to finish setting up their company.",
        );
      }
      const ctx = resolved.ctx;
      // Hand the verified identity to the MCP server. It reaches
      // createServer as ctx.authInfo; nothing from the request body can set it.
      return handler.fetch(request, {
        authInfo: {
          token: request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "",
          clientId: typeof claims.azp === "string" ? claims.azp : "",
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(MCP_RESOURCE),
          extra: tenantAuthExtra(ctx),
        },
      });
    },
    { resource: MCP_RESOURCE },
  ));

// Wrapped in an object with fetch(): exporting the handler directly would make
// Wrangler treat it as a WorkerEntrypoint class.
export default {
  fetch: (request, env, ctx) => {
    const { pathname } = new URL(request.url);
    // Better Auth's endpoints, plus the discovery documents MCP clients read:
    // /.well-known/oauth-protected-resource (served by the mcp() plugin) and
    // /.well-known/oauth-authorization-server/api/auth (the issuer's metadata).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }
    // The sign-in, choose-company and consent pages.
    const page = renderPage(pathname);
    if (page) return page;
    // Every MCP request needs a valid token, except a browser's CORS
    // preflight (OPTIONS), which can't carry one and runs no MCP method.
    if (pathname === "/mcp" && request.method !== "OPTIONS") {
      return getMcpGate()(request);
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
