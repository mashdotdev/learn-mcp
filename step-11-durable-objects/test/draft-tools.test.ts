// The draft order tools (step 11), through /mcp. The draft is in each user's
// Durable Object; submitting writes to your step-11-dev branch. Every test
// connects a new user, so no two share a draft.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { UserState, userState } from "../src/user-state";
import { callTool, type ToolReply } from "./mcp";
import { type Connection, connectNewUser } from "./oauth";
import { withOwnerDb } from "./owner-db";

const CUSTOMER = "orders@bluebaydeli.com";
const SAFFRON = { product: "Saffron 1g", quantity: 2 };
const EMPTY = { customer_email: null, items: [], being_submitted: false };
const text = (r: ToolReply) => r.result?.content[0]?.text ?? "";
const view = async (c: Connection) => (await callTool(c.token, "view_draft", {})).result?.structuredContent;

describe("draft tools", () => {
  it("builds a draft over several calls, shows it and clears it", async () => {
    const user = await connectNewUser("Dora Draft");
    expect(await view(user)).toEqual(EMPTY);

    await callTool(user.token, "add_to_draft", { customer_email: "Orders@BlueBayDeli.com" });
    await callTool(user.token, "add_to_draft", { items: [SAFFRON] });
    const reply = await callTool(user.token, "add_to_draft", { items: [{ product: "saffron 1G", quantity: 3 }] });
    const expected = { customer_email: CUSTOMER, items: [{ product: "Saffron 1g", quantity: 5 }], being_submitted: false };
    expect(reply.result?.structuredContent).toEqual(expected);
    expect(await view(user)).toEqual(expected);

    expect((await callTool(user.token, "clear_draft", {})).result?.structuredContent).toEqual({ cleared: true });
    expect((await callTool(user.token, "clear_draft", {})).result?.structuredContent).toEqual({ cleared: false });
    expect(await view(user)).toEqual(EMPTY);
  });

  it("refuses an empty add, and a draft with no lines, no customer or a bad date", async () => {
    const user = await connectNewUser("Ned Nothing");
    expect(text(await callTool(user.token, "add_to_draft", {}))).toContain("nothing to add");
    expect(text(await callTool(user.token, "submit_draft", {}))).toContain("no lines in the draft");
    await callTool(user.token, "add_to_draft", { items: [SAFFRON] });
    expect(text(await callTool(user.token, "submit_draft", {}))).toContain("no customer yet");
    await callTool(user.token, "add_to_draft", { customer_email: CUSTOMER });
    expect(text(await callTool(user.token, "submit_draft", { order_date: "2999-01-01" }))).toContain("in the future");
    // None of these locked the draft.
    expect(await view(user)).toEqual({ customer_email: CUSTOMER, items: [SAFFRON], being_submitted: false });
  });

  it("locks a draft whose submit has no known outcome", async () => {
    const user = await connectNewUser("Lara Locked");
    await callTool(user.token, "add_to_draft", { customer_email: CUSTOMER, items: [SAFFRON] });
    await userState(user).beginSubmit();
    const refused = await callTool(user.token, "add_to_draft", { items: [SAFFRON] });
    expect(refused.result?.isError).toBe(true);
    expect(text(refused)).toContain("already being submitted");
    expect(text(await callTool(user.token, "clear_draft", {}))).toContain("check list_orders");
  });

  it("never clears a corrected draft when an older submit finishes late", async () => {
    const user = await connectNewUser("Nia Newer");
    const state = userState(user);
    await state.addToDraft([SAFFRON], CUSTOMER);
    const first = await state.beginSubmit();
    if (!first.ok) throw new Error(first.reason);
    await state.cancelSubmit(first.id);
    await state.completeSubmit(first.id);
    expect((await state.getDraft())?.items).toEqual([SAFFRON]);
  });
});

describe.skipIf(!env.DATABASE_URL)("submit_draft", () => {
  const orgs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await withOwnerDb(async (db) => {
      for (const table of ["orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  // A new user whose company has the demo data (167 orders) and whose draft is
  // ready to submit.
  async function ready(name: string): Promise<Connection> {
    const user = await connectNewUser(name);
    orgs.push(user.orgId);
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await copyDemoData(db, user.orgId);
      await db.query("COMMIT");
    });
    await callTool(user.token, "add_to_draft", { customer_email: CUSTOMER, items: [SAFFRON] });
    return user;
  }
  async function ordersIn(orgId: string): Promise<number> {
    let n = -1;
    await withOwnerDb(async (db) => {
      n = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n;
    });
    return n;
  }

  it("records the order and clears the draft", async () => {
    const user = await ready("Sam Submit");
    const reply = await callTool(user.token, "submit_draft", {});
    expect(reply.result?.isError, text(reply)).toBeFalsy();
    expect(reply.result?.structuredContent).toMatchObject({
      order_no: "SO-10168",
      customer: "Blue Bay Deli",
      lines: [{ line_no: 1, product: "Saffron 1g", quantity: 2 }],
    });
    expect(await ordersIn(user.orgId)).toBe(168);
    expect(await view(user)).toEqual(EMPTY);
  });

  it("keeps the draft, unlocked, when a product isn't found", async () => {
    const user = await ready("Uma Unknown");
    await callTool(user.token, "add_to_draft", { items: [{ product: "Gold Bars", quantity: 1 }] });
    const reply = await callTool(user.token, "submit_draft", {});
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("'Gold Bars'");
    expect(await view(user)).toMatchObject({ being_submitted: false, items: [SAFFRON, { product: "Gold Bars", quantity: 1 }] });
    expect(await ordersIn(user.orgId)).toBe(167);
  });

  it("makes one order when the draft couldn't be cleared and the user submits again", async () => {
    const user = await ready("Rae Retry");
    // The object fails just after the order is saved.
    vi.spyOn(UserState.prototype, "completeSubmit").mockRejectedValueOnce(new Error("lost"));
    const first = await callTool(user.token, "submit_draft", {});
    expect(first.result?.isError, text(first)).toBeFalsy();
    expect(text(first)).toContain("couldn't be cleared");
    expect(await view(user)).toMatchObject({ items: [SAFFRON], being_submitted: true });

    const second = await callTool(user.token, "submit_draft", {});
    expect(text(second)).toContain("already recorded");
    expect(second.result?.structuredContent).toEqual(first.result?.structuredContent);
    expect(await ordersIn(user.orgId)).toBe(168);
    expect(await view(user)).toEqual(EMPTY);
  });

  it("makes one order when the same draft is submitted twice at once", async () => {
    const user = await ready("Pat Parallel");
    await Promise.all([callTool(user.token, "submit_draft", {}), callTool(user.token, "submit_draft", {})]);
    expect(await ordersIn(user.orgId)).toBe(168);
    expect(await view(user)).toEqual(EMPTY);
  });
});
