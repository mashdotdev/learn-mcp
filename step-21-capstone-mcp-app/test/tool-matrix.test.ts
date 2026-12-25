// THE TOOL MATRIX: every tool, the same four questions.
//
// The other test files go deep on one area each. This one goes wide, so no
// tool can be left out and every tool behaves the same way at the edges:
//   1. Coverage: the table below names exactly the tools tools/list shows. A
//      new tool fails here until it has a row.
//   2. Bad input: one argument outside its schema gives a recoverable tool
//      error (isError) that names the field, never a crash or a protocol
//      error, so the model can correct itself.
//   3. Role: staff get a clear 403-style error from every manager-only tool,
//      even with a token that holds every scope (the scope check and the role
//      check are separate; test/scopes.test.ts covers the scope side).
//   4. Smoke: a valid call answers without a server failure and with
//      structured content that matches its output schema (the SDK turns a
//      mismatch into "Output validation error"). Tools whose valid call needs
//      a second person or Stripe are covered in the file named in `deep`.
// Questions 1 to 3 need no database; question 4 uses the staging branch.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callMethod, callTool, type ToolReply } from "./mcp";
import { type Connection, connectNewUser, joinCompany, setRole } from "./oauth";
import { deleteCompanyRows, seedCompany } from "./inventory-db";

interface Row {
  // Only company managers may call it.
  managerOnly: boolean;
  // Arguments that pass the input schema.
  valid: Record<string, unknown>;
  // One argument outside the schema, and the field the error must name. Null
  // for a tool with no inputs: there is nothing to get wrong.
  invalid: { args: Record<string, unknown>; field: string } | null;
  // "ok": the smoke call must succeed. "refused": it must answer with a
  // recoverable error. Or the test file that covers the valid call instead.
  smoke: "ok" | "refused" | { deep: string };
}

const MATRIX: Record<string, Row> = {
  // The company and its people.
  list_my_companies: { managerOnly: false, valid: {}, invalid: null, smoke: "ok" },
  list_company_members: { managerOnly: false, valid: {}, invalid: null, smoke: "ok" },
  get_company_settings: { managerOnly: false, valid: {}, invalid: null, smoke: "ok" },
  update_company_settings: {
    managerOnly: true,
    // A company's first settings must name the currency (the tool says so).
    // (The approval limit is saved on the approval page: test/approval-page.test.ts.)
    valid: { currency: "USD", default_lead_time_days: 7 },
    invalid: { args: { default_lead_time_days: 400 }, field: "default_lead_time_days" },
    smoke: "ok",
  },
  invite_member: { managerOnly: true, valid: { email: "new-hire@example.com" }, invalid: { args: { email: "not-an-email" }, field: "email" }, smoke: "ok" },
  remove_member: {
    managerOnly: true,
    valid: { email: "nobody@example.com" },
    invalid: { args: { email: "not-an-email" }, field: "email" },
    smoke: { deep: "test/confirmations.test.ts" },
  },
  // Billing. The valid upgrade talks to Stripe, so it is covered with a fake
  // Stripe client in test/billing.test.ts.
  upgrade_plan: {
    managerOnly: true,
    valid: { plan: "team" },
    invalid: { args: { plan: "platinum" }, field: "plan" },
    smoke: { deep: "test/billing.test.ts" },
  },
  // The plan and this month's usage.
  get_my_plan: { managerOnly: false, valid: {}, invalid: null, smoke: "ok" },

  // Inventory. The smoke calls run in this order against a company seeded
  // with Harbor Hardware (db/seed/sample-companies.ts): PO-0002 and PO-0004
  // are sent, PO-0003 awaits approval.
  list_stock: { managerOnly: false, valid: { low_only: true }, invalid: { args: { limit: 0 }, field: "limit" }, smoke: "ok" },
  get_product: { managerOnly: false, valid: { sku: "hh-scr-35" }, invalid: { args: { sku: "bad sku!" }, field: "sku" }, smoke: "ok" },
  list_suppliers: { managerOnly: false, valid: {}, invalid: { args: { limit: 99 }, field: "limit" }, smoke: "ok" },
  list_purchase_orders: { managerOnly: false, valid: { open_only: true }, invalid: { args: { status: "lost" }, field: "status" }, smoke: "ok" },
  get_purchase_order: { managerOnly: false, valid: { po_number: "PO-0001" }, invalid: { args: { po_number: "ABC" }, field: "po_number" }, smoke: "ok" },
  get_inventory_dashboard: { managerOnly: false, valid: {}, invalid: null, smoke: "ok" },
  open_reorder_form: { managerOnly: false, valid: { supplier: "coastal fasteners ltd" }, invalid: { args: { skus: ["HH-SCR-35", "HH-SCR-35"] }, field: "skus" }, smoke: "ok" },
  record_stock_movement: {
    managerOnly: false,
    valid: { sku: "HH-BLT-M10", reason: "sale", quantity: 1, request_id: "matrix-sale-0001" },
    invalid: { args: { sku: "HH-BLT-M10", reason: "stolen", quantity: 1, request_id: "matrix-bad-0001" }, field: "reason" },
    smoke: "ok",
  },
  create_purchase_order: {
    managerOnly: false,
    valid: { supplier: "coastal fasteners ltd", lines: [{ sku: "HH-BLT-M10", quantity: 6 }], request_id: "matrix-po-0001" },
    invalid: { args: { supplier: "Coastal Fasteners Ltd", lines: [], request_id: "matrix-bad-0002" }, field: "lines" },
    smoke: "ok",
  },
  receive_delivery: {
    managerOnly: false,
    valid: { po_number: "4", request_id: "matrix-recv-0001" },
    invalid: { args: { po_number: "PO-0004", request_id: "short" }, field: "request_id" },
    smoke: "ok",
  },
  approve_purchase_order: {
    managerOnly: true,
    valid: { po_number: "PO-0003", decision: "approve" },
    invalid: { args: { po_number: "PO-0003", decision: "maybe" }, field: "decision" },
    // It only returns a link: the approval page decides (test/approval-page.test.ts).
    smoke: "refused",
  },
  cancel_purchase_order: { managerOnly: true, valid: { po_number: "PO-0002" }, invalid: { args: { po_number: "nope" }, field: "po_number" }, smoke: "ok" },
  add_product: {
    managerOnly: true,
    valid: { sku: "HH-MTX-1", name: "Matrix test product", reorder_point: 2, reorder_qty: 5 },
    invalid: { args: { sku: "HH-MTX-2", name: "" }, field: "name" },
    smoke: "ok",
  },
  update_product: { managerOnly: true, valid: { sku: "HH-SCR-35", reorder_point: 25 }, invalid: { args: { sku: "HH-SCR-35", reorder_qty: 0 }, field: "reorder_qty" }, smoke: "ok" },
  add_supplier: {
    managerOnly: true,
    valid: { name: "Matrix Supplies", lead_time_days: 3 },
    invalid: { args: { name: "Matrix Supplies", email: "not-an-email" }, field: "email" },
    smoke: "ok",
  },
  update_supplier: {
    managerOnly: true,
    valid: { name: "Ridge Tools Co", lead_time_days: 9 },
    invalid: { args: { name: "Ridge Tools Co", lead_time_days: 500 }, field: "lead_time_days" },
    smoke: "ok",
  },
  set_supplier_price: {
    managerOnly: true,
    valid: { supplier: "Ridge Tools Co", sku: "HH-TMS-5", unit_cost: 4.8, min_order_qty: 6 },
    invalid: { args: { supplier: "Ridge Tools Co", sku: "HH-TMS-5", unit_cost: -1 }, field: "unit_cost" },
    smoke: "ok",
  },

  // Prompt 6: imports and the weekly reorder review (the Skills extra).
  import_csv: {
    managerOnly: true,
    valid: { kind: "price_list", supplier: "Ridge Tools Co", csv: "sku,unit_cost\nHH-HAM-16,12.40", request_id: "matrix-import-0001" },
    invalid: { args: { kind: "inventory", csv: "sku,counted\nHH-SCR-35,1", request_id: "matrix-bad-0003" }, field: "kind" },
    smoke: "ok",
  },
  update_company_playbook: {
    managerOnly: true,
    valid: { weekly_budget: 1500, reorder_rules: ["Fasteners: order whole boxes of 100"], approvers: ["Over 1000: the owner"] },
    invalid: { args: { weekly_budget: -5 }, field: "weekly_budget" },
    smoke: "ok",
  },
  get_reorder_review_guide: { managerOnly: false, valid: {}, invalid: null, smoke: "ok" },
};

const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? "";
// What safely() (src/index.ts) answers when a handler throws.
const SERVER_PROBLEM = "temporary server problem";

describe("the tool matrix: coverage, bad input and roles", () => {
  let manager: Connection;
  let staff: Connection;

  beforeAll(async () => {
    manager = await connectNewUser("Matrix Manager");
    // A user whose role in their company is staff, with every scope, so only
    // the role check can refuse them.
    staff = await connectNewUser("Matrix Staff");
    await setRole(staff, "staff");
  });

  it("has a row for every tool tools/list shows, and none for a tool that is gone", async () => {
    const { result } = await callMethod<{ tools: { name: string }[] }>(manager.token, "tools/list");
    expect(Object.keys(MATRIX).sort()).toEqual(result!.tools.map((t) => t.name).sort());
  });

  for (const [tool, row] of Object.entries(MATRIX)) {
    if (!row.invalid) continue;
    const { args, field } = row.invalid;
    it(`${tool}: a bad ${field} is a recoverable error that names it`, async () => {
      const reply = await callTool(manager.token, tool, args, undefined, { confirm: false });
      // A tool result the model can read and act on, not a JSON-RPC error.
      expect(reply.error, tool).toBeUndefined();
      expect(reply.result?.isError, tool).toBe(true);
      expect(textOf(reply), tool).toContain("Input validation error");
      expect(textOf(reply), tool).toContain(field);
      expect(textOf(reply), tool).not.toContain(SERVER_PROBLEM);
    });
  }

  for (const [tool, row] of Object.entries(MATRIX)) {
    if (!row.managerOnly) continue;
    it(`${tool}: refuses staff with a 403-style error that says what to do`, async () => {
      const reply = await callTool(staff.token, tool, row.valid);
      expect(reply.error, tool).toBeUndefined();
      expect(reply.result?.isError, tool).toBe(true);
      expect(textOf(reply), tool).toContain("Forbidden (403)");
      expect(textOf(reply), tool).toContain("ask a manager");
    });
  }
});

describe.skipIf(!env.DATABASE_URL)("the tool matrix: every tool answers a valid call", () => {
  let manager: Connection;
  let staff: Connection;
  const made: string[] = [];

  beforeAll(async () => {
    manager = await connectNewUser("Matrix Smoke Manager");
    made.push(manager.orgId);
    // Staff in the same company, for the tools everyone may use.
    staff = await joinCompany(await connectNewUser("Matrix Smoke Staff"), manager, "staff");
    // Products, suppliers and orders for the inventory tools to act on.
    await seedCompany(manager.orgId, "harbor");
  });

  afterAll(async () => {
    await deleteCompanyRows(made);
  });

  for (const [tool, row] of Object.entries(MATRIX)) {
    if (typeof row.smoke === "object") {
      it.skip(`${tool}: valid call covered in ${row.smoke.deep}`, () => {});
      continue;
    }
    const expected = row.smoke;
    // Manager tools as the manager; every other tool as staff, which also
    // proves no manager check slipped onto a tool everyone may use.
    const who = () => (row.managerOnly ? manager : staff);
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
