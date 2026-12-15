// The write rate limit (step 11): 20 write-tool calls per user per minute.
// Every test uses a new user, so none uses up another's calls. Needs no Neon.
import { describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { checkWrites, RATE_LIMITS, type RateBucket, userState, WRITE_LIMIT } from "../src/user-state";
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
      // Step 20: refused by the limit before it could reach Stripe.
      upgrade_plan: { plan: "team" },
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

  it("keeps the step 11 rule for writes", () => {
    expect(RATE_LIMITS.write).toBe(WRITE_LIMIT);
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

// Step 18: limits on everything else, each kind counted on its own.
describe("the limits on reads, searches and the other MCP methods", () => {
  const fill = (who: { orgId: string; userId: string }, bucket: RateBucket, n: number = RATE_LIMITS[bucket]) =>
    Promise.all(Array.from({ length: n }, () => userState(who).take(bucket)));

  // A raw request, to see the HTTP status and headers.
  const post = (token: string, method: string, params: Record<string, unknown> = {}) =>
    exports.default.fetch("http://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });

  it("counts a tool call once, and refuses reads past the limit while writes still work", async () => {
    const user = await connectNewUser("Reed Reader");
    await fill(user, "read", RATE_LIMITS.read - 1);
    // The last place: one call, counted once (not again at the gate).
    expect((await callTool(user.token, "view_draft", {})).result?.isError).toBeFalsy();
    const refused = await callTool(user.token, "view_draft", {});
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content[0]?.text).toMatch(/^Rate limit reached: this user has made 120 reads in the last minute.*view_draft did nothing.*try again in \d+ second\(s\)/);
    // The write limit is separate.
    expect((await callTool(user.token, "add_to_draft", { items: [ITEM] })).result?.isError).toBeFalsy();
  });

  it("limits the searches that call Workers AI on their own, before they reach the database or the model", async () => {
    const user = await connectNewUser("Ada Asker");
    await fill(user, "ai");
    for (const [tool, args] of [["search_sales_policy", { question: "What is the returns window?" }], ["find_products", { looking_for: "tea" }]] as const) {
      const reply = await callTool(user.token, tool, args);
      expect(reply.result?.isError, tool).toBe(true);
      expect(reply.result?.content[0]?.text, tool).toMatch(/^Rate limit reached: this user has made 20 searches by meaning/);
    }
    expect((await callTool(user.token, "view_draft", {})).result?.isError).toBeFalsy();
  });

  it("answers other methods past the limit with a 429 and Retry-After", async () => {
    const user = await connectNewUser("Lister Lou");
    await fill(user, "read");
    const res = await post(user.token, "tools/list");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = (await res.json()) as { error: { code: number; message: string } };
    expect(body.error.message).toMatch(/^Rate limit reached: .*120 requests/);
  });

  it("counts the extension methods that change something as writes", async () => {
    const user = await connectNewUser("Subby Scriber");
    await useUp(user);
    for (const method of ["events/subscribe", "events/unsubscribe", "tasks/cancel", "tasks/update"]) {
      const res = await post(user.token, method, {});
      expect(res.status, method).toBe(429);
      expect(((await res.json()) as { error: { message: string } }).error.message, method).toContain(`${WRITE_LIMIT} changes`);
    }
    // Reads still work.
    expect((await post(user.token, "tools/list")).status).toBe(200);
  });
});
