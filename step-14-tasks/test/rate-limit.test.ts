// The write rate limit (step 11): 20 write-tool calls per user per minute.
// Every test uses a new user, so none uses up another's calls. Needs no Neon.
import { describe, expect, it } from "vitest";
import { checkWrites, userState, WRITE_LIMIT } from "../src/user-state";
import { callMethod, callTool } from "./mcp";
import { connectNewUser } from "./oauth";

const ITEM = { product: "Saffron 1g", quantity: 1 };
const useUp = (who: { orgId: string; userId: string }) =>
  Promise.all(Array.from({ length: WRITE_LIMIT }, () => userState(who).takeWrite()));

describe("the sliding window", () => {
  const NOW = 1_000_000_000;
  // 20 calls, one a second, the first at NOW.
  const full = Array.from({ length: WRITE_LIMIT }, (_, n) => NOW + n * 1000);

  it("refuses the 21st call and says when the oldest one expires", () => {
    const { result, times } = checkWrites(full, NOW + 20_000);
    expect(result).toEqual({ ok: false, retryAfterSeconds: 40 });
    // A refused call isn't counted, so retrying doesn't extend the wait.
    expect(times).toEqual(full);
  });

  it("allows one call at exactly the time it gave, and then refuses again", () => {
    expect(checkWrites(full, NOW + 59_999).result).toEqual({ ok: false, retryAfterSeconds: 1 });
    const next = checkWrites(full, NOW + 60_000);
    expect(next.result).toEqual({ ok: true });
    expect(checkWrites(next.times, NOW + 60_000).result).toEqual({ ok: false, retryAfterSeconds: 1 });
  });

  it("never stores more than the limit, and forgets calls a minute old", () => {
    expect(checkWrites(full, NOW + 60_000).times).toHaveLength(WRITE_LIMIT);
    expect(checkWrites(full, NOW + 200_000).times).toEqual([NOW + 200_000]);
  });
});

describe("the limit on write tools", () => {
  it("lets exactly 20 of 25 simultaneous calls through", async () => {
    const user = await connectNewUser("Sim Ultaneous");
    const replies = await Promise.all(Array.from({ length: 25 }, () => callTool(user.token, "add_to_draft", { items: [ITEM] })));
    expect(replies.filter((r) => r.result && !r.result.isError)).toHaveLength(20);
    // The refused five really did nothing.
    expect((await userState(user).getDraft())?.items).toEqual([{ ...ITEM, quantity: 20 }]);
    // A clear, recoverable error: what happened, and when to try again.
    const refused = replies.filter((r) => r.result?.isError);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect(r.result?.content[0]?.text).toMatch(/^Rate limit reached: .*add_to_draft did nothing.*try again in \d+ second\(s\), at \d\d:\d\d:\d\d UTC/);
    }
  });

  it("is checked by every tool that writes, and by none that only reads", async () => {
    const user = await connectNewUser("Wendy Writer");
    await useUp(user);
    // Valid arguments for each write tool, so the call reaches its handler.
    const writes: Record<string, Record<string, unknown>> = {
      add_policy_document: { document: "returns", title: "Returns", text: "# Returns\n\n1. Returns within 30 days.\n" },
      add_to_draft: { items: [ITEM] },
      bulk_import_orders: { csv: "customer_email,order_date,product,quantity,unit_price\na@example.com,2026-01-01,Tea,1,1" },
      clear_draft: {},
      create_order: { customer_email: "a@example.com", items: [ITEM] },
      invite_member: { email: "b@example.com" },
      remove_member: { email: "b@example.com" },
      approve_report: { run_id: crypto.randomUUID() },
      start_sales_report: {},
      generate_sales_report: {},
      submit_draft: {},
      update_company_playbook: { monthly_revenue_target: 1 },
      update_company_settings: { sales_threshold: 1 },
    };
    const { result } = await callMethod<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>(user.token, "tools/list");
    const listed = result!.tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    // A new write tool must be added here, and so be limited.
    expect(listed.sort()).toEqual(Object.keys(writes).sort());
    for (const [tool, args] of Object.entries(writes)) {
      const reply = await callTool(user.token, tool, args);
      expect(reply.result?.isError, tool).toBe(true);
      expect(reply.result?.content[0]?.text, tool).toContain("Rate limit reached");
    }
    for (const tool of ["view_draft", "list_my_companies"]) {
      expect((await callTool(user.token, tool, {})).result?.isError, tool).toBeFalsy();
    }
  });

  it("counts each user, and each of a user's companies, separately", async () => {
    const id = () => crypto.randomUUID();
    const me = { orgId: id(), userId: id() };
    await useUp(me);
    expect((await userState(me).takeWrite()).ok).toBe(false);
    expect((await userState({ orgId: me.orgId, userId: id() }).takeWrite()).ok).toBe(true);
    expect((await userState({ orgId: id(), userId: me.userId }).takeWrite()).ok).toBe(true);
  });
});
