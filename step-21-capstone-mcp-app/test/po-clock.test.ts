// THE PURCHASE-ORDER CLOCK (prompt 6; src/po-rules.ts): an order left
// awaiting approval for 3 days expires, and an order 14 or more days overdue
// is flagged for a manager. Both are worked out from dates when an order is
// read, with no background job, so the tests move an order's dates back as
// the owner and read it again.
//
// One company with Harbor Hardware's sample inventory: PO-0002 sent and 4 days
// overdue, PO-0003 awaiting approval (created a day ago), PO-0004 sent and on
// time. Needs the staging branch; skipped without it.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_EXPIRES_AFTER_DAYS, FLAG_AFTER_DAYS_OVERDUE } from "../src/po-rules";
import { deleteCompanyRows, seedCompany } from "./inventory-db";
import { callTool, type ToolReply } from "./mcp";
import { type Connection, connectNewUser, joinCompany } from "./oauth";
import { withOwnerDb } from "./owner-db";

const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? "";
const data = <T = Record<string, unknown>>(r: ToolReply) => r.result?.structuredContent as T;
const rid = (what: string) => `${what}-${crypto.randomUUID()}`;

describe.skipIf(!env.DATABASE_URL)("the purchase-order clock", { timeout: 120_000 }, () => {
  let boss: Connection;
  let staff: Connection;
  const made: string[] = [];

  // Moves an order's dates, as time passing would.
  const age = (po: number, sql: string) =>
    withOwnerDb((db) => db.query(`UPDATE purchase_orders SET ${sql} WHERE org_id = $1 AND po_number = $2`, [boss.orgId, po]));
  const order = async (po: string) =>
    data<{ order: { status: string; flagged: boolean; approval_expires_at: string | null; days_overdue: number; closed_at: string | null } }>(
      await callTool(staff.token, "get_purchase_order", { po_number: po }),
    ).order;

  beforeAll(async () => {
    boss = await connectNewUser("Clock Manager");
    made.push(boss.orgId);
    staff = await joinCompany(await connectNewUser("Clock Staff"), boss, "staff");
    await seedCompany(boss.orgId, "harbor");
  });
  afterAll(async () => {
    await deleteCompanyRows(made);
  });

  it("an order awaiting approval shows when it expires, and expires after the limit", async () => {
    const waiting = await order("PO-0003");
    expect(waiting.status).toBe("awaiting_approval");
    expect(waiting.approval_expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    // Created a day ago: it expires two days from now.
    const left = Date.parse(waiting.approval_expires_at!) - Date.now();
    expect(left).toBeGreaterThan((APPROVAL_EXPIRES_AFTER_DAYS - 1.1) * 86_400_000);
    expect(left).toBeLessThan((APPROVAL_EXPIRES_AFTER_DAYS - 0.9) * 86_400_000);

    await age(3, `created_at = now() - make_interval(days => ${APPROVAL_EXPIRES_AFTER_DAYS}, mins => 1)`);
    const expired = await order("PO-0003");
    expect(expired.status).toBe("expired");
    expect(expired.closed_at).not.toBeNull();
    // It reads as expired everywhere: lists, filters and counts.
    const list = data<{ orders: { po_number: string; status: string }[]; counts: Record<string, number> }>(await callTool(staff.token, "list_purchase_orders", {}));
    expect(list.orders.find((o) => o.po_number === "PO-0003")?.status).toBe("expired");
    expect(list.counts.awaiting_approval).toBe(0);
    const waitingNow = data<{ orders: unknown[] }>(await callTool(staff.token, "list_purchase_orders", { status: "awaiting_approval" }));
    expect(waitingNow.orders).toEqual([]);
    const dash = data<{ orders: { awaiting_approval: number } }>(await callTool(staff.token, "get_inventory_dashboard", {}));
    expect(dash.orders.awaiting_approval).toBe(0);
  });

  it("an expired order can't be approved, cancelled or received, and the refusal stores it as expired", async () => {
    const approve = await callTool(boss.token, "approve_purchase_order", { po_number: "PO-0003", decision: "approve" });
    expect(approve.result?.isError).toBe(true);
    expect(textOf(approve)).toContain("expired");
    expect(textOf(approve)).toContain("create a new order");
    const stored = await withOwnerDb(
      async (db) => (await db.query("SELECT status, closed_at IS NOT NULL AS closed FROM purchase_orders WHERE org_id = $1 AND po_number = 3", [boss.orgId])).rows,
    );
    expect(stored).toEqual([{ status: "expired", closed: true }]);

    const cancel = await callTool(boss.token, "cancel_purchase_order", { po_number: "PO-0003" });
    expect(textOf(cancel)).toContain("already expired");
    const receive = await callTool(staff.token, "receive_delivery", { po_number: "PO-0003", request_id: rid("recv") });
    expect(receive.result?.isError).toBe(true);
    expect(textOf(receive)).toContain("expired without being approved");
  });

  it("an order just under the limit can still be approved", async () => {
    const made = await callTool(staff.token, "create_purchase_order", { supplier: "Ridge Tools Co", lines: [{ sku: "HH-HAM-16", quantity: 90 }], request_id: rid("po") });
    const po = data<{ order: { po_number: string; status: string } }>(made).order;
    expect(po.status).toBe("awaiting_approval");
    const n = Number(po.po_number.slice(3));
    await age(n, `created_at = now() - make_interval(days => ${APPROVAL_EXPIRES_AFTER_DAYS}) + interval '1 hour'`);
    const approved = await callTool(boss.token, "approve_purchase_order", { po_number: po.po_number, decision: "approve" });
    expect(data(approved)).toMatchObject({ order: { status: "sent" } });
  });

  it("an order overdue by the flag limit or more is flagged, in the order, the list, the counts and the dashboard", async () => {
    expect(await order("PO-0002")).toMatchObject({ days_overdue: 4, flagged: false });
    await age(2, `expected_by = (now() AT TIME ZONE 'UTC')::date - ${FLAG_AFTER_DAYS_OVERDUE}`);
    expect(await order("PO-0002")).toMatchObject({ status: "sent", days_overdue: FLAG_AFTER_DAYS_OVERDUE, flagged: true });

    const overdue = data<{ orders: { po_number: string; flagged: boolean }[]; counts: Record<string, number> }>(
      await callTool(staff.token, "list_purchase_orders", { overdue_only: true }),
    );
    expect(overdue.orders).toEqual([expect.objectContaining({ po_number: "PO-0002", flagged: true })]);
    expect(overdue.counts).toMatchObject({ overdue: 1, flagged: 1 });
    const dash = await callTool(staff.token, "get_inventory_dashboard", {});
    expect(data(dash)).toMatchObject({ orders: { overdue: 1, flagged: 1 }, overdue_orders: [{ po_number: "PO-0002", flagged: true }] });
    expect(textOf(dash)).toContain("flagged");

    // A day short of the limit is overdue but not flagged.
    await age(2, `expected_by = (now() AT TIME ZONE 'UTC')::date - ${FLAG_AFTER_DAYS_OVERDUE - 1}`);
    expect(await order("PO-0002")).toMatchObject({ days_overdue: FLAG_AFTER_DAYS_OVERDUE - 1, flagged: false });
  });
});
