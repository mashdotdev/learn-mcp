// Bulk order imports (step 12): the producer's half.
//
// bulk_import_orders records the import in Neon, puts its rows on the queue, 50
// to a message, and answers. The queue's consumer (src/import-consumer.ts) saves
// the orders later.
import { env } from "cloudflare:workers";
import type { CsvRow } from "./csv";
import { forTenant } from "./db";
import { type TenantContext, type TenantEnvelope, tenantEnvelope } from "./tenant";

const ROWS_PER_MESSAGE = 50;

// Sending the same file again after this long re-sends its rows, in case the
// first messages were lost. A message that is retried to the end takes about
// 4 minutes. If the first ones do turn up too, the consumer skips rows that
// are already done.
const RESEND_AFTER_MINUTES = 15;

// What one queue message holds. No role and no database: the consumer looks
// both up when it runs, because they may have changed by then.
export interface ImportMessage {
  v: 1;
  tenant: TenantEnvelope;
  importId: string;
  rows: CsvRow[];
}

export type StartOutcome = "started" | "resumed" | "already_running" | "already_finished";

export type StartResult =
  | { ok: true; importId: string; outcome: StartOutcome }
  | { ok: false; reason: "colleague" | "not_queued" };

async function hashRows(rows: CsvRow[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(rows)));
  return Buffer.from(digest).toString("hex");
}

// Records the import, or finds the one already made from this file.
async function recordImport(ctx: TenantContext, rows: CsvRow[]): Promise<StartResult> {
  const fileHash = await hashRows(rows);
  return forTenant(ctx, async (db): Promise<StartResult> => {
    const added = await db.query<{ import_id: string }>(
      `INSERT INTO imports (org_id, import_id, started_by, file_hash, total_rows)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, file_hash) DO NOTHING
       RETURNING import_id`,
      [ctx.orgId, crypto.randomUUID(), ctx.userId, fileHash, rows.length],
    );
    if (added.rows[0]) return { ok: true, importId: added.rows[0].import_id, outcome: "started" };

    // FOR UPDATE: of two calls at once, only one resumes it.
    const found = await db.query<{ import_id: string; started_by: string; status: string; overdue: boolean }>(
      `SELECT import_id, started_by, status,
              queued_at < now() - make_interval(mins => $3) AS overdue
       FROM imports WHERE org_id = $1 AND file_hash = $2 FOR UPDATE`,
      [ctx.orgId, fileHash, RESEND_AFTER_MINUTES],
    );
    const existing = found.rows[0]!;
    if (existing.started_by !== ctx.userId) return { ok: false, reason: "colleague" };
    const importId = existing.import_id;
    if (existing.status === "finished") return { ok: true, importId, outcome: "already_finished" };
    if (existing.status === "running" && !existing.overdue) return { ok: true, importId, outcome: "already_running" };

    await db.query(
      `UPDATE imports SET status = 'running', reason = NULL, queued_at = now()
       WHERE org_id = $1 AND import_id = $2`,
      [ctx.orgId, importId],
    );
    return { ok: true, importId, outcome: "resumed" };
  });
}

async function sendRows(ctx: TenantContext, importId: string, rows: CsvRow[]): Promise<void> {
  const messages: { body: ImportMessage }[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) {
    messages.push({ body: { v: 1, tenant: tenantEnvelope(ctx), importId, rows: rows.slice(i, i + ROWS_PER_MESSAGE) } });
  }
  // At most 10 messages, from a file of at most 50 KB: inside one sendBatch's
  // limits of 100 messages and 256 KB.
  await env.ORDER_IMPORTS.sendBatch(messages);
}

export async function startImport(ctx: TenantContext, rows: CsvRow[]): Promise<StartResult> {
  // Committed before anything is sent, so a consumer always finds its import.
  const result = await recordImport(ctx, rows);
  if (!result.ok || (result.outcome !== "started" && result.outcome !== "resumed")) return result;
  try {
    await sendRows(ctx, result.importId, rows);
  } catch (err) {
    console.error(
      JSON.stringify({ event: "import_not_queued", ...tenantEnvelope(ctx), importId: result.importId, error: (err as Error).name }),
    );
    // Some messages may have been sent all the same. The consumer ignores an
    // import that isn't running, and sending the file again resumes it.
    await forTenant(ctx, (db) =>
      db.query(
        `UPDATE imports SET status = 'failed', reason = 'Its rows could not be put in the queue.'
         WHERE org_id = $1 AND import_id = $2 AND status = 'running'`,
        [ctx.orgId, result.importId],
      ),
    );
    return { ok: false, reason: "not_queued" };
  }
  return result;
}
