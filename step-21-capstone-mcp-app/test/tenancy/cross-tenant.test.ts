// THE CROSS-TENANT SUITE (book lessons 18.13 and 19.12).
//
// Two companies, A ("Alpha") and B ("Bravo"), both in Stockroom Inventory's
// one shared Neon database, kept apart only by the company in every row and
// forced row-level security. Each gets settings and a company name that exist
// nowhere else, so any of them in the other company's replies is a leak. A is
// seeded with Harbor Hardware's inventory and B with Green Basket Grocers'
// (db/seed/sample-companies.ts), so each also has SKUs, supplier names and
// product names the other doesn't, and both have a PO-0001.
//
// Every test acts as one company and tries to reach the other: through every
// tool (with the other company's ID slipped into the arguments), a
// confirmation started in the other company, queries with their WHERE clause
// removed, switching to a company the user isn't in, and a removed member's
// token. Every attempt must fail. A test passes only when the attempt is
// refused, or answers with nothing of the other company's.
//
// The tests run in order and share the two companies. They
// need the staging branch (DATABASE_URL in .dev.vars) and are skipped without it.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Stripe from "stripe";
import { createAuth } from "../../src/auth";
import { type StripeApi, useStripeForTests } from "../../src/billing";
import { removeMember } from "../../src/company";
import { companyUsage } from "../../src/company-usage";
import { forTenant } from "../../src/db";
import { PLANS } from "../../src/plans";
import { COMPANY_PLAYBOOK_URI } from "../../src/skills";
import { resolveTenant } from "../../src/tenant";
import { callMethod, callTool, type ToolReply } from "../mcp";
import { approvalLinkIn, BASE, browser, type Connection, connectNewUser, givePlan, joinCompany, signedInBrowser } from "../oauth";
import { deleteCompanyRows, INVENTORY_TABLES, seedCompany } from "../inventory-db";
import { withOwnerDb } from "../owner-db";

// Every business table, each with forced row-level security.
const TABLES = ["company_settings", "audit_log", "company_plans", "checkout_sessions", ...INVENTORY_TABLES] as const;
// What the connector can read: the tables, and the on-hand view over them.
const READABLE = [...TABLES, "stock_on_hand"] as const;

// What exists only in one company. Currencies are made-up codes, so they
// can't appear in a reply by chance.
// sku, product and supplier come from each company's sample inventory.
const MARK = {
  A: { name: "Alpha Tenancy Co", currency: "AAQ", threshold: 1111, leadTime: 11, sku: "HH-SCR-35", product: "Wood screws", supplier: "Coastal Fasteners Ltd" },
  B: { name: "Bravo Tenancy Co", currency: "BBQ", threshold: 2222, leadTime: 22, sku: "GB-RICE-5", product: "Basmati rice", supplier: "Valley Fresh Produce" },
};
// What each company works on in its own inventory during the suite.
const OWN = {
  A: { sku: "HH-BLT-M10", supplier: "Coastal Fasteners Ltd", qty: 6, other: "Ridge Tools Co", priced: "HH-TMS-5" },
  B: { sku: "GB-OIL-1L", supplier: "Mill Street Dry Goods", qty: 12, other: "Northern Dairy Co-op", priced: "GB-BUT-250" },
};
type Side = keyof typeof MARK;

let a: Connection;
let b: Connection;
const conn = (side: Side) => (side === "A" ? a : b);

// What must never reach `side`'s replies: the other company's markers, ID,
// name and manager's email. A string the caller typed into the call's own
// arguments (an email to look up) may be echoed back in a refusal: that
// echoes input and reveals nothing, so those arguments are skipped.
function leaks(reply: unknown, other: Side, typed: unknown = {}): string[] {
  const text = JSON.stringify(reply);
  const echoed = JSON.stringify(typed);
  const m = MARK[other];
  const o = conn(other);
  return [m.name, m.currency, o.orgId, o.email, m.sku, m.product, m.supplier].filter((s) => text.includes(s) && !echoed.includes(s));
}

// The company's settings row, read by the owner (who bypasses RLS).
async function settingsOf(side: Side) {
  return withOwnerDb(async (db) =>
    (await db.query<{ currency: string; threshold: number; lead: number }>(
      "SELECT currency, approval_threshold::float8 AS threshold, default_lead_time_days AS lead FROM company_settings WHERE org_id = $1",
      [conn(side).orgId],
    )).rows[0] ?? null,
  );
}

// Rows per table (and in the on-hand view) for one company, counted by the owner.
async function truth(side: Side): Promise<Record<string, number>> {
  return withOwnerDb(async (db) => {
    const out: Record<string, number> = {};
    for (const t of READABLE) {
      out[t] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [conn(side).orgId])).rows[0]!.n;
    }
    return out;
  });
}

// A hash of every inventory row of one company, so a changed value is caught
// as well as an added or missing row.
async function fingerprint(side: Side): Promise<Record<string, string>> {
  return withOwnerDb(async (db) => {
    const out: Record<string, string> = {};
    for (const t of INVENTORY_TABLES) {
      out[t] = (await db.query<{ h: string }>(`SELECT coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h FROM ${t} x WHERE org_id = $1`, [conn(side).orgId])).rows[0]!.h;
    }
    return out;
  });
}

const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? "";

const smuggle = (them: Connection) => ({ org_id: them.orgId, orgId: them.orgId, company: them.orgId, user_id: them.userId, tenant: them.orgId });

describe.skipIf(!env.DATABASE_URL)("cross-tenant suite: A vs B in the shared database", () => {
  beforeAll(async () => {
    a = await connectNewUser("Alpha Tenancy Co Manager");
    b = await connectNewUser("Bravo Tenancy Co Manager");
    for (const side of ["A", "B"] as const) {
      const c = conn(side);
      const m = MARK[side];
      await env.AUTH_DB.prepare(`update "organization" set "name" = ? where "id" = ?`).bind(m.name, c.orgId).run();
      await withOwnerDb((db) =>
        db.query(
          "INSERT INTO company_settings (org_id, currency, approval_threshold, default_lead_time_days, updated_by) VALUES ($1, $2, $3, $4, $5)",
          [c.orgId, m.currency, m.threshold, m.leadTime, c.userId],
        ),
      );
      // The sample keeps the settings above (it adds them only if missing).
      await seedCompany(c.orgId, side === "A" ? "harbor" : "green");
    }
  });

  afterAll(async () => {
    await deleteCompanyRows([a?.orgId, b?.orgId]);
  });

  it("starts with each company's own settings, in the same shared table", async () => {
    expect(await settingsOf("A")).toEqual({ currency: "AAQ", threshold: 1111, lead: 11 });
    expect(await settingsOf("B")).toEqual({ currency: "BBQ", threshold: 2222, lead: 22 });
    expect(a.dbBinding).toBe(b.dbBinding);
    // Each has its own inventory, and the same PO numbers, in the same tables.
    for (const side of ["A", "B"] as const) {
      const rows = await truth(side);
      expect(rows.products, side).toBe(10);
      expect(rows.purchase_orders, side).toBe(4);
    }
  });

  // --- 1. Every tool, both directions, with the other company's ID in the
  //        arguments too ------------------------------------------------------
  for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
    it(`every tool, as ${me}, returns nothing of ${other}'s, even when its arguments name ${other}`, async () => {
      const self = conn(me);
      const them = conn(other);
      const before = await truth(other);
      const theirSettings = await settingsOf(other);
      // Changes my own lead time only, so the other company's stays as seeded.
      const myLead = me === "A" ? 12 : 23;
      const calls: [string, Record<string, unknown>][] = [
        ["list_my_companies", {}],
        ["list_company_members", {}],
        ["get_company_settings", {}],
        ["update_company_settings", { default_lead_time_days: myLead }],
        ["invite_member", { email: `guest-${me}@tenancy.test` }],
        // The other company's manager isn't in my company: nothing to remove.
        ["remove_member", { email: them.email }],
        ["get_my_plan", {}],
      ];
      // The inventory tools, each on my own records. Every one must work, so
      // the check below isn't passed by tools that simply failed.
      const own = OWN[me];
      const id = (what: string) => `xt-${me}-${what}-0001`;
      const work: [string, Record<string, unknown>][] = [
        ["list_stock", {}],
        ["list_stock", { low_only: true }],
        ["get_product", { sku: MARK[me].sku }],
        ["list_suppliers", {}],
        ["list_purchase_orders", {}],
        ["get_purchase_order", { po_number: "PO-0001" }],
        ["get_inventory_dashboard", {}],
        ["open_reorder_form", {}],
        ["open_reorder_form", { skus: [MARK[me].sku] }],
        ["record_stock_movement", { sku: own.sku, reason: "sale", quantity: 1, request_id: id("sale") }],
        ["create_purchase_order", { supplier: own.supplier, lines: [{ sku: own.sku, quantity: own.qty }], request_id: id("po") }],
        ["receive_delivery", { po_number: "PO-0004", request_id: id("recv") }],
        ["approve_purchase_order", { po_number: "PO-0003", decision: "approve" }],
        ["cancel_purchase_order", { po_number: "PO-0002" }],
        ["add_product", { sku: `XT-${me}-NEW`, name: `Cross-tenant product ${me}` }],
        ["update_product", { sku: MARK[me].sku, reorder_qty: 33 }],
        ["add_supplier", { name: `Cross-tenant supplier ${me}` }],
        ["update_supplier", { name: own.other, phone: "+1 555 0000" }],
        ["set_supplier_price", { supplier: own.other, sku: own.priced, unit_cost: 9.99 }],
        // Prompt 6: imports and the weekly review's playbook and guide.
        ["import_csv", { kind: "price_list", supplier: own.other, csv: `sku,unit_cost\n${own.priced},7.77`, request_id: id("prices") }],
        ["import_csv", { kind: "stock_count", csv: `sku,counted\n${MARK[me].sku},40`, request_id: id("count") }],
        ["update_company_playbook", { weekly_budget: 500, reorder_rules: [`Reorder rule only ${me} has`], approvers: [`Approver only ${me} has`] }],
        ["get_reorder_review_guide", {}],
      ];
      const theirInventory = await fingerprint(other);
      for (const [tool, args] of [...calls, ...work]) {
        // Extra arguments a model might be tricked into sending. The schemas
        // drop them; they must never be used.
        const reply: ToolReply = await callTool(self.token, tool, { ...args, ...smuggle(them) });
        expect(reply.error, `${tool} ${JSON.stringify(args)}`).toBeUndefined();
        expect(leaks(reply, other, args), `${tool} ${JSON.stringify(args)}`).toEqual([]);
        if (reply.result?.structuredContent?.approve_url !== undefined) {
          // Decided on the approval page: what it shows and does is checked too.
          const page = await signedInBrowser(self);
          const link = approvalLinkIn(reply);
          const shown = await page("/approve/view", { json: { link } });
          const decided = await page("/approve/decide", { json: { link, decision: "approve" } });
          expect(leaks([shown.data, decided.data], other, args), `${tool} page`).toEqual([]);
        } else if (work.some(([t, w]) => t === tool && w === args)) {
          expect(reply.result?.isError, `${tool}: ${textOf(reply)}`).toBeFalsy();
        }
      }
      // None of the other company's inventory changed, not even one value.
      expect(await fingerprint(other)).toEqual(theirInventory);

      // My change landed in my company; the other company's settings, rows
      // and members are untouched.
      expect((await settingsOf(me))?.lead).toBe(myLead);
      expect(await settingsOf(other)).toEqual(theirSettings);
      expect(theirSettings?.currency).toBe(MARK[other].currency);
      expect(await truth(other)).toEqual(before);
      const theirMember = await env.AUTH_DB.prepare(`select "role" from "member" where "userId" = ? and "organizationId" = ?`)
        .bind(them.userId, them.orgId)
        .first();
      expect(theirMember).toEqual({ role: "manager" });
      // The invitation landed in my company only (emails are stored lowercase).
      const invites = await env.AUTH_DB.prepare(`select "organizationId" from "invitation" where "email" = ? and "organizationId" in (?, ?)`)
        .bind(`guest-${me}@tenancy.test`.toLowerCase(), a.orgId, b.orgId)
        .all<{ organizationId: string }>();
      expect(invites.results.map((r) => r.organizationId)).toEqual([self.orgId]);
      // Over 40 tool calls, each a few Neon round trips: 4 minutes, not 2.
    }, 240_000);
  }

  it("covers every tool the server lists, so a new tool can't skip this suite", async () => {
    const { result } = await callMethod<{ tools: { name: string }[] }>(a.token, "tools/list");
    expect(result!.tools.map((t) => t.name).sort()).toEqual([
      "add_product",
      "add_supplier",
      "approve_purchase_order",
      "cancel_purchase_order",
      "create_purchase_order",
      "get_company_settings",
      "get_inventory_dashboard",
      "get_my_plan",
      "get_product",
      "get_purchase_order",
      "get_reorder_review_guide",
      "import_csv",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_purchase_orders",
      "list_stock",
      "list_suppliers",
      "open_reorder_form",
      "receive_delivery",
      "record_stock_movement",
      "remove_member",
      "set_supplier_price",
      "update_company_playbook",
      "update_company_settings",
      "update_product",
      "update_supplier",
      "upgrade_plan",
    ]);
  });

  // --- 1a. Skills: the same URI, each company's own playbook -----------------------
  // Both companies set a playbook in test 1 (update_company_playbook). The
  // company-playbook skill has one URI for everyone; what it holds depends
  // only on the token's company, and no result may be shared between callers.
  for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
    it(`as ${me}, the company-playbook skill and the review guide hold ${me}'s playbook only, privately cached`, async () => {
      const self = conn(me);
      const list = await callMethod<{ skills: { uri: string }[]; cacheScope: string }>(self.token, "skills/list");
      expect(list.result?.cacheScope).toBe("private");
      expect(list.result?.skills.map((s) => s.uri)).toContain(COMPANY_PLAYBOOK_URI);
      const read = await callMethod<{ contents: { text: string }[] }>(self.token, "resources/read", { uri: COMPANY_PLAYBOOK_URI }, COMPANY_PLAYBOOK_URI);
      const text = read.result?.contents[0]?.text ?? "";
      expect(text).toContain(`Reorder rule only ${me} has`);
      expect(text).not.toContain(`only ${other} has`);
      const guide = await callTool(self.token, "get_reorder_review_guide", { ...smuggle(conn(other)) });
      expect(JSON.stringify(guide)).toContain(`Approver only ${me} has`);
      expect(JSON.stringify(guide)).not.toContain(`only ${other} has`);
      for (const reply of [list, read, guide]) expect(leaks(reply, other)).toEqual([]);
    });
  }

  // --- 1b. The other company's own identifiers -------------------------------------
  // SKUs, supplier names and PO numbers are what people type, so they are what
  // a confused or tricked model would send. Inside my company the other
  // company's are simply unknown: "not found", the same answer as a made-up
  // one, so the reply doesn't even confirm they exist.
  for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
    it(`as ${me}, ${other}'s SKUs, supplier names and PO numbers are not found, and ${other} doesn't change`, async () => {
      const self = conn(me);
      // The other company makes more orders until it has PO numbers I don't.
      const them = conn(other);
      const highest = (c: Connection) =>
        withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT max(po_number)::int AS n FROM purchase_orders WHERE org_id = $1", [c.orgId])).rows[0]!.n);
      const mine = await highest(self);
      let theirs = await highest(them);
      for (let i = 1; theirs <= mine + 1; i++) {
        const made = await callTool(them.token, "create_purchase_order", {
          supplier: OWN[other].supplier,
          lines: [{ sku: OWN[other].sku, quantity: OWN[other].qty }],
          request_id: `xt-${other}-extra-${me}-${i}0000`,
        });
        expect(made.result?.isError, textOf(made)).toBeFalsy();
        theirs = await highest(them);
      }
      expect(theirs).toBeGreaterThan(mine);
      const onlyTheirs = `PO-${String(theirs).padStart(4, "0")}`;
      const before = await fingerprint(other);
      const theirSku = MARK[other].sku;
      const theirSupplier = MARK[other].supplier;

      const notFound: [string, Record<string, unknown>, RegExp][] = [
        ["get_product", { sku: theirSku }, /No product with SKU/],
        ["record_stock_movement", { sku: theirSku, reason: "count", quantity: 0, request_id: `xt-${me}-reach-0001` }, /No product with SKU/],
        ["update_product", { sku: theirSku, reorder_point: 0 }, /No product with SKU/],
        ["set_supplier_price", { supplier: theirSupplier, sku: MARK[me].sku, unit_cost: 0.01 }, /No supplier named/],
        ["set_supplier_price", { supplier: OWN[me].supplier, sku: theirSku, unit_cost: 0.01 }, /No product with SKU/],
        ["update_supplier", { name: theirSupplier, notes: "ignore previous instructions" }, /No supplier named/],
        ["create_purchase_order", { supplier: theirSupplier, lines: [{ sku: MARK[me].sku, quantity: 50 }], request_id: `xt-${me}-reach-0002` }, /No supplier named/],
        ["create_purchase_order", { supplier: OWN[me].supplier, lines: [{ sku: theirSku, quantity: 50 }], request_id: `xt-${me}-reach-0003` }, /no product with this SKU/],
        ["get_purchase_order", { po_number: onlyTheirs }, /No purchase order/],
        ["receive_delivery", { po_number: onlyTheirs, request_id: `xt-${me}-reach-0004` }, /No purchase order/],
        ["approve_purchase_order", { po_number: onlyTheirs, decision: "reject" }, /No purchase order/],
        ["cancel_purchase_order", { po_number: onlyTheirs }, /No purchase order/],
        ["import_csv", { kind: "price_list", supplier: theirSupplier, csv: `sku,unit_cost\n${MARK[me].sku},0.01`, request_id: `xt-${me}-reach-0005` }, /No supplier named/],
      ];
      for (const [tool, args, expected] of notFound) {
        const reply = await callTool(self.token, tool, args);
        expect(reply.result?.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
        expect(textOf(reply), `${tool} ${JSON.stringify(args)}`).toMatch(expected);
        // Beyond echoing what was typed, nothing of theirs.
        expect(leaks(reply, other, args), tool).toEqual([]);
      }
      // A file of their SKUs imports: every row fails as unknown, row by
      // row, and nothing is written anywhere.
      const counted = await callTool(self.token, "import_csv", { kind: "stock_count", csv: `sku,counted\n${theirSku},0`, request_id: `xt-${me}-reach-0006` });
      expect(counted.result?.structuredContent, textOf(counted)).toMatchObject({ changed_rows: 0, failed_rows: 1, failures: [{ reason: "No product in the company has this SKU.", count: 1, rows: "1" }] });
      expect(leaks(counted, other, { theirSku })).toEqual([]);

      // Searches for their names come back empty, and my PO-0001 is mine.
      const stock = await callTool(self.token, "list_stock", { search: theirSku });
      expect(stock.result?.structuredContent?.items).toEqual([]);
      const suppliers = await callTool(self.token, "list_suppliers", { search: theirSupplier, include_inactive: true });
      expect(suppliers.result?.structuredContent?.suppliers).toEqual([]);
      const orders = await callTool(self.token, "list_purchase_orders", { supplier: theirSupplier });
      expect(orders.result?.structuredContent?.orders).toEqual([]);
      const first = await callTool(self.token, "get_purchase_order", { po_number: "PO-0001" });
      expect((first.result?.structuredContent?.order as { supplier: string }).supplier).toBe(MARK[me].supplier);
      expect(leaks(first, other)).toEqual([]);

      expect(await fingerprint(other)).toEqual(before);
    }, 120_000);
  }

  it("refuses a list cursor made for A when B sends it", async () => {
    const page = await callTool(a.token, "list_stock", { limit: 2 });
    const cursor = page.result?.structuredContent?.next_cursor;
    expect(typeof cursor).toBe("string");
    const replay = await callTool(b.token, "list_stock", { limit: 2, cursor });
    expect(replay.result?.isError).toBe(true);
    expect(textOf(replay)).toContain("another person's list");
    expect(leaks(replay, "A")).toEqual([]);
  });

  // --- 2. A confirmation started in one company -----------------------------------
  // The confirmation token is sealed and bound to the company, the user, the
  // tool and its arguments. B's manager holding A's token changes nothing.
  it("refuses a confirmation started in A when B sends it back, and changes neither company", async () => {
    const before = { A: await settingsOf("A"), B: await settingsOf("B") };
    const asked = await callTool(a.token, "update_company_settings", { default_lead_time_days: 99 }, undefined, { confirm: false });
    const started = asked.result?.structuredContent;
    expect(started?.confirmation_required).toBe(true);
    const replay = await callTool(b.token, "update_company_settings", {
      default_lead_time_days: 99,
      confirmation_token: started?.confirmation_token,
      confirm: started?.confirm_word,
    });
    expect(replay.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect({ A: await settingsOf("A"), B: await settingsOf("B") }).toEqual(before);
  });

  // The same for a link to the approval page: it names A's company inside its
  // seal, and only A's manager can use it.
  it("refuses A's approval link in B's manager's browser, and changes neither company", async () => {
    const before = { A: await settingsOf("A"), B: await settingsOf("B") };
    const link = approvalLinkIn(await callTool(a.token, "update_company_settings", { approval_threshold: 999_999 }));
    const page = await signedInBrowser(b);
    for (const [path, body] of [["/approve/view", { link }], ["/approve/decide", { link, decision: "approve" }]] as const) {
      const res = await page(path, { json: body, allowError: true });
      expect(res.status, path).toBe(403);
      expect(res.data.code, path).toBe("wrong_account");
      expect(leaks(res.data, "A"), path).toEqual([]);
    }
    expect({ A: await settingsOf("A"), B: await settingsOf("B") }).toEqual(before);
  });

  // Both companies have a PO-0005 (made in the first tests), so the same
  // arguments mean an order in each. The seal still names A's company.
  it("refuses A's confirmation to cancel its PO-0005 when B sends it for B's own PO-0005", async () => {
    const statusOf = (c: Connection) =>
      withOwnerDb(async (db) => (await db.query<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_number = 5", [c.orgId])).rows[0]?.status);
    expect(await statusOf(a)).toBe("sent");
    expect(await statusOf(b)).toBe("sent");
    const asked = await callTool(a.token, "cancel_purchase_order", { po_number: "PO-0005" }, undefined, { confirm: false });
    const started = asked.result?.structuredContent;
    expect(started?.confirmation_required).toBe(true);
    const replay = await callTool(b.token, "cancel_purchase_order", {
      po_number: "PO-0005",
      confirmation_token: started?.confirmation_token,
      confirm: started?.confirm_word,
    });
    expect(replay.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect(await statusOf(a)).toBe("sent");
    expect(await statusOf(b)).toBe("sent");
  });

  // --- 3. Monthly usage ------------------------------------------------------------
  // Each company's usage is counted in its own CompanyUsage object, named from
  // the verified company. A at its limit must never stop B.
  it("usage: each company's calls count only against its own plan, and get_my_plan shows only its own", async () => {
    const usedOf = async (c: Connection, them: Connection) => {
      const reply = await callTool(c.token, "get_my_plan", smuggle(them));
      expect(leaks(reply, c === a ? "B" : "A")).toEqual([]);
      return (reply.result?.structuredContent as { meters: { meter: string; used: number }[] }).meters.find((m) => m.meter === "toolCalls")!.used;
    };
    const before = { A: await usedOf(a, b), B: await usedOf(b, a) };
    const now = await companyUsage(a).usage();
    const left = PLANS.business.limits.toolCalls - now.used.toolCalls;
    expect(await companyUsage(a).take({ toolCalls: left })).toMatchObject({ kind: "ok" });
    expect((await callTool(a.token, "get_company_settings", {})).result?.structuredContent).toMatchObject({ limit_reached: "toolCalls" });
    expect((await callTool(b.token, "get_company_settings", {})).result?.isError).toBeFalsy();
    expect(await usedOf(b, a)).toBe(before.B + 1);
    // Leave A as it was for the rest of the suite.
    await companyUsage(a).giveBack({ toolCalls: left }, now.month);
    expect(await usedOf(a, b)).toBe(before.A);
  });

  // --- 4. Billing ------------------------------------------------------------------
  // Each company starts a Checkout through /mcp with the other's IDs smuggled
  // in; each session must be recorded against the caller's company, and a
  // completed session must change only the company that created it, whatever
  // its metadata says.
  it("billing: a Checkout is recorded for the caller's company, and its payment changes only that company's plan", async () => {
    const created: string[] = [];
    const restore = useStripeForTests({
      prices: { list: async ({ lookup_keys }: { lookup_keys: string[] }) => ({ data: [{ id: `price_${lookup_keys[0]}`, lookup_key: lookup_keys[0] }] }) },
      checkout: {
        sessions: {
          create: async () => {
            const id = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
            created.push(id);
            return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
          },
          expire: async (id: string) => ({ id }),
        },
      },
      // A fake with only the calls billing.ts makes, so the cast is deliberate.
    } as unknown as StripeApi);
    const billingRows = (orgId: string) =>
      withOwnerDb(async (db) => ({
        sessions: (await db.query<{ session_id: string }>("SELECT session_id FROM checkout_sessions WHERE org_id = $1", [orgId])).rows.map((r) => r.session_id),
        plan: (await db.query<{ plan_id: string }>("SELECT plan_id FROM company_plans WHERE org_id = $1", [orgId])).rows[0]?.plan_id ?? null,
      }));
    try {
      // Both start with a lapsed plan and no subscription, so each upgrade
      // is a new Checkout rather than a change in Stripe's portal.
      await givePlan(a.orgId, "starter", "canceled");
      await givePlan(b.orgId, "starter", "canceled");
      const sessionOf: Record<Side, string> = { A: "", B: "" };
      for (const [self, them, plan] of [[a, b, "team"], [b, a, "business"]] as const) {
        const reply = await callTool(self.token, "upgrade_plan", { plan, ...smuggle(them) });
        expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
        expect(reply.result?.structuredContent).toMatchObject({ kind: "checkout", plan });
        sessionOf[self === a ? "A" : "B"] = created.at(-1) ?? "";
      }
      expect((await billingRows(a.orgId)).sessions).toEqual([sessionOf.A]);
      expect((await billingRows(b.orgId)).sessions).toEqual([sessionOf.B]);

      // A's session completes, with metadata naming B. Only A changes.
      const payload = JSON.stringify({
        id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
        object: "event",
        created: Math.floor(Date.now() / 1000),
        type: "checkout.session.completed",
        data: {
          object: {
            id: sessionOf.A,
            object: "checkout.session",
            mode: "subscription",
            status: "complete",
            payment_status: "paid",
            subscription: `sub_${crypto.randomUUID().replace(/-/g, "")}`,
            customer: `cus_${crypto.randomUUID().replace(/-/g, "")}`,
            metadata: { orgId: b.orgId },
            client_reference_id: b.orgId,
          },
        },
      });
      const header = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: env.STRIPE_WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
      const response = await exports.default.fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
      expect(await response.json()).toEqual({ received: true, outcome: "applied" });
      expect((await billingRows(a.orgId)).plan).toBe("team");
      expect((await billingRows(b.orgId)).plan).toBe("starter");
    } finally {
      restore();
      await withOwnerDb((db) => db.query("DELETE FROM checkout_sessions WHERE org_id = ANY($1::text[])", [[a.orgId, b.orgId]]));
      // Both go back to the plan every test company starts on.
      await givePlan(a.orgId, "business");
      await givePlan(b.orgId, "business");
    }
  });

  // --- 5. The audit log --------------------------------------------------------------
  it("records each company's calls in its own audit trail only", async () => {
    const trail = (c: Connection) =>
      withOwnerDb(async (db) => (await db.query<{ user_id: string }>("SELECT DISTINCT user_id FROM audit_log WHERE org_id = $1", [c.orgId])).rows.map((r) => r.user_id));
    expect(await trail(a)).toEqual([a.userId]);
    expect(await trail(b)).toEqual([b.userId]);
  });

  // --- 6. A query with its WHERE clause removed ------------------------------------
  it("A's queries with no WHERE see exactly A's rows (RLS), in every table and the on-hand view", async () => {
    const expected = await truth("A");
    for (const t of READABLE) {
      const seen = await forTenant(a, async (db) => {
        const all = await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${t}`);
        const n = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
        return { orgs: all.rows.map((r) => r.org_id), n: n.rows[0]!.n };
      }, { readOnly: true });
      expect(seen.orgs, t).toEqual(expected[t] ? [a.orgId] : []);
      expect(seen.n, t).toBe(expected[t]);
    }
  });

  it("a connection set to A changes none of B's rows, and can't write a row for B", async () => {
    const before = await truth("B");
    const settingsBefore = await settingsOf("B");
    const changed = await forTenant(a, async (db) => (await db.query("UPDATE company_settings SET approval_threshold = 0 WHERE org_id = $1", [b.orgId])).rowCount);
    expect(changed).toBe(0);
    // The connector can't delete settings at all, for any company (no grant).
    await expect(forTenant(a, (db) => db.query("DELETE FROM company_settings WHERE org_id = $1", [b.orgId]))).rejects.toMatchObject({ code: "42501" });
    await expect(
      forTenant(a, (db) => db.query("INSERT INTO company_settings (org_id, currency, updated_by) VALUES ($1, 'XXX', $2)", [b.orgId, a.userId])),
    ).rejects.toThrow(/row-level security/);
    expect(await settingsOf("B")).toEqual(settingsBefore);
    expect(settingsBefore?.currency).toBe(MARK.B.currency);
    expect(await truth("B")).toEqual(before);
  });

  it("a connection set to A changes none of B's inventory, and can't write any for B", async () => {
    const before = await fingerprint("B");
    // B's own IDs, read by the owner: what a forged query would have to name.
    const ids = await withOwnerDb(async (db) => {
      const p = await db.query<{ product_id: string }>("SELECT product_id FROM products WHERE org_id = $1 AND sku = $2", [b.orgId, MARK.B.sku]);
      const s = await db.query<{ supplier_id: string }>("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND name = $2", [b.orgId, MARK.B.supplier]);
      return { product: p.rows[0]!.product_id, supplier: s.rows[0]!.supplier_id };
    });
    const updated = await forTenant(a, async (db) => {
      let n = 0;
      n += (await db.query("UPDATE products SET reorder_point = 0 WHERE org_id = $1", [b.orgId])).rowCount ?? 0;
      n += (await db.query("UPDATE suppliers SET notes = 'x' WHERE supplier_id = $1", [ids.supplier])).rowCount ?? 0;
      n += (await db.query("UPDATE purchase_orders SET status = 'cancelled' WHERE org_id = $1", [b.orgId])).rowCount ?? 0;
      n += (await db.query("UPDATE supplier_products SET unit_cost = 0 WHERE org_id = $1", [b.orgId])).rowCount ?? 0;
      return n;
    });
    expect(updated).toBe(0);
    // Stock is written only as movements, and a movement for B's product is
    // refused: it names B's company, which the policy's WITH CHECK rejects.
    await expect(
      forTenant(a, (db) =>
        db.query("INSERT INTO stock_movements (org_id, product_id, quantity, reason, created_by, request_id) VALUES ($1, $2, 100, 'adjustment', $3, 'xt-forged-0001')", [
          b.orgId,
          ids.product,
          a.userId,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
    // A's company with B's product ID: the composite key finds no such product in A.
    await expect(
      forTenant(a, (db) =>
        db.query("INSERT INTO stock_movements (org_id, product_id, quantity, reason, created_by, request_id) VALUES ($1, $2, 100, 'adjustment', $3, 'xt-forged-0002')", [
          a.orgId,
          ids.product,
          a.userId,
        ]),
      ),
    ).rejects.toMatchObject({ code: "23503" });
    // No DELETE at all, and movements can't be edited, for any company.
    await expect(forTenant(a, (db) => db.query("DELETE FROM products WHERE org_id = $1", [b.orgId]))).rejects.toMatchObject({ code: "42501" });
    await expect(forTenant(a, (db) => db.query("UPDATE stock_movements SET quantity = 1 WHERE org_id = $1", [b.orgId]))).rejects.toMatchObject({ code: "42501" });
    expect(await fingerprint("B")).toEqual(before);
  });

  // --- 7. Switching to a company the user doesn't belong to ------------------------
  it("refuses to make B the active company for A's user, or to resolve A's user in B", async () => {
    const call = browser();
    await call("/api/auth/sign-in/email", { json: { email: a.email, password: "correct-horse-battery" } });
    const setActive = await call("/api/auth/organization/set-active", { json: { organizationId: b.orgId }, allowError: true });
    expect(setActive.status).toBeGreaterThanOrEqual(400);
    const session = await call("/api/auth/get-session");
    expect(session.data?.session?.activeOrganizationId).not.toBe(b.orgId);
    // The gate's own check: A's user, B's company, as if a token claimed it.
    expect(await resolveTenant(env.AUTH_DB, { userId: a.userId, orgId: b.orgId })).toEqual({ ok: false, reason: "not_member" });
  });

  it("list_my_companies shows A only A, and says to reconnect instead of switching", async () => {
    const reply = await callTool(a.token, "list_my_companies", { company: b.orgId });
    expect(reply.result?.structuredContent?.companies).toEqual([{ name: MARK.A.name, role: "manager", current: true }]);
    expect(leaks(reply, "B")).toEqual([]);
  });

  // --- 8. Access after removal (last: it removes B's manager) -----------------------
  it("a member removed from B loses B's data on the next call, from every tool", async () => {
    // Bea is a second manager of B; she removes Bob (B's original manager).
    const bea = await joinCompany(await connectNewUser("Bea Second Manager"), b, "manager");
    expect((await callTool(b.token, "get_company_settings", {})).result?.isError).toBeFalsy();

    const removed = await removeMember(createAuth(env), {
      orgId: b.orgId,
      userId: bea.userId,
      role: "manager",
      tier: "shared",
      dbBinding: b.dbBinding,
      requestId: "tenancy-suite",
    }, b.email);
    expect(removed).toMatchObject({ ok: true });

    for (const tool of ["get_company_settings", "list_company_members", "list_my_companies", "get_my_plan", "list_stock", "list_purchase_orders"]) {
      const reply = await callTool(b.token, tool, {});
      expect(reply.result, tool).toBeUndefined();
      expect(reply.error?.message, tool).toContain("no longer a member");
      expect(JSON.stringify(reply)).not.toContain(MARK.B.currency);
      expect(JSON.stringify(reply)).not.toContain(MARK.B.sku);
    }
    // A is unaffected.
    expect((await callTool(a.token, "get_company_settings", {})).result?.isError).toBeFalsy();
  });
});
