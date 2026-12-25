// THE APPROVAL PAGE (src/approval-page.ts; SECURITY.md risk 3).
//
// Approving an order spends money, and raising the approval limit lets later
// orders skip approval, so the model must not be able to do either, whatever
// it sends. These tests play that model first, then everyone else who might
// hold a link: another person, another site, a manager who has since been
// demoted or removed. Each refusal is checked in the database, not only in
// the reply.
//
// One company with Harbor Hardware's sample inventory (limit 1000 USD), and a
// fresh order over the limit for each test. Needs the staging branch.
import { env, exports } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approvalLink, confirmationBinding, confirmationCodec } from "../src/confirm";
import { deleteCompanyRows, seedCompany } from "./inventory-db";
import { callTool, type ToolReply } from "./mcp";
import { approvalLinkIn, BASE, browser, type Connection, connectNewUser, joinCompany, removeMember, setRole, signedInBrowser } from "./oauth";
import { withOwnerDb } from "./owner-db";

const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? "";
const requestIn = (url: string) => new URL(url).searchParams.get("request")!;

describe("the page itself", () => {
  it("can't be framed or cached, and its calls accept only POST", async () => {
    const page = await exports.default.fetch(`${BASE}/approve?request=x`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect((await exports.default.fetch(`${BASE}/approve/decide`)).status).toBe(405);
  });

  it("is the only code that can decide an order", () => {
    const users = Object.entries(env.SOURCE_FILES).filter(([, code]) => /\bdecidePurchaseOrder\(/.test(code)).map(([file]) => file);
    expect(users.sort()).toEqual(["approval-page.ts", "purchase-orders.ts"]);
  });
});

describe.skipIf(!env.DATABASE_URL)("approving on the page", { timeout: 120_000 }, () => {
  let boss: Connection;
  let staff: Connection;
  const made: string[] = [];

  beforeAll(async () => {
    boss = await connectNewUser("Page Manager");
    made.push(boss.orgId);
    staff = await joinCompany(await connectNewUser("Page Staff"), boss, "staff");
    await seedCompany(boss.orgId, "harbor");
  });
  afterAll(async () => {
    await deleteCompanyRows(made);
  });

  // 100 hammers at 11.20 is 1120, over the limit.
  const order = (note?: string) =>
    callTool(staff.token, "create_purchase_order", { supplier: "Ridge Tools Co", lines: [{ sku: "HH-HAM-16", quantity: 100 }], note, request_id: `page-${crypto.randomUUID()}` });
  async function waitingOrder(note?: string): Promise<string> {
    const po = (await order(note)).result?.structuredContent?.order as { po_number: string; status: string };
    expect(po.status).toBe("awaiting_approval");
    return po.po_number;
  }
  const rowOf = (po: string) =>
    withOwnerDb(
      async (db) =>
        (await db.query<{ status: string; decided_by: string | null; decision_note: string | null }>("SELECT status, decided_by, decision_note FROM purchase_orders WHERE org_id = $1 AND po_number = $2", [
          boss.orgId,
          Number(po.slice(3)),
        ])).rows[0]!,
    );
  const limitNow = () =>
    withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT approval_threshold::float8 AS n FROM company_settings WHERE org_id = $1", [boss.orgId])).rows[0]!.n);
  const askFor = async (po: string, decision = "approve", note?: string) =>
    approvalLinkIn(await callTool(boss.token, "approve_purchase_order", { po_number: po, decision, note }));

  it("a manager sees the order, approves it, and is recorded as the one who did", async () => {
    const po = await waitingOrder("Leave at the back door");
    const link = await askFor(po);
    const page = await signedInBrowser(boss);
    const shown = await page("/approve/view", { json: { link } });
    expect(shown.data).toMatchObject({ kind: "order", company: "Page Manager's company", email: boss.email, can_decide: true, order_note: "Leave at the back door" });
    expect(shown.data.summary).toContain("Ridge Tools Co, total 1120.00 USD");
    expect(shown.data.rows).toEqual([[expect.stringContaining("HH-HAM-16"), expect.stringContaining("100"), "11.20", "1120.00"]]);
    // Looking decides nothing.
    expect((await rowOf(po)).status).toBe("awaiting_approval");

    const done = await page("/approve/decide", { json: { link, decision: "approve" } });
    expect(done.data).toMatchObject({ status: "sent", replayed: false });
    expect(await rowOf(po)).toMatchObject({ status: "sent", decided_by: boss.userId });
    // The link is spent: the same button changes nothing, the other is refused.
    expect((await page("/approve/decide", { json: { link, decision: "approve" } })).data).toMatchObject({ replayed: true });
    expect((await page("/approve/decide", { json: { link, decision: "reject" }, allowError: true })).status).toBe(409);
    expect((await rowOf(po)).status).toBe("sent");
    expect((await page("/approve/view", { json: { link } })).data.can_decide).toBe(false);
  });

  it("the person's own choice and note win over what the chat asked for", async () => {
    const po = await waitingOrder();
    const link = await askFor(po, "approve", "from the model");
    const page = await signedInBrowser(boss);
    await page("/approve/decide", { json: { link, decision: "reject", note: "Too many hammers" } });
    expect(await rowOf(po)).toMatchObject({ status: "rejected", decision_note: "Too many hammers" });
  });

  it("two clicks at the same moment approve once", async () => {
    const po = await waitingOrder();
    const link = await askFor(po);
    const page = await signedInBrowser(boss);
    const both = await Promise.all([1, 2].map(() => page("/approve/decide", { json: { link, decision: "approve" } })));
    expect(both.map((r) => r.data.replayed).sort()).toEqual([false, true]);
  });

  describe("the model can't approve by itself", () => {
    it("not with a confirmation token and the word, even a genuine seal", async () => {
      const po = await waitingOrder();
      const args = { po_number: po, decision: "approve" };
      const token = await confirmationCodec(await confirmationBinding(boss, "approve_purchase_order", args)).mint({ via: "token" }, {} as ServerContext);
      const reply = await callTool(boss.token, "approve_purchase_order", { ...args, confirmation_token: token, confirm: po });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.structuredContent).toMatchObject({ confirmation_required: true });
      expect((await rowOf(po)).status).toBe("awaiting_approval");
    });

    it("not in an app that shows forms either: it gets the link, not a form", async () => {
      const po = await waitingOrder();
      const reply = await callTool(boss.token, "approve_purchase_order", { po_number: po, decision: "approve" }, { elicitation: { form: {} } });
      expect(reply.result?.resultType).not.toBe("input_required");
      expect(textOf(reply)).toContain("/approve?request=");
      expect((await rowOf(po)).status).toBe("awaiting_approval");
    });

    it("not by calling the page itself: a link and an access token aren't a session", async () => {
      const po = await waitingOrder();
      const link = await askFor(po);
      const res = await exports.default.fetch(`${BASE}/approve/decide`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, authorization: `Bearer ${boss.token}` },
        body: JSON.stringify({ link, decision: "approve" }),
      });
      expect(res.status).toBe(401);
      expect((await rowOf(po)).status).toBe("awaiting_approval");
    });

    it("not by raising the limit first: that waits for the page too, and orders still wait until then", async () => {
      const before = await limitNow();
      const asked = await callTool(boss.token, "update_company_settings", { approval_threshold: 5000 });
      expect(asked.result?.isError).toBe(true);
      expect(await limitNow()).toBe(before);
      await waitingOrder();

      const page = await signedInBrowser(boss);
      const link = approvalLinkIn(asked);
      const shown = await page("/approve/view", { json: { link } });
      expect(shown.data).toMatchObject({ kind: "settings", can_decide: true, rows: [["Approval limit", "1000.00", "5000.00"]] });
      await page("/approve/decide", { json: { link, decision: "approve" } });
      expect(await limitNow()).toBe(5000);
      // Below the new limit: sent at once, as the manager chose.
      expect(((await order()).result?.structuredContent?.order as { status: string }).status).toBe("sent");

      // Put back, and the first link can't raise it again.
      const back = approvalLinkIn(await callTool(boss.token, "update_company_settings", { approval_threshold: before }));
      await page("/approve/decide", { json: { link: back, decision: "approve" } });
      const replay = await page("/approve/decide", { json: { link, decision: "approve" }, allowError: true });
      expect(replay.status).toBe(409);
      expect(await limitNow()).toBe(before);
    });
  });

  describe("refused, and nothing changes", () => {
    let po: string;
    let link: string;
    beforeAll(async () => {
      po = await waitingOrder();
      link = await askFor(po);
    });
    const stillWaiting = async () => expect((await rowOf(po)).status).toBe("awaiting_approval");
    const decide = (call: ReturnType<typeof browser>, body = {}, origin?: string) => call("/approve/decide", { json: { link, decision: "approve", ...body }, allowError: true, origin });

    it("a browser that isn't signed in", async () => {
      expect(await decide(browser())).toMatchObject({ status: 401, data: { code: "sign_in" } });
      await stillWaiting();
    });

    it("a colleague, even one who is a manager", async () => {
      const other = await joinCompany(await connectNewUser("Page Second Manager"), boss, "manager");
      for (const who of [staff, other]) {
        expect(await decide(await signedInBrowser(who))).toMatchObject({ status: 403, data: { code: "wrong_account" } });
      }
      await stillWaiting();
    });

    it("another website using the manager's signed-in browser", async () => {
      const page = await signedInBrowser(boss);
      expect(await decide(page, {}, "https://evil.example")).toMatchObject({ status: 403, data: { code: "cross_site" } });
      await stillWaiting();
    });

    it("an expired or altered link", async () => {
      const page = await signedInBrowser(boss);
      const action = { kind: "order", n: Number(po.slice(3)), decision: "approve" } as const;
      const expired = requestIn((await approvalLink(boss, action, -5)).url);
      expect(await decide(page, { link: expired })).toMatchObject({ status: 410, data: { code: "expired" } });
      const i = 40;
      const altered = link.slice(0, i) + (link[i] === "A" ? "B" : "A") + link.slice(i + 1);
      for (const bad of [altered, link.slice(0, -4), "", "not a link"]) {
        expect(await decide(page, { link: bad }), bad.slice(0, 20)).toMatchObject({ status: 400, data: { code: "altered" } });
      }
      await stillWaiting();
    });

    it("a manager demoted, then removed, after the link was made", async () => {
      // Someone of their own, so the shared manager keeps their role.
      const temp = await joinCompany(await connectNewUser("Page Leaving Manager"), boss, "manager");
      const theirs = approvalLinkIn(await callTool(temp.token, "approve_purchase_order", { po_number: po, decision: "approve" }));
      const page = await signedInBrowser(temp);
      await setRole(temp, "staff");
      expect(await decide(page, { link: theirs })).toMatchObject({ status: 403, data: { code: "not_manager" } });
      await removeMember(temp);
      expect(await decide(page, { link: theirs })).toMatchObject({ status: 403, data: { code: "not_member" } });
      await stillWaiting();
    });
  });

  it("the link gives away neither the company nor the user", async () => {
    const link = await askFor(await waitingOrder());
    const raw = atob(link.replace(/-/g, "+").replace(/_/g, "/"));
    for (const id of [boss.orgId, boss.userId]) {
      expect(raw).not.toContain(id);
      expect(link).not.toContain(id);
    }
  });

  it("the audit log shows the click under its own name, and the refusals", async () => {
    let seen: string[] = [];
    // Written in the background, so wait for the last kinds to land.
    for (let i = 0; i < 40 && !(seen.includes("page_save_settings ok") && seen.includes("page_approve_order refused")); i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 250));
      seen = await withOwnerDb(async (db) =>
        (await db.query<{ s: string }>("SELECT DISTINCT tool || ' ' || outcome AS s FROM audit_log WHERE org_id = $1 AND tool LIKE 'page%'", [boss.orgId])).rows.map((r) => r.s),
      );
    }
    expect(seen).toEqual(expect.arrayContaining(["page_approve_order ok", "page_reject_order ok", "page_save_settings ok", "page_approve_order refused"]));
  });
});
