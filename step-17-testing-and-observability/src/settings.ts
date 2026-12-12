// Each company's own settings (book lesson 19.11): currency, the month its
// fiscal year starts and its large-sale threshold. Stored in Neon
// (db/migrations/0007_company_settings.sql) under row-level security, like
// every business row, and cached in Workers KV.
//
// The cache: get_company_settings reads KV first, under
// tenantKey(ctx, "settings") = "org:<orgId>:settings", and on a miss reads
// Neon and stores the row for CACHE_TTL_SECONDS. update_company_settings
// writes Neon, then deletes that key, so the next read goes back to Neon.
// The key starts with the company, so two companies can never share an entry.
//
// What KV can't promise: it is eventually consistent. A delete reaches every
// Cloudflare location within about 60 seconds, so for up to a minute after an
// update a read in another location may still see the old settings. That is
// fine for settings like these (the reason they may be cached at all); a
// value that must never be stale belongs in Neon or a Durable Object instead.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { type Db, forTenant } from "./db";
import { type TenantContext, tenantKey } from "./tenant";

export const CACHE_TTL_SECONDS = 300;

export const Settings = z.object({
  currency: z.string(),
  fiscal_year_start_month: z.number(),
  sales_threshold: z.number(),
  updated_at: z.string(),
});
export type Settings = z.infer<typeof Settings>;

// What the cache holds: the row, or null for "this company hasn't set its
// settings yet" (cached too, so an unset company doesn't hit Neon every call).
const Cached = z.object({ settings: Settings.nullable() });

const SELECT_SQL = `
  SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM company_settings WHERE org_id = $1`;

async function readSettings(db: Db, orgId: string): Promise<Settings | null> {
  const { rows } = await db.query<Settings>(SELECT_SQL, [orgId]);
  return rows[0] ?? null;
}

// The company's settings: from KV if cached, else from Neon (then cached).
// `cached` says which, for the tool's reply and the tests.
export async function getSettings(ctx: TenantContext): Promise<{ settings: Settings | null; cached: boolean }> {
  const key = tenantKey(ctx, "settings");
  const hit = await env.CACHE.get(key, "json");
  if (hit !== null) {
    // Whatever is in KV is checked like input: a malformed entry is ignored
    // and refreshed from Neon, never trusted.
    const parsed = Cached.safeParse(hit);
    if (parsed.success) return { settings: parsed.data.settings, cached: true };
  }
  const settings = await forTenant(ctx, (db) => readSettings(db, ctx.orgId), { readOnly: true });
  await env.CACHE.put(key, JSON.stringify({ settings }), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

export interface SettingsChange {
  currency?: string;
  fiscal_year_start_month?: number;
  sales_threshold?: number;
}

// The values a first save uses for anything not given. The currency has no
// default: amounts would be wrong in every reply. The fiscal year starts in
// January, as for most companies, and a threshold of 0 means "no large-sale
// line" (describeSettings and the monthly review skip the check). Step 17's
// evals: a manager who said only "switch to euros" was asked for two values
// they hadn't thought about.
export const FIRST_SAVE_DEFAULTS = { fiscal_year_start_month: 1, sales_threshold: 0 } as const;

// Changes some or all of the company's settings, in one transaction, then
// clears the cache. The first time, the currency must be given; the other two
// fall back to FIRST_SAVE_DEFAULTS.
export async function updateSettings(
  ctx: TenantContext,
  change: SettingsChange,
): Promise<{ ok: true; settings: Settings } | { ok: false; missing: string[] }> {
  const result = await forTenant(ctx, async (db) => {
    // FOR UPDATE: two admins saving at once queue here instead of one
    // overwriting the other's half-read row.
    const { rows } = await db.query<{ org_id: string }>(
      "SELECT org_id FROM company_settings WHERE org_id = $1 FOR UPDATE",
      [ctx.orgId],
    );
    if (rows.length === 0) {
      if (change.currency === undefined) return { ok: false as const, missing: ["currency"] };
      await db.query(
        `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          ctx.orgId,
          change.currency,
          change.fiscal_year_start_month ?? FIRST_SAVE_DEFAULTS.fiscal_year_start_month,
          change.sales_threshold ?? FIRST_SAVE_DEFAULTS.sales_threshold,
          ctx.userId,
        ],
      );
    } else {
      // NULL means "leave as it is": coalesce keeps the current value.
      await db.query(
        `UPDATE company_settings
            SET currency = coalesce($2, currency),
                fiscal_year_start_month = coalesce($3, fiscal_year_start_month),
                sales_threshold = coalesce($4, sales_threshold),
                updated_by = $5,
                updated_at = now()
          WHERE org_id = $1`,
        [ctx.orgId, change.currency ?? null, change.fiscal_year_start_month ?? null, change.sales_threshold ?? null, ctx.userId],
      );
    }
    const settings = await readSettings(db, ctx.orgId);
    return { ok: true as const, settings: settings! };
  });
  // After the commit, never before: a reader between a delete and a commit
  // would cache the old row again.
  if (result.ok) await env.CACHE.delete(tenantKey(ctx, "settings"));
  return result;
}
