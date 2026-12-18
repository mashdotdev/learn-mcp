// THE TOOL MATRIX (step 18): every tool, the same four questions.
//
// The other test files go deep on one area each. This one goes wide, so no
// tool can be left out and every tool behaves the same way at the edges:
//   1. Coverage: the table below names exactly the tools tools/list shows. A
//      new tool fails here until it has a row.
//   2. Bad input: one argument outside its schema gives a recoverable tool
//      error (isError) that names the field, never a crash or a protocol
//      error, so the model can correct itself.
//   3. Role: a member gets a clear 403-style error from every admin-only tool,
//      even with a token that holds every scope (the scope check and the role
//      check are separate; test/scopes.test.ts covers the scope side).
//   4. Smoke: with a company's demo data, a valid call answers without a
//      server failure and with structured content that matches its output
//      schema (the SDK turns a mismatch into "Output validation error").
//      Tools whose valid call starts long-running work (an import, a report
//      Workflow) or needs a second person are covered in the file named in
//      `deep` instead, to keep this one fast and free of side effects.
// Questions 1 to 3 need no database; question 4 uses your step-20-dev branch.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { callMethod, callTool, type ToolReply } from "./mcp";
import { type Connection, connectNewUser, joinCompany, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";

// A customer and a product in the demo data (src/demo-data.ts).
const CUSTOMER = "orders@bluebaydeli.com";
const ITEM = { product: "Saffron 1g", quantity: 1 };

interface Row {
  // Only company admins may call it.
  adminOnly: boolean;
  // Arguments that pass the input schema.
  valid: Record<string, unknown>;
  // One argument outside the schema, and the field the error must name. Null
  // for a tool with no inputs: there is nothing to get wrong.
  invalid: { args: Record<string, unknown>; field: string } | null;
  // "ok": the smoke call must succeed. "refused": it must answer with a
  // recoverable error (nothing to show yet, such as no import). Or the test
  // file that covers the valid call instead.
  smoke: "ok" | "refused" | { deep: string };
}

const MATRIX: Record<string, Row> = {
  // The company and its people.
  list_my_companies: { adminOnly: false, valid: {}, invalid: null, smoke: "ok" },
  list_company_members: { adminOnly: true, valid: {}, invalid: null, smoke: "ok" },
  get_company_settings: { adminOnly: false, valid: {}, invalid: null, smoke: "ok" },
  update_company_settings: {
    adminOnly: true,
    // A company's first settings must name all three (the tool says so).
    valid: { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 5000 },
    invalid: { args: { fiscal_year_start_month: 13 }, field: "fiscal_year_start_month" },
    smoke: "ok",
  },
  update_company_playbook: {
    adminOnly: true,
    // Likewise a company's first playbook.
    valid: {
      monthly_revenue_target: 25000,
      product_terms: ["Saffron: minimum order 2 grams"],
      sign_off_steps: ["Discounts over 10%: approved by the sales manager"],
    },
    invalid: { args: { monthly_revenue_target: -5 }, field: "monthly_revenue_target" },
    smoke: "ok",
  },
  invite_member: { adminOnly: true, valid: { email: "new-hire@example.com" }, invalid: { args: { email: "not-an-email" }, field: "email" }, smoke: "ok" },
  remove_member: {
    adminOnly: true,
    valid: { email: "nobody@example.com" },
    invalid: { args: { email: "not-an-email" }, field: "email" },
    smoke: { deep: "test/confirmations.test.ts" },
  },
  // Sales data.
  describe_schema: { adminOnly: false, valid: {}, invalid: { args: { table: "passwords" }, field: "table" }, smoke: "ok" },
  answer_business_question: {
    adminOnly: false,
    valid: { question: "monthly_revenue" },
    invalid: { args: { question: "drop_tables" }, field: "question" },
    smoke: "ok",
  },
  list_orders: { adminOnly: false, valid: { limit: 5 }, invalid: { args: { limit: 51 }, field: "limit" }, smoke: "ok" },
  get_sales_summary: { adminOnly: false, valid: { group_by: "month" }, invalid: { args: { group_by: "planet" }, field: "group_by" }, smoke: "ok" },
  // Orders and the draft (the draft lives in the user's Durable Object).
  open_order_form: { adminOnly: false, valid: {}, invalid: null, smoke: "ok" },
  create_order: {
    adminOnly: false,
    valid: { customer_email: CUSTOMER, items: [ITEM] },
    invalid: { args: { customer_email: CUSTOMER, items: [{ ...ITEM, quantity: 0 }] }, field: "quantity" },
    smoke: "ok",
  },
  add_to_draft: { adminOnly: false, valid: { items: [ITEM] }, invalid: { args: { items: [{ product: "", quantity: 1 }] }, field: "product" }, smoke: "ok" },
  view_draft: { adminOnly: false, valid: {}, invalid: null, smoke: "ok" },
  clear_draft: { adminOnly: false, valid: {}, invalid: null, smoke: "ok" },
  submit_draft: {
    adminOnly: false,
    valid: {},
    invalid: { args: { order_date: "30/11/2026" }, field: "order_date" },
    smoke: { deep: "test/draft-tools.test.ts" },
  },
  // Bulk imports (a Queue).
  bulk_import_orders: {
    adminOnly: true,
    valid: { csv: "order_no,order_date,customer_email,product,quantity,unit_price\n" },
    invalid: { args: { csv: "" }, field: "csv" },
    smoke: { deep: "test/imports.test.ts" },
  },
  // Step 20: payment. The valid call talks to Stripe, so it is covered with a
  // fake Stripe client in test/billing.test.ts.
  upgrade_plan: {
    adminOnly: true,
    valid: { plan: "team" },
    invalid: { args: { plan: "platinum" }, field: "plan" },
    smoke: { deep: "test/billing.test.ts" },
  },
  get_import_status: { adminOnly: false, valid: {}, invalid: { args: { import_id: "42" }, field: "import_id" }, smoke: "ok" },
  // Step 20: the plan and this month's usage. No arguments to get wrong.
  get_my_plan: { adminOnly: false, valid: {}, invalid: null, smoke: "ok" },
  // Sales reports (a Workflow, and an MCP task).
  start_sales_report: {
    adminOnly: false,
    valid: {},
    invalid: { args: { last_month: "2026-13" }, field: "last_month" },
    smoke: { deep: "test/reports.test.ts" },
  },
  generate_sales_report: {
    adminOnly: false,
    valid: {},
    invalid: { args: { months: 99 }, field: "months" },
    smoke: { deep: "test/report-tasks.test.ts" },
  },
  get_report_status: { adminOnly: false, valid: {}, invalid: { args: { run_id: "latest" }, field: "run_id" }, smoke: "ok" },
  get_report_details: {
    adminOnly: false,
    valid: { run_id: "00000000-0000-4000-8000-000000000000" },
    invalid: { args: { run_id: "latest" }, field: "run_id" },
    smoke: "refused",
  },
  approve_report: {
    adminOnly: true,
    valid: { run_id: "00000000-0000-4000-8000-000000000000" },
    invalid: { args: { run_id: "latest" }, field: "run_id" },
    smoke: { deep: "test/reports.test.ts" },
  },
  // Search by meaning (pgvector; the tests use the test embedder).
  search_sales_policy: {
    adminOnly: false,
    valid: { question: "Can I give a new customer 15% off?" },
    invalid: { args: { question: "hi" }, field: "question" },
    smoke: "ok",
  },
  find_products: { adminOnly: false, valid: { looking_for: "spice for rice dishes" }, invalid: { args: { looking_for: "ab" }, field: "looking_for" }, smoke: "ok" },
  add_policy_document: {
    adminOnly: true,
    valid: { document: "matrix-test", title: "Matrix test", text: "1. A rule." },
    invalid: { args: { document: "Bad Name!", title: "t", text: "1. A rule." }, field: "document" },
    smoke: { deep: "test/policy-search.test.ts" },
  },
  // Events.
  list_recent_events: { adminOnly: false, valid: {}, invalid: { args: { limit: 0 }, field: "limit" }, smoke: "ok" },
};

const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? "";
// What safely() (src/index.ts) answers when a handler throws.
const SERVER_PROBLEM = "temporary server problem";

describe("the tool matrix: coverage, bad input and roles", () => {
  let admin: Connection;
  let member: Connection;

  beforeAll(async () => {
    admin = await connectNewUser("Matrix Admin");
    // A user whose role in their company is member, with every scope, so
    // only the role check can refuse them.
    member = await connectNewUser("Matrix Member");
    await setRole(member, "member");
  });

  it("has a row for every tool tools/list shows, and none for a tool that is gone", async () => {
    const { result } = await callMethod<{ tools: { name: string }[] }>(admin.token, "tools/list");
    expect(Object.keys(MATRIX).sort()).toEqual(result!.tools.map((t) => t.name).sort());
  });

  for (const [tool, row] of Object.entries(MATRIX)) {
    if (!row.invalid) continue;
    const { args, field } = row.invalid;
    it(`${tool}: a bad ${field} is a recoverable error that names it`, async () => {
      const reply = await callTool(admin.token, tool, args, undefined, { confirm: false });
      // A tool result the model can read and act on, not a JSON-RPC error.
      expect(reply.error, tool).toBeUndefined();
      expect(reply.result?.isError, tool).toBe(true);
      expect(textOf(reply), tool).toContain("Input validation error");
      expect(textOf(reply), tool).toContain(field);
      expect(textOf(reply), tool).not.toContain(SERVER_PROBLEM);
    });
  }

  for (const [tool, row] of Object.entries(MATRIX)) {
    if (!row.adminOnly) continue;
    it(`${tool}: refuses a member with a 403-style error that says what to do`, async () => {
      const reply = await callTool(member.token, tool, row.valid);
      expect(reply.error, tool).toBeUndefined();
      expect(reply.result?.isError, tool).toBe(true);
      expect(textOf(reply), tool).toContain("Forbidden (403)");
      expect(textOf(reply), tool).toContain("ask an admin");
    });
  }
});

describe.skipIf(!env.DATABASE_URL)("the tool matrix: every tool answers a valid call", () => {
  let admin: Connection;
  let member: Connection;
  const made: string[] = [];

  beforeAll(async () => {
    admin = await connectNewUser("Matrix Smoke Admin");
    made.push(admin.orgId);
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await copyDemoData(db, admin.orgId);
      await db.query("COMMIT");
    });
    // A member of the same company, for the tools any member may use.
    member = await joinCompany(await connectNewUser("Matrix Smoke Member"), admin, "member");
  });

  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const table of ["event_outbox", "audit_log", "company_playbook", "company_settings", "orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [made]);
      }
    });
  });

  for (const [tool, row] of Object.entries(MATRIX)) {
    if (typeof row.smoke === "object") {
      it.skip(`${tool}: valid call covered in ${row.smoke.deep}`, () => {});
      continue;
    }
    const expected = row.smoke;
    // Admin tools as the admin; every other tool as the member, which also
    // proves no admin check slipped onto a tool every member may use.
    const who = () => (row.adminOnly ? admin : member);
    it(`${tool}: answers a valid call (${expected}) without a server failure`, async () => {
      const reply = await callTool(who().token, tool, row.valid);
      expect(reply.error, tool).toBeUndefined();
      const text = textOf(reply);
      expect(text, tool).not.toContain(SERVER_PROBLEM);
      expect(text, tool).not.toContain("Output validation error");
      if (expected === "ok") {
        expect(reply.result?.isError, `${tool}: ${text}`).toBeFalsy();
        expect(reply.result?.structuredContent, tool).toBeDefined();
      } else {
        expect(reply.result?.isError, `${tool}: ${text}`).toBe(true);
      }
    });
  }
});
