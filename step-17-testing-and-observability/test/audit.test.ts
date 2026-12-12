// The audit log of tool calls (step 17, migration 0018, src/audit.ts): one
// row per call with the user, the tool, the time and the outcome, and never
// a secret or personal data. Against your step-17-dev branch.
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { recordToolCall } from "../src/audit";
import { forTenant } from "../src/db";
import { tenantForJob } from "../src/tenant";
import { userState, WRITE_LIMIT } from "../src/user-state";
import { callTool } from "./mcp";
import { connectNewUser } from "./oauth";
import { withOwnerDb } from "./owner-db";

interface AuditRow {
  org_id: string;
  audit_id: string;
  at: Date;
  user_id: string;
  request_id: string;
  tool: string;
  outcome: string;
  duration_ms: number;
  error_code: string | null;
}

describe.skipIf(!env.DATABASE_URL)("the audit log", () => {
  const companies: string[] = [];
  afterAll(async () => {
    // Test rows only. The connector can't delete audit rows; the owner can.
    if (companies.length) await withOwnerDb((db) => db.query("DELETE FROM audit_log WHERE org_id = ANY($1)", [companies]));
  });

  async function newUser(name: string) {
    const user = await connectNewUser(name);
    companies.push(user.orgId);
    return user;
  }

  // The rows are written in the background, after the reply: wait for them.
  async function rowsFor(orgId: string, count: number): Promise<AuditRow[]> {
    for (let i = 0; i < 40; i++) {
      const { rows } = await withOwnerDb((db) => db.query<AuditRow>("SELECT * FROM audit_log WHERE org_id = $1 ORDER BY audit_id", [orgId]));
      if (rows.length >= count) return rows;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Fewer than ${count} audit rows for the test company.`);
  }

  it("records who called which tool, when, and how it ended", async () => {
    const user = await newUser("Audrey Auditor");
    const before = Date.now();
    await callTool(user.token, "list_my_companies", {});
    await callTool(user.token, "add_to_draft", { items: [{ product: "Saffron 1g", quantity: 1 }] });
    // A refusal: the confirmation token is forged.
    await callTool(user.token, "clear_draft", { confirmation_token: "forged", confirm: "CLEAR" }, undefined, { confirm: false });
    const rows = await rowsFor(user.orgId, 3);
    // Written in the background, so not necessarily in call order.
    expect(rows.map((r) => `${r.tool} ${r.outcome}`).sort()).toEqual(["add_to_draft ok", "clear_draft refused", "list_my_companies ok"]);
    for (const r of rows) {
      expect(r.user_id).toBe(user.userId);
      expect(r.request_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.at.getTime()).toBeGreaterThanOrEqual(before - 5_000);
      expect(r.duration_ms).toBeGreaterThanOrEqual(0);
      expect(r.error_code).toBeNull();
    }
  });

  it("records a confirmation request, and holds no personal data or secret", async () => {
    const user = await newUser("Penny Private");
    const invited = `private-${crypto.randomUUID()}@example.com`;
    // Asks to confirm, then (callTool plays the user) confirms.
    // (A first save needs the currency, step 17, or it is refused before asking.)
    await callTool(user.token, "update_company_settings", { currency: "USD", sales_threshold: 1 });
    // Takes an email: personal data that must not reach the log.
    await callTool(user.token, "invite_member", { email: invited });
    const rows = await rowsFor(user.orgId, 4);
    const seen = rows.map((r) => `${r.tool} ${r.outcome}`);
    // Each tool asks, then runs once confirmed (step 17: invite_member asks too).
    expect(seen).toHaveLength(4);
    expect(seen).toContain("update_company_settings input_required");
    expect(seen.filter((s) => s.startsWith("update_company_settings "))).toHaveLength(2);
    expect(seen.filter((s) => s.startsWith("invite_member ")).sort()).toEqual(["invite_member input_required", "invite_member ok"]);
    const stored = JSON.stringify(rows);
    for (const forbidden of [invited, user.email, "Penny Private", user.token, env.BETTER_AUTH_SECRET, env.REQUEST_STATE_KEY]) {
      expect(stored).not.toContain(forbidden);
    }
    // And no column could hold them: the table has only these.
    const { rows: columns } = await withOwnerDb((db) =>
      db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_log' ORDER BY ordinal_position"),
    );
    expect(columns.map((c) => c.column_name)).toEqual(["org_id", "audit_id", "at", "user_id", "request_id", "tool", "outcome", "duration_ms", "error_code"]);
  });

  it("records calls the rate limit refused", async () => {
    const user = await newUser("Rita Ratelimit");
    await Promise.all(Array.from({ length: WRITE_LIMIT }, () => userState(user).takeWrite()));
    await callTool(user.token, "add_to_draft", { items: [{ product: "Saffron 1g", quantity: 1 }] });
    const [row] = await rowsFor(user.orgId, 1);
    expect(row).toMatchObject({ tool: "add_to_draft", outcome: "rate_limited" });
  });

  it("keeps an error's code, never its message", async () => {
    const user = await newUser("Fay Failure");
    const ctx = (await tenantForJob(env.AUTH_DB, user.orgId))!;
    const me = { ...ctx, userId: user.userId, requestId: crypto.randomUUID() };
    await recordToolCall(me, { tool: "list_orders", outcome: "failed", durationMs: 12, errorCode: "23505" });
    await recordToolCall(me, { tool: "list_orders", outcome: "failed", durationMs: 12, errorCode: "duplicate key (email)=(a@b.c)" });
    const rows = await rowsFor(user.orgId, 2);
    expect(rows.map((r) => r.error_code)).toEqual(["23505", null]);
  });

  it("is append-only for the connector, and shows each company only its own rows", async () => {
    const a = await newUser("Ann Append");
    const b = await newUser("Bob Other");
    await callTool(a.token, "list_my_companies", {});
    await rowsFor(a.orgId, 1);
    const ctxA = (await tenantForJob(env.AUTH_DB, a.orgId))!;
    const ctxB = (await tenantForJob(env.AUTH_DB, b.orgId))!;
    for (const sql of ["UPDATE audit_log SET outcome = 'ok'", "DELETE FROM audit_log", "TRUNCATE audit_log"]) {
      await expect(forTenant(ctxA, (db) => db.query(sql)), sql).rejects.toMatchObject({ code: "42501" });
    }
    // Company B sees none of A's rows, and can't write one for A.
    const seen = await forTenant(ctxB, async (db) => (await db.query("SELECT count(*)::int AS n FROM audit_log WHERE org_id = $1", [a.orgId])).rows[0].n);
    expect(seen).toBe(0);
    await expect(
      forTenant(ctxB, (db) =>
        db.query("INSERT INTO audit_log (org_id, user_id, request_id, tool, outcome, duration_ms) VALUES ($1, 'x', 'x', 'list_orders', 'ok', 1)", [a.orgId]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    // A's row is still there, unchanged.
    expect((await rowsFor(a.orgId, 1))[0]).toMatchObject({ tool: "list_my_companies", outcome: "ok" });
  });

  it("refuses a value shaped like personal data, even from a bug", async () => {
    const user = await newUser("Shay Shape");
    const ctx = (await tenantForJob(env.AUTH_DB, user.orgId))!;
    await expect(
      forTenant(ctx, (db) =>
        db.query("INSERT INTO audit_log (org_id, user_id, request_id, tool, outcome, duration_ms) VALUES ($1, 'u', 'r', 'someone@example.com', 'ok', 1)", [user.orgId]),
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});
