// Confirmations for destructive tools (SECURITY.md risk 1).
//
// remove_member is the tool under test: it needs only D1, so these tests run
// without Neon. Every confirmed tool goes through the same confirmFirst()
// (src/confirm.ts); the others are covered by their own tests through
// test/mcp.ts, which plays a user who confirms.
//
// Each refusal is checked two ways: the reply says why, and the member is
// still in the company afterwards.
import { env, exports } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createAuth, ORG_CLAIM } from "../src/auth";
import { CONFIRM_KEY, confirmationBinding, confirmationCodec, LINK_KEY } from "../src/confirm";
import { deleteCompanyRows } from "./inventory-db";
import { callTool } from "./mcp";
import { type Connection, connectNewUser, setRole } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";
const FORM_CLIENT = { elicitation: { form: {} } };

interface Reply {
  result?: {
    resultType?: string;
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    inputRequests?: Record<string, { method: string; params: { mode?: string; message: string; requestedSchema: Record<string, unknown> } }>;
    requestState?: string;
  };
  error?: unknown;
}

// One raw tools/call, so a test controls every part of a retry: the
// arguments, inputResponses and requestState.
let nextId = 1;
async function call(
  token: string,
  name: string,
  args: Record<string, unknown>,
  retry: { inputResponses?: Record<string, unknown>; requestState?: string } = {},
  capabilities: Record<string, unknown> = FORM_CLIENT,
): Promise<Reply> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      // A retry is a new request, with a new id (spec: MRTR).
      id: nextId++,
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
        name,
        arguments: args,
        ...retry,
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return JSON.parse(json ?? "{}") as Reply;
}

const accepted = (word: string) => ({ [CONFIRM_KEY]: { action: "accept", content: { [CONFIRM_KEY]: word } } });
const textOf = (r: Reply) => r.result?.content?.map((c) => c.text).join("\n") ?? "";

async function addMember(orgId: string, userId: string, role = "staff") {
  await env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}
async function isMember(orgId: string, userId: string): Promise<boolean> {
  const row = await env.AUTH_DB.prepare(`select 1 from "member" where "organizationId" = ? and "userId" = ?`).bind(orgId, userId).first();
  return row !== null;
}

// A manager with a fresh staff member to remove. (Called "admin" in these
// tests for short: the manager role holds the admin rights.)
async function adminWithMember(name: string): Promise<{ admin: Connection; target: Connection }> {
  const [admin, target] = await Promise.all([connectNewUser(`${name} Manager`), connectNewUser(`${name} Target`)]);
  await addMember(admin.orgId, target.userId);
  return { admin, target };
}

// A token for `who` in `company`, after adding them to it: what they would
// get by connecting and choosing that company. Signed with the server's key.
async function tokenIn(who: Connection, company: Connection, role = "manager"): Promise<string> {
  await addMember(company.orgId, who.userId, role);
  const claims = JSON.parse(atob(who.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  const { token } = await createAuth(env).api.signJWT({ body: { payload: { ...claims, [ORG_CLAIM]: company.orgId } } });
  return token;
}

// Asks to remove `target` with a form, and returns the sealed state.
async function askToRemove(admin: Connection, target: Connection): Promise<string> {
  const first = await call(admin.token, "remove_member", { email: target.email });
  expect(first.result?.resultType).toBe("input_required");
  return first.result!.requestState!;
}

describe("form confirmation (input_required)", () => {
  it("asks first, says exactly what will happen, and asks only for the email to type", async () => {
    const { admin, target } = await adminWithMember("Form Ask");
    const first = await call(admin.token, "remove_member", { email: target.email });

    expect(first.result?.resultType).toBe("input_required");
    expect(first.result?.requestState).toMatch(/^v1\./);
    const ask = first.result?.inputRequests?.[CONFIRM_KEY];
    expect(ask?.method).toBe("elicitation/create");
    expect(ask?.params.mode).toBe("form");
    expect(ask?.params.message).toContain(`Remove ${target.email.toLowerCase()} (staff) from this company`);
    // One plain text field, the word to type: never a password, token or
    // payment detail (spec: those need URL mode).
    expect(ask?.params.requestedSchema).toEqual({
      type: "object",
      properties: { [CONFIRM_KEY]: { type: "string", title: expect.any(String), description: expect.any(String), minLength: 1, maxLength: 254 } },
      required: [CONFIRM_KEY],
    });
    expect(JSON.stringify(ask)).not.toMatch(/password|secret|card|cvv|api[_ -]?key|access[_ -]?token/i);
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("acts once the user accepts with the right word", async () => {
    const { admin, target } = await adminWithMember("Form Yes");
    const requestState = await askToRemove(admin, target);
    const done = await call(admin.token, "remove_member", { email: target.email }, { requestState, inputResponses: accepted(target.email.toUpperCase()) });
    expect(done.result?.isError).toBeFalsy();
    expect(done.result?.structuredContent).toEqual({ email: target.email.toLowerCase(), role: "staff" });
    expect(await isMember(admin.orgId, target.userId)).toBe(false);
  });

  it("changes nothing when the user declines or cancels", async () => {
    const { admin, target } = await adminWithMember("Form No");
    for (const action of ["decline", "cancel"]) {
      const requestState = await askToRemove(admin, target);
      const reply = await call(admin.token, "remove_member", { email: target.email }, { requestState, inputResponses: { [CONFIRM_KEY]: { action } } });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.structuredContent).toEqual({ confirmation_refused: action });
    }
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses when what was typed doesn't match", async () => {
    const { admin, target } = await adminWithMember("Form Typo");
    const requestState = await askToRemove(admin, target);
    const reply = await call(admin.token, "remove_member", { email: target.email }, { requestState, inputResponses: accepted("yes") });
    expect(reply.result?.structuredContent).toEqual({ confirmation_refused: "not_matching" });
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("asks again when the retry carries the state but no answer", async () => {
    const { admin, target } = await adminWithMember("Form Again");
    const requestState = await askToRemove(admin, target);
    const reply = await call(admin.token, "remove_member", { email: target.email }, { requestState, inputResponses: {} });
    expect(reply.result?.resultType).toBe("input_required");
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });
});

describe("refused retries: the state is missing, changed, expired or someone else's", () => {
  it("refuses an answer with no requestState (a forged 'yes')", async () => {
    const { admin, target } = await adminWithMember("No State");
    const reply = await call(admin.token, "remove_member", { email: target.email }, { inputResponses: accepted(target.email) });
    expect(reply.result?.structuredContent).toEqual({ confirmation_refused: "missing" });
    expect(textOf(reply)).toContain("Nothing was changed");
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses a requestState that was altered", async () => {
    const { admin, target } = await adminWithMember("Altered");
    const requestState = await askToRemove(admin, target);
    // Flip one character of the MAC, then of the body.
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    for (const changed of [flip(requestState, requestState.length - 2), flip(requestState, 6), "v1.not-a-seal.at-all"]) {
      const reply = await call(admin.token, "remove_member", { email: target.email }, { requestState: changed, inputResponses: accepted(target.email) });
      expect(reply.result?.structuredContent).toEqual({ confirmation_refused: "altered" });
    }
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses an expired requestState", async () => {
    const { admin, target } = await adminWithMember("Expired");
    // Sealed exactly as the server would, for this admin, company, tool and
    // arguments, but already past its expiry.
    const binding = await confirmationBinding(admin, "remove_member", { email: target.email });
    const expired = await confirmationCodec(binding, -5).mint({ via: "form" }, {} as ServerContext);
    const reply = await call(admin.token, "remove_member", { email: target.email }, { requestState: expired, inputResponses: accepted(target.email) });
    expect(reply.result?.structuredContent).toEqual({ confirmation_refused: "expired" });
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses a confirmation sent back with different arguments", async () => {
    const { admin, target } = await adminWithMember("Swapped");
    const other = await connectNewUser("Swapped Other Target");
    await addMember(admin.orgId, other.userId);
    // Confirmed for target, retried for other.
    const requestState = await askToRemove(admin, target);
    const reply = await call(admin.token, "remove_member", { email: other.email }, { requestState, inputResponses: accepted(other.email) });
    expect(reply.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect(await isMember(admin.orgId, other.userId)).toBe(true);
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses a confirmation replayed by another admin of the same company", async () => {
    const { admin, target } = await adminWithMember("Colleague");
    const colleague = await connectNewUser("Colleague Admin");
    const colleagueToken = await tokenIn(colleague, admin);
    const requestState = await askToRemove(admin, target);
    const reply = await call(colleagueToken, "remove_member", { email: target.email }, { requestState, inputResponses: accepted(target.email) });
    expect(reply.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const { admin, target } = await adminWithMember("Company A");
    // Another company, whose admin can also remove the same person (they
    // belong to both), so only the seal stands between them.
    const otherAdmin = await connectNewUser("Company B Admin");
    await addMember(otherAdmin.orgId, target.userId);
    const requestState = await askToRemove(admin, target);

    const replayed = await call(otherAdmin.token, "remove_member", { email: target.email }, { requestState, inputResponses: accepted(target.email) });
    expect(replayed.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect(await isMember(otherAdmin.orgId, target.userId)).toBe(true);
    expect(await isMember(admin.orgId, target.userId)).toBe(true);

    // The same user, in the other company: still refused, because the seal
    // names the company as well as the person.
    const sameUserElsewhere = await tokenIn(admin, otherAdmin);
    const moved = await call(sameUserElsewhere, "remove_member", { email: target.email }, { requestState, inputResponses: accepted(target.email) });
    expect(moved.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect(await isMember(otherAdmin.orgId, target.userId)).toBe(true);
  });

  it("asks nobody to confirm what they aren't allowed to do", async () => {
    const { admin, target } = await adminWithMember("Staff");
    await setRole(admin, "staff");
    const reply = await call(admin.token, "remove_member", { email: target.email });
    expect(reply.result?.resultType).not.toBe("input_required");
    expect(textOf(reply)).toContain("Forbidden (403)");
  });
});

// AGENTS.md "Authority at run time": a confirmation can wait minutes between
// its two rounds, so the confirmed round re-checks who the user is NOW. A
// valid seal never stands in for a current role.
describe("authority at run time: removed or demoted between asking and confirming", () => {
  it("refuses the confirmed call of a manager demoted meanwhile", async () => {
    const { admin, target } = await adminWithMember("Demoted Mid");
    const requestState = await askToRemove(admin, target);
    await setRole(admin, "staff");
    const reply = await call(admin.token, "remove_member", { email: target.email }, { requestState, inputResponses: accepted(target.email) });
    expect(textOf(reply)).toContain("Forbidden (403)");
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses the confirmed call of a manager removed meanwhile, at the door", async () => {
    const { admin, target } = await adminWithMember("Removed Mid");
    // A second manager, so the company keeps one.
    const other = await connectNewUser("Removed Mid Other");
    await addMember(admin.orgId, other.userId, "manager");
    const token = (await confirmLater(admin.token, { email: target.email })).result?.structuredContent?.confirmation_token;
    await env.AUTH_DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(admin.userId, admin.orgId).run();
    const reply = await confirmLater(admin.token, { email: target.email, confirmation_token: token, confirm: target.email });
    // The /mcp gate re-reads membership on every request, so the tool never runs.
    expect(reply.result).toBeUndefined();
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });
});

// The other request kinds a removed member might still try with a token they
// hold: listing and reading are refused at the same door as tools.
describe("authority at run time: a removed member's other calls", () => {
  it("refuses every one with 403, whatever it names", async () => {
    const { admin } = await adminWithMember("Leaver");
    const leaver = await connectNewUser("Leaver Two");
    const token = await tokenIn(leaver, admin, "staff");
    await env.AUTH_DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(leaver.userId, admin.orgId).run();
    for (const [method, params, name] of [
      ["tools/list", {}, undefined],
      ["resources/list", {}, undefined],
      ["resources/read", { uri: "ui://stockroom/plan-usage.html" }, "ui://stockroom/plan-usage.html"],
      ["tools/call", { name: "list_my_companies", arguments: {} }, "list_my_companies"],
    ] as const) {
      const response = await exports.default.fetch("http://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": PROTOCOL_VERSION,
          "Mcp-Method": method,
          ...(name ? { "Mcp-Name": name } : {}),
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method,
          params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} } },
        }),
      });
      expect(response.status, method).toBe(403);
    }
  });
});

const confirmLater = (token: string, args: Record<string, unknown>) => callTool(token, "remove_member", args, {}, { confirm: false });

describe("two-call fallback, for clients without form elicitation", () => {
  it("first returns a summary and a sealed token, and does nothing", async () => {
    const { admin, target } = await adminWithMember("Plain Ask");
    const first = await confirmLater(admin.token, { email: target.email });
    expect(first.result?.isError).toBe(true);
    expect(first.result?.resultType).not.toBe("input_required");
    expect(first.result?.structuredContent).toMatchObject({
      confirmation_required: true,
      confirm_word: target.email.toLowerCase(),
      confirmation_token: expect.stringMatching(/^v1\./),
      summary: expect.stringContaining(`Remove ${target.email.toLowerCase()} (staff)`),
    });
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("acts on the second call with the token and the typed word", async () => {
    const { admin, target } = await adminWithMember("Plain Yes");
    const token = (await confirmLater(admin.token, { email: target.email })).result?.structuredContent?.confirmation_token;
    const done = await confirmLater(admin.token, { email: target.email, confirmation_token: token, confirm: target.email });
    expect(done.result?.isError).toBeFalsy();
    expect(await isMember(admin.orgId, target.userId)).toBe(false);
  });

  it("refuses the token without the typed word, with the wrong word, or altered", async () => {
    const { admin, target } = await adminWithMember("Plain Bad");
    const token = (await confirmLater(admin.token, { email: target.email })).result?.structuredContent?.confirmation_token as string;
    const noWord = await confirmLater(admin.token, { email: target.email, confirmation_token: token });
    expect(noWord.result?.content[0]?.text).toContain("send confirm");
    const wrong = await confirmLater(admin.token, { email: target.email, confirmation_token: token, confirm: "yes" });
    expect(wrong.result?.structuredContent).toEqual({ confirmation_refused: "not_matching" });
    const altered = await confirmLater(admin.token, { email: target.email, confirmation_token: `${token.slice(0, -3)}AAA`, confirm: target.email });
    expect(altered.result?.structuredContent).toEqual({ confirmation_refused: "altered" });
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });

  it("refuses a token replayed by a user from another company", async () => {
    const { admin, target } = await adminWithMember("Plain A");
    const otherAdmin = await connectNewUser("Plain B Admin");
    await addMember(otherAdmin.orgId, target.userId);
    const token = (await confirmLater(admin.token, { email: target.email })).result?.structuredContent?.confirmation_token;
    const replayed = await confirmLater(otherAdmin.token, { email: target.email, confirmation_token: token, confirm: target.email });
    expect(replayed.result?.structuredContent).toEqual({ confirmation_refused: "mismatch" });
    expect(await isMember(otherAdmin.orgId, target.userId)).toBe(true);
  });

  it("won't take a form's requestState as a token", async () => {
    const { admin, target } = await adminWithMember("Wrong Path");
    const requestState = await askToRemove(admin, target);
    const reply = await confirmLater(admin.token, { email: target.email, confirmation_token: requestState, confirm: target.email });
    expect(reply.result?.structuredContent).toEqual({ confirmation_refused: "wrong_path" });
    expect(await isMember(admin.orgId, target.userId)).toBe(true);
  });
});

// Decisions that belong on the approval page (test/approval-page.test.ts), in
// an app that can open a link for the user.
describe.skipIf(!env.DATABASE_URL)("opening the approval page (URL elicitation)", () => {
  it("asks the app to open the page, and never takes 'I opened it' as a decision", async () => {
    const c = await connectNewUser("Link Opener");
    const url = { elicitation: { url: {} } };
    const args = { currency: "USD", approval_threshold: 5000 };
    const first = await call(c.token, "update_company_settings", args, {}, url);
    expect(first.result?.resultType).toBe("input_required");
    expect(first.result?.inputRequests?.[LINK_KEY]?.params).toMatchObject({ mode: "url", url: expect.stringContaining("/approve?request=") });
    for (const [action, says] of [["accept", "hasn't decided there"], ["decline", "didn't open"]] as const) {
      const retry = await call(c.token, "update_company_settings", args, { requestState: first.result!.requestState, inputResponses: { [LINK_KEY]: { action } } }, url);
      expect(retry.result?.isError, action).toBe(true);
      expect(textOf(retry), action).toContain(says);
    }
    expect((await callTool(c.token, "get_company_settings", {})).result?.structuredContent).toEqual({ settings: null });
    await deleteCompanyRows([c.orgId]);
  });
});

describe("what a seal is bound to", () => {
  it("binds the company, the user, the tool and a hash of the arguments, and nothing from the confirmation itself", async () => {
    const who = { orgId: "org-1", userId: "user-1" };
    const binding = await confirmationBinding(who, "remove_member", { email: "sam@example.com" });
    expect(binding.split("\n")).toEqual(["stockroom.confirm.v1", "org:org-1", "user:user-1", "tool:remove_member", expect.stringMatching(/^args:[0-9a-f]{64}$/)]);
    // The order of keys doesn't matter; the confirmation fields are left out.
    expect(await confirmationBinding(who, "t", { b: 1, a: { y: 2, x: 1 } })).toBe(await confirmationBinding(who, "t", { a: { x: 1, y: 2 }, b: 1, confirmation_token: "x", confirm: "y" }));
    expect(await confirmationBinding(who, "t", { a: 1 })).not.toBe(await confirmationBinding(who, "t", { a: 2 }));
  });

  it("doesn't put the company or user IDs in the state the client holds", async () => {
    const { admin, target } = await adminWithMember("Opaque");
    const requestState = await askToRemove(admin, target);
    const body = atob(requestState.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"));
    expect(body).not.toContain(admin.orgId);
    expect(body).not.toContain(admin.userId);
    expect(JSON.parse(body)).toEqual({ p: { via: "form" }, exp: expect.any(Number), b: expect.any(String) });
  });
});
