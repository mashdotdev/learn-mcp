// One section per risk in SECURITY.md (section 7), each showing that risk's
// main attack fails now. The deeper suites each section names hold the rest
// of the proof; SECURITY.md's fix log lists both. Every test here runs
// without Neon, so this file is the quick check of the whole threat model.
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SUBSCRIPTIONS_PER_COMPANY, MAX_SUBSCRIPTIONS_PER_USER, companyEvents } from "../src/company-events";
import { useNetworkForTests } from "../src/event-consumer";
import { ruleRefusal } from "../src/orders";
import { decodeEventCursor, encodeEventCursor } from "../src/outbox";
import { userState } from "../src/user-state";
import { readAtMost } from "../src/webhooks";
import { WIDGET_CSP, WIDGETS } from "../src/widgets";
import { callMethod, callTool } from "./mcp";
import { BASE, browser, connectNewUser, removeMember, setRole } from "./oauth";

const READ_ONLY = "openid offline_access stockroom:read";
const READ_WRITE = "openid offline_access stockroom:read stockroom:write";
const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
const HOOK = "https://hooks.stockroom-test.example/stockroom";

// A raw /mcp request, for the HTTP status and headers.
function post(token: string, method: string, params: Record<string, unknown> = {}) {
  return exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}),
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
}

const ITEM = { product: "Saffron 1g", quantity: 1 };

describe("risk 1: prompt injection can't cause an unconfirmed, consequential write", () => {
  // More: test/confirmations.test.ts, test/untrusted.test.ts.
  it("a destructive call the model makes on its own only asks the person, and changes nothing", async () => {
    const user = await connectNewUser("Risk One");
    await callTool(user.token, "add_to_draft", { items: [ITEM] });
    // What an injected "clear the draft now" would make the model send.
    const reply = await callTool(user.token, "clear_draft", {}, undefined, { confirm: false });
    expect(reply.result?.structuredContent?.confirmation_required).toBe(true);
    expect((await userState(user).getDraft())?.items).toEqual([ITEM]);
  });

  it("marks the destructive tools so hosts show their own approval too", async () => {
    const user = await connectNewUser("Risk One Hints");
    const { result } = await callMethod<{ tools: { name: string; annotations?: { destructiveHint?: boolean } }[] }>(user.token, "tools/list");
    const hint = (name: string) => result!.tools.find((t) => t.name === name)?.annotations?.destructiveHint;
    for (const tool of ["remove_member", "bulk_import_orders", "clear_draft", "add_policy_document"]) expect(hint(tool), tool).toBe(true);
  });
});

describe("risk 2: a token carries only the scopes it was granted", () => {
  // More: test/scopes.test.ts (audience, issuer, expiry, every tool).
  it("refuses a write with a read-only token, and an admin tool without the admin step-up", async () => {
    const reader = await connectNewUser("Risk Two Reader", READ_ONLY);
    const write = await post(reader.token, "tools/call", { name: "add_to_draft", arguments: { items: [ITEM] } });
    expect(write.status).toBe(403);
    expect(write.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');
    expect(write.headers.get("WWW-Authenticate")).toContain("stockroom:write");

    const writer = await connectNewUser("Risk Two Writer", READ_WRITE);
    const admin = await post(writer.token, "tools/call", { name: "update_company_settings", arguments: { sales_threshold: 1 } });
    expect(admin.status).toBe(403);
    expect(admin.headers.get("WWW-Authenticate")).toContain("stockroom:admin");
  });

  it("refuses a token that isn't ours", async () => {
    const res = await post("eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.", "tools/list");
    expect(res.status).toBe(401);
  });
});

describe("risk 3: webhooks can't be used to make the server send traffic", () => {
  // More: test/event-outbox.test.ts (private addresses, redirects, verification).
  let restore: (() => void) | undefined;
  afterEach(() => restore?.());

  // A network that records every lookup and request and answers like a
  // willing receiver.
  function recordingNetwork() {
    const seen: string[] = [];
    restore = useNetworkForTests({
      resolve: async (host) => (seen.push(`dns ${host}`), ["93.184.215.14"]),
      fetch: async (input, init) => {
        seen.push(`post ${String(input)}`);
        const body = JSON.parse(String(init?.body ?? "{}")) as { type?: string; challenge?: string };
        return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response("ok");
      },
    });
    return seen;
  }

  const fill = async (orgId: string, owners: string[]) => {
    const stub = companyEvents(orgId);
    for (const [n, userId] of owners.entries()) {
      await stub.upsert({ id: `sub_fill_${n}`, orgId, userId, name: "order.created", arguments: {}, url: `${HOOK}/${n}`, secret: SECRET, expiresAt: Date.now() + 3_600_000, startAt: 0, replay: [] });
    }
  };
  const subscribe = (token: string) => callMethod(token, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: HOOK, secret: SECRET } });

  it("checks the user's cap before any DNS lookup or verification request", async () => {
    const user = await connectNewUser("Risk Three Capped");
    await fill(user.orgId, Array(MAX_SUBSCRIPTIONS_PER_USER).fill(user.userId));
    const seen = recordingNetwork();
    const reply = await subscribe(user.token);
    expect(reply.error?.code).toBe(-32025);
    expect(seen).toEqual([]);
  });

  it("caps a whole company too, also before sending anything", async () => {
    const user = await connectNewUser("Risk Three Company");
    await fill(user.orgId, Array.from({ length: MAX_SUBSCRIPTIONS_PER_COMPANY }, (_, n) => `colleague-${n % 10}`));
    const seen = recordingNetwork();
    const reply = await subscribe(user.token);
    expect(reply.error?.code).toBe(-32025);
    expect(reply.error?.data).toEqual({ limit: "company_subscriptions" });
    expect(seen).toEqual([]);
  });

  it("reads at most 4 KB of a receiver's answer, and stops pulling the rest", async () => {
    let pulled = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024).fill(65));
        if (pulled > 10_000) controller.close();
      },
    });
    const text = await readAtMost(new Response(huge), 4096);
    expect(text).toHaveLength(4096);
    expect(pulled).toBeLessThan(10);
  });

  it("gives receivers a cursor with no company or user ID in it, which only its owner can use", () => {
    const owner = { orgId: "org-risk-three", userId: "user-risk-three" };
    const cursor = encodeEventCursor(owner, "order.created", 42);
    const visible = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    expect(visible).not.toContain(owner.orgId);
    expect(visible).not.toContain(owner.userId);
    expect(decodeEventCursor(owner, "order.created", cursor)).toBe(42);
    // Someone else's, a moved place, and the old readable format: not ours.
    expect(decodeEventCursor({ ...owner, userId: "someone-else" }, "order.created", cursor)).toBeNull();
    const moved = btoa(visible.replace('"s":42', '"s":1')).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(decodeEventCursor(owner, "order.created", moved)).toBeNull();
    const v1 = btoa(JSON.stringify({ v: 1, o: owner.orgId, u: owner.userId, n: "order.created", s: 42 }));
    expect(decodeEventCursor(owner, "order.created", v1)).toBeNull();
  });
});

describe("risks 4 and 5: no second way in through Better Auth's organization endpoints", () => {
  // The audit trail for risk 4: test/audit.test.ts.
  const blocked = [
    "create",
    "update-member-role",
    "remove-member",
    "invite-member",
    "delete",
    "update",
    "leave",
    "add-member",
    "cancel-invitation",
  ];

  it("refuses every organization endpoint our pages don't use, before Better Auth sees it", async () => {
    // A signed-in browser: it has a session cookie, which is all these need.
    const call = browser();
    await call("/api/auth/sign-up/email", { json: { name: "Risk Four", email: `risk4-${crypto.randomUUID()}@example.com`, password: "correct-horse-battery" } });
    for (const path of blocked) {
      const res = await call(`/api/auth/organization/${path}`, { json: { name: "Second company", slug: `x-${crypto.randomUUID()}`, organizationId: "x", memberIdOrEmail: "x", role: "admin", email: "x@example.com" }, allowError: true });
      expect(res.status, path).toBe(404);
    }
    // The ones the sign-in pages use still reach Better Auth.
    const list = await call("/api/auth/organization/list", { allowError: true });
    expect(list.status).toBe(200);
  });

  it("warns on the consent page when the app runs on this computer (localhost)", async () => {
    const page = await (await exports.default.fetch(`${BASE}/consent`)).text();
    expect(page).toContain("localhost-warning");
    expect(page).toContain("Any program on this computer could be the one asking");
  });

  it("limits client registration per IP address", async () => {
    const call = browser("203.0.113.77");
    const register = () =>
      call("/api/auth/oauth2/register", {
        json: { client_name: "Fake Claude", redirect_uris: ["http://localhost:9999/cb"], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] },
        allowError: true,
      });
    const statuses: number[] = [];
    for (let n = 0; n < 12; n++) statuses.push((await register()).status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  });
});

describe("risk 6: every kind of call has a per-user limit", () => {
  // More: test/rate-limit.test.ts.
  it("answers 429 with Retry-After once a user has used up their reads", async () => {
    const user = await connectNewUser("Risk Six");
    await Promise.all(Array.from({ length: 120 }, () => userState(user).take("read")));
    const res = await post(user.token, "tools/list");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^\d+$/);
  });
});

describe("risk 7: one company never reaches another's data", () => {
  // More: test/tenancy/cross-tenant.test.ts (every tool, guessed IDs,
  // caches, row-level security) and test/confirmations.test.ts.
  it("refuses a confirmation sealed for company A when a user of company B sends it", async () => {
    const a = await connectNewUser("Risk Seven A");
    const b = await connectNewUser("Risk Seven B");
    await callTool(a.token, "add_to_draft", { items: [ITEM] });
    const asked = (await callTool(a.token, "clear_draft", {}, undefined, { confirm: false })).result?.structuredContent;
    await callTool(b.token, "add_to_draft", { items: [ITEM] });
    const replay = await callTool(b.token, "clear_draft", { confirmation_token: asked?.confirmation_token, confirm: asked?.confirm_word }, undefined, { confirm: false });
    expect(replay.result?.isError).toBe(true);
    expect((await userState(b).getDraft())?.items).toEqual([ITEM]);
  });

  it("never lists another company", async () => {
    const a = await connectNewUser("Risk Seven Lister");
    const b = await connectNewUser("Risk Seven Other");
    const companies = (await callTool(a.token, "list_my_companies", {})).result?.structuredContent?.companies as { name: string }[];
    expect(companies.map((c) => c.name)).toEqual(["Risk Seven Lister's company"]);
    expect(JSON.stringify(companies)).not.toContain("Risk Seven Other");
    expect(JSON.stringify(companies)).not.toContain(b.orgId);
  });
});

describe("risk 8: authority is re-checked on every call", () => {
  // More: the import, report Workflow and delivery tests in SECURITY.md
  // section 8, and test/service-identity.test.ts.
  it("refuses a removed member on their very next call, with the same token", async () => {
    const user = await connectNewUser("Risk Eight Removed");
    await removeMember(user);
    const res = await post(user.token, "tools/call", { name: "view_draft", arguments: {} });
    expect(res.status).toBe(403);
  });

  it("refuses an admin action from an admin demoted since connecting", async () => {
    const user = await connectNewUser("Risk Eight Demoted");
    await setRole(user, "member");
    const reply = await callTool(user.token, "update_company_settings", { sales_threshold: 1 });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0]?.text).toMatch(/admin/i);
  });
});

describe("risk 9: errors tell the model what to do, not how the server is built", () => {
  it("names the kind of database rule a refused order broke, never the rule itself", () => {
    for (const code of ["23505", "23503", "23514", "23502", "23P01"]) {
      const text = ruleRefusal(code);
      expect(text).toMatch(/^The database refused this order because /);
      expect(text).not.toMatch(/_(key|fkey|check|pkey|idx)\b|constraint/i);
    }
  });

  it("never puts a constraint's name into tool text", () => {
    for (const [file, code] of Object.entries(env.SOURCE_FILES)) {
      // Allowed only inside a log line.
      const outside = code.split("\n").filter((l) => /\.constraint\b/.test(l) && !/console\.|constraint: /.test(l));
      expect(outside, file).toEqual([]);
    }
  });

  it("answers an unknown tool without internals", async () => {
    const user = await connectNewUser("Risk Nine");
    const text = JSON.stringify(await callTool(user.token, "no_such_tool", {}));
    expect(text).not.toMatch(/at \w+ \(|\.ts:\d+|node_modules/);
  });
});

describe("risk 10: secrets stay secret", () => {
  // More: test/secrets.test.ts (code, config, logs, errors), and the
  // rotation runbook in SECURITY.md section 12.
  it("sends no secret in any discovery answer", async () => {
    const user = await connectNewUser("Risk Ten");
    const text = JSON.stringify([await callMethod(user.token, "tools/list"), await callMethod(user.token, "resources/list")]);
    for (const secret of [env.BETTER_AUTH_SECRET, env.REQUEST_STATE_KEY]) expect(text.includes(secret)).toBe(false);
  });
});

describe("risk 11: widgets can't load, send or frame anything", () => {
  // More: test/untrusted.test.ts (no HTML sinks in widget code).
  it("declares an empty Content Security Policy on every widget", async () => {
    const user = await connectNewUser("Risk Eleven");
    for (const widget of WIDGETS) {
      const { result } = await callMethod<{ contents: { _meta?: { ui?: { csp?: unknown } } }[] }>(user.token, "resources/read", { uri: widget.uri }, widget.uri);
      expect(result?.contents[0]?._meta?.ui?.csp, widget.uri).toEqual(WIDGET_CSP);
    }
    expect(Object.values(WIDGET_CSP).every((list) => list.length === 0)).toBe(true);
  });
});
