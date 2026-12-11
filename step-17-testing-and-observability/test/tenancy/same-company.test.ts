// PER-USER ISOLATION INSIDE ONE COMPANY (step 17).
//
// test/tenancy/cross-tenant.test.ts proves one COMPANY can't reach another's
// data. This file proves the finer line inside a company: two real users,
// Ann (admin) and Ben (member), each with their own access token in the SAME
// company, signed in through MCP. Some things are shared on purpose (the
// company's orders, settings and events). These are each person's own:
//   - the draft order (in that person's Durable Object, org:<org>:user:<user>);
//   - the bulk imports they started (get_import_status);
//   - their webhook subscriptions (the subscription ID includes the user).
// Being a colleague, even an admin, gives no way into another person's.
// The drafts need no database; the rest use your step-17-dev branch.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companyEvents } from "../../src/company-events";
import { useNetworkForTests } from "../../src/event-consumer";
import { subscriptionId } from "../../src/event-methods";
import { userState } from "../../src/user-state";
import type { Network } from "../../src/webhooks";
import { callMethod, callTool, type ToolReply } from "../mcp";
import { type Connection, connectNewUser, joinCompany } from "../oauth";
import { withOwnerDb } from "../owner-db";

const SAFFRON = { product: "Saffron 1g", quantity: 2 };
const draftOf = async (c: Connection) => (await callTool(c.token, "view_draft", {})).result?.structuredContent;
const textOf = (r: ToolReply) => r.result?.content.map((c) => c.text).join("\n") ?? "";

// Ann's company, with Ben added as a member. Each has their own token for it.
async function twoColleagues(label: string): Promise<{ ann: Connection; ben: Connection }> {
  const ann = await connectNewUser(`${label} Ann`);
  const ben = await joinCompany(await connectNewUser(`${label} Ben`), ann, "member");
  expect(ben.orgId).toBe(ann.orgId);
  expect(ben.userId).not.toBe(ann.userId);
  return { ann, ben };
}

describe("drafts are per person, even in one company", () => {
  it("shows Ben an empty draft while Ann's has lines, and each sees only their own", async () => {
    const { ann, ben } = await twoColleagues("Draft");
    await callTool(ann.token, "add_to_draft", { items: [SAFFRON] });

    expect(await draftOf(ben)).toEqual({ customer_email: null, items: [], being_submitted: false });

    await callTool(ben.token, "add_to_draft", { items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    expect((await draftOf(ann))?.items).toEqual([SAFFRON]);
    expect((await draftOf(ben))?.items).toEqual([{ product: "Basmati Rice 5kg", quantity: 1 }]);
  });

  it("lets Ben clear only his own draft, and an admin's role reaches no one else's draft either", async () => {
    const { ann, ben } = await twoColleagues("Clear");
    await callTool(ann.token, "add_to_draft", { items: [SAFFRON] });
    await callTool(ben.token, "add_to_draft", { items: [SAFFRON] });

    // Ben clears: his draft goes, Ann's stays.
    expect((await callTool(ben.token, "clear_draft", {})).result?.structuredContent).toEqual({ cleared: true });
    expect((await draftOf(ann))?.items).toEqual([SAFFRON]);

    // Ann, the admin, clears hers; Ben's (now empty) is untouched and still his.
    await callTool(ben.token, "add_to_draft", { items: [SAFFRON] });
    expect((await callTool(ann.token, "clear_draft", {})).result?.structuredContent).toEqual({ cleared: true });
    expect((await draftOf(ben))?.items).toEqual([SAFFRON]);
  });

  it("keeps each person's draft in their own Durable Object, named by company and user", async () => {
    const { ann, ben } = await twoColleagues("Objects");
    await callTool(ann.token, "add_to_draft", { items: [SAFFRON] });
    // Read the objects directly: Ann's holds the line, Ben's nothing.
    expect((await userState(ann).getDraft())?.items).toEqual([SAFFRON]);
    expect(await userState(ben).getDraft()).toBeNull();
  });

  it("counts rate limits per person, so one colleague can't use up another's", async () => {
    const { ann, ben } = await twoColleagues("Limits");
    // Use up Ann's write allowance directly in her object.
    for (let i = 0; i < 20; i++) await userState(ann).take("write");
    const annBlocked = await callTool(ann.token, "add_to_draft", { items: [SAFFRON] });
    expect(textOf(annBlocked)).toContain("Rate limit reached");
    const benFine = await callTool(ben.token, "add_to_draft", { items: [SAFFRON] });
    expect(benFine.result?.isError).toBeFalsy();
  });
});

describe.skipIf(!env.DATABASE_URL)("imports and subscriptions are per person, even in one company", () => {
  const made: string[] = [];
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  afterAll(async () => {
    await withOwnerDb((db) => db.query("DELETE FROM imports WHERE org_id = ANY($1::text[])", [made]));
  });

  it("shows an import's status only to the person who started it", async () => {
    const { ann, ben } = await twoColleagues("Imports");
    made.push(ann.orgId);
    // Ann's import, recorded as bulk_import_orders records one (the queue and
    // the rows are tested in test/imports.test.ts).
    const importId = crypto.randomUUID();
    await withOwnerDb((db) =>
      db.query("INSERT INTO imports (org_id, import_id, started_by, file_hash, total_rows) VALUES ($1, $2, $3, $4, 3)", [
        ann.orgId,
        importId,
        ann.userId,
        "a".repeat(64),
      ]),
    );

    const mine = await callTool(ann.token, "get_import_status", { import_id: importId });
    expect(mine.result?.structuredContent).toMatchObject({ import_id: importId, total_rows: 3 });

    // Ben, by its ID and as "my latest", finds nothing, and the answer is the
    // same as for an ID that doesn't exist, so it tells him nothing.
    const byId = await callTool(ben.token, "get_import_status", { import_id: importId });
    expect(byId.result?.isError).toBe(true);
    expect(textOf(byId)).toContain("no import with this ID");
    expect(JSON.stringify(byId)).not.toContain(ann.userId);
    const latest = await callTool(ben.token, "get_import_status", {});
    expect(textOf(latest)).toContain("hasn't imported any orders yet");
    const madeUp = await callTool(ben.token, "get_import_status", { import_id: crypto.randomUUID() });
    expect(textOf(madeUp)).toBe(textOf(byId));
  });

  it("gives each person their own subscription, which a colleague can't remove", async () => {
    const { ann, ben } = await twoColleagues("Subs");
    const HOOK = "https://hooks.stockroom-test.example/team-events";
    const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
    // A fake network: the endpoint confirms the verification challenge, and
    // no real request is ever made.
    const net: Network = {
      resolve: async (host) => (host === "hooks.stockroom-test.example" ? ["93.184.215.14"] : null),
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { type?: string; challenge?: string };
        return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response("ok");
      },
    };
    restore = useNetworkForTests(net);

    const subscribe = (c: Connection) =>
      callMethod<{ id: string }>(c.token, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: HOOK, secret: SECRET } });
    const annSub = await subscribe(ann);
    const benSub = await subscribe(ben);
    expect(annSub.error).toBeUndefined();
    expect(benSub.error).toBeUndefined();
    // Same company, same URL, same event: still two subscriptions.
    expect(annSub.result!.id).not.toBe(benSub.result!.id);
    expect(annSub.result!.id).toBe(await subscriptionId(ann.userId, HOOK, "order.created", {}));

    // Ben unsubscribes with exactly Ann's details: only his own goes.
    const off = await callMethod(ben.token, "events/unsubscribe", { name: "order.created", delivery: { mode: "webhook", url: HOOK } });
    expect(off.error).toBeUndefined();
    const store = companyEvents(ann.orgId);
    expect(await store.get(benSub.result!.id)).toBeNull();
    expect((await store.get(annSub.result!.id))?.userId).toBe(ann.userId);
  });
});
