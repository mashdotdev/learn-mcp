// The audit log of tool calls (step 18, migration 0018).
//
// One row per tool call in the company's own database, under row-level
// security like every business row: the user's ID, the tool, the time, the
// outcome and how long it took. Never the arguments, the result, a name, an
// email or an error message: the table's CHECKs refuse anything that isn't
// an ID, a fixed word or a number, so personal data can't creep in later.
//
// Written after the reply is decided, in the background (waitUntil), so the
// audit never slows a tool down or turns a good answer into an error. The
// cost: if Neon is unreachable the row is lost. The tool_call log line that
// safely() writes for the same call is the second record, and an
// audit_not_written line says a row is missing.
import { waitUntil } from "cloudflare:workers";
import { forTenant } from "./db";
import type { TenantContext } from "./tenant";
import { string } from "zod";

export const AUDIT_OUTCOMES = ["ok", "refused", "input_required", "rate_limited", "plan_limited", "failed"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface AuditEntry {
  tool: string;
  outcome: AuditOutcome;
  durationMs: number;
  // For a failure only: a Postgres code or the error's class name.
  errorCode?: string | null;
}

// Only a code-shaped value is kept; anything else (a message, by mistake)
// becomes null rather than reaching the table, whose CHECK would refuse it.
function codeOnly(code: string | null | undefined): string | null {
  return code && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : null;
}

// Starts the write and returns at once. The promise is exported for tests.
export function recordToolCall(ctx: Parameters<typeof forTenant>[0] & Pick<TenantContext, "userId" | "requestId">, entry: AuditEntry): Promise<void> {
  const write = forTenant(ctx, async (db) => {
    await db.query(
      `INSERT INTO audit_log (org_id, user_id, request_id, tool, outcome, duration_ms, error_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [ctx.orgId, ctx.userId, ctx.requestId, entry.tool, entry.outcome, Math.max(0, Math.round(entry.durationMs)), codeOnly(entry.errorCode)],
    );
  }).catch((err: unknown) => {
    // The error's name and Postgres code only, as everywhere else.
    const e = err as { name?: string; code?: string };
    console.error(
      JSON.stringify({ event: "audit_not_written", orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, tool: entry.tool, error: e.name ?? "Error", code: e.code ?? null }),
    );
  });
  waitUntil(write);
  return write;
}