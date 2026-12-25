// Each company's own settings (book lesson 19.11): its currency, the purchase
// order amount at or above which a manager must approve (NOTES.md section 1),
// and the delivery lead time to assume for a supplier that hasn't set its own.
// Stored in Neon (db/migrations/0002_company_settings.sql) under row-level
// security, like every business row.
//
// No cache. Step 20 kept settings in Workers KV, which can be up to a minute
// stale after a change. Here the approval threshold decides whether a purchase
// order waits for a manager, so a stale value could send an order that should
// have waited. One small row read in the same transaction as the work is
// cheap, so Stockroom Inventory reads Neon every time (NOTES.md section 7).
import { z } from "zod";
import { type Db, forTenant } from "./db";
import type { TenantContext } from "./tenant";

export const Settings = z.object({
  currency: z.string(),
  approval_threshold: z.number(),
  default_lead_time_days: z.number(),
  updated_at: z.string(),
});
export type Settings = z.infer<typeof Settings>;

const SELECT_SQL = `
  SELECT currency, approval_threshold::float8 AS approval_threshold, default_lead_time_days,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM company_settings WHERE org_id = $1`;

// Exported for the tools that need the settings inside their own transaction
// (a purchase order reads the threshold in the transaction that creates it).
export async function readSettings(db: Db, orgId: string): Promise<Settings | null> {
  const { rows } = await db.query<Settings>(SELECT_SQL, [orgId]);
  return rows[0] ?? null;
}

// The company's settings, or null if it hasn't set them yet.
export async function getSettings(ctx: TenantContext): Promise<Settings | null> {
  return forTenant(ctx, (db) => readSettings(db, ctx.orgId), { readOnly: true });
}

export interface SettingsChange {
  currency?: string;
  approval_threshold?: number;
  default_lead_time_days?: number;
}

// The values a first save uses for anything not given. The currency has no
// default: amounts would be wrong in every reply. A threshold of 0 means every
// purchase order waits for a manager, the safe choice until the company says
// otherwise. A week is a common lead time for small distributors.
export const FIRST_SAVE_DEFAULTS = { approval_threshold: 0, default_lead_time_days: 7 } as const;

// True if two reads of the settings are the same row, unchanged.
export function sameSettings(a: Settings | null, b: Settings | null): boolean {
  if (a === null || b === null) return a === b;
  return a.currency === b.currency && a.approval_threshold === b.approval_threshold && a.default_lead_time_days === b.default_lead_time_days && a.updated_at === b.updated_at;
}

// Changes some or all of the company's settings, in one transaction. The first
// time, the currency must be given; the others fall back to FIRST_SAVE_DEFAULTS.
// With `onlyFrom`, it saves only if the settings are still exactly those
// (checked under the lock): the approval page's guard against an old link.
export async function updateSettings(
  ctx: TenantContext,
  change: SettingsChange,
  onlyFrom?: { settings: Settings | null },
): Promise<{ ok: true; settings: Settings } | { ok: false; missing: string[] } | { ok: false; stale: true }> {
  return forTenant(ctx, async (db) => {
    // FOR UPDATE: two managers saving at once queue here instead of one
    // overwriting the other's half-read row.
    const { rows } = await db.query<{ org_id: string }>("SELECT org_id FROM company_settings WHERE org_id = $1 FOR UPDATE", [ctx.orgId]);
    if (onlyFrom && !sameSettings(await readSettings(db, ctx.orgId), onlyFrom.settings)) return { ok: false as const, stale: true as const };
    if (rows.length === 0) {
      if (change.currency === undefined) return { ok: false as const, missing: ["currency"] };
      await db.query(
        `INSERT INTO company_settings (org_id, currency, approval_threshold, default_lead_time_days, updated_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          ctx.orgId,
          change.currency,
          change.approval_threshold ?? FIRST_SAVE_DEFAULTS.approval_threshold,
          change.default_lead_time_days ?? FIRST_SAVE_DEFAULTS.default_lead_time_days,
          ctx.userId,
        ],
      );
    } else {
      // NULL means "leave as it is": coalesce keeps the current value.
      await db.query(
        `UPDATE company_settings
            SET currency = coalesce($2, currency),
                approval_threshold = coalesce($3, approval_threshold),
                default_lead_time_days = coalesce($4, default_lead_time_days),
                updated_by = $5,
                updated_at = now()
          WHERE org_id = $1`,
        [ctx.orgId, change.currency ?? null, change.approval_threshold ?? null, change.default_lead_time_days ?? null, ctx.userId],
      );
    }
    const settings = await readSettings(db, ctx.orgId);
    return { ok: true as const, settings: settings! };
  });
}
