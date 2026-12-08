// THE TENANT MODULE (book lessons 18.10, 18.12 and 19.9).
//
// One tenant context per request: which company, which person, their current
// role, and the company's isolation tier. It is resolved once, by the /mcp
// gate, from two trusted sources only:
//   - the verified access token, for the user (sub) and the company (org_id),
//     which the user chose on the consent screen when they connected; and
//   - the membership table in D1, read on this very request, for whether they
//     still belong to that company and what their role is now.
// Nothing a tool receives can change it: no tool, resource or prompt takes a
// company or user ID as input, and a token speaks for one company for its
// whole life. To work in another company, the user connects again.
//
// Everything below the gate (tools, database, keys, logs, later background
// work) gets the company from this context and nowhere else.
import type { AuthInfo } from "@modelcontextprotocol/server";
import { getTenantMembership, getTenantRow } from "./members";

// How a company's data is kept apart (see TENANCY.md). "shared" companies use
// the shared tables under row-level security; "enterprise" companies get
// their own Neon project. Recorded per company in D1's tenants table.
export type TenantTier = "shared" | "enterprise";

// The Hyperdrive binding that reaches a company's database: HYPERDRIVE for
// the shared one, HYPERDRIVE_ENT_<NAME> for an enterprise company's own.
// Only the tenant router (src/db.ts) reads it; tools never do.
const DB_BINDING = /^HYPERDRIVE(?:_ENT_[A-Z0-9_]+)?$/;

export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  // "admin" or "member": decides what a call may do inside the company.
  readonly role: string;
  readonly tier: TenantTier;
  readonly dbBinding: string;
  // One ID per /mcp request, so log lines (and later queue messages, Workflow
  // runs, tasks and events) from the same call can be tied together.
  readonly requestId: string;
}

// Why a request gets no tenant context. The gate turns each into a 403 with a
// message that tells the user what to do.
export type TenantRefusal = "no_company" | "not_member" | "not_set_up";

// Resolves the tenant context from the token's verified claims, or says why
// not. Membership decides which company's data the call may touch; the role,
// read fresh here, decides what it may do there. A removed member or a
// demoted admin therefore loses that access on their next call, not when
// their token expires.
export async function resolveTenant(
  authDb: D1Database,
  // The token's sub and org_id claims, as verified by the gate. Typed unknown
  // because a token from an older sign-in may lack the company claim.
  claims: { userId: unknown; orgId: unknown },
  requestId: string = crypto.randomUUID(),
): Promise<{ ok: true; ctx: TenantContext } | { ok: false; reason: TenantRefusal }> {
  const { userId, orgId } = claims;
  if (typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId) {
    return { ok: false, reason: "no_company" };
  }
  // Membership, role, tier and database binding in one D1 query.
  const row = await getTenantMembership(authDb, userId, orgId);
  if (!row) return { ok: false, reason: "not_member" };
  // A company with no tenants row, or a row that doesn't make sense, is
  // refused: never routed to the shared database by default. (D1's checks
  // already allow only valid rows; this is the second guard.)
  const route = checkRoute(row);
  if (!route) return { ok: false, reason: "not_set_up" };
  const ctx: TenantContext = Object.freeze({ orgId, userId, role: row.role, ...route, requestId });
  return { ok: true, ctx };
}

function checkRoute({ tier, dbBinding }: { tier: string | null; dbBinding: string | null }): Pick<TenantContext, "tier" | "dbBinding"> | null {
  if (
    (tier !== "shared" && tier !== "enterprise") ||
    !dbBinding ||
    !DB_BINDING.test(dbBinding) ||
    (tier === "shared") !== (dbBinding === "HYPERDRIVE")
  ) {
    return null;
  }
  return { tier, dbBinding };
}

// The company a queue message names, as forTenant needs it (step 12). Unlike
// resolveTenant, it asks nothing about the user: work started by someone who
// has since left must still reach their company's database, to be marked
// refused there. So it gives no right to do anything: the caller checks the
// user's membership and role itself, right before writing.
export async function tenantForJob(authDb: D1Database, orgId: string): Promise<Pick<TenantContext, "orgId" | "dbBinding"> | null> {
  const row = await getTenantRow(authDb, orgId);
  const route = row && checkRoute(row);
  return route ? { orgId, dbBinding: route.dbBinding } : null;
}

// Hands the context to the MCP server: the gate puts it in authInfo.extra,
// which nothing in a request body can set.
export function tenantAuthExtra(ctx: TenantContext): Record<string, unknown> {
  return { tenant: ctx };
}

// Reads the context the gate attached. Every request to /mcp passes the gate,
// so a missing context is a bug: fail closed rather than run without one.
export function tenantFrom(authInfo: AuthInfo | undefined): TenantContext {
  const ctx = authInfo?.extra?.tenant as TenantContext | undefined;
  if (!ctx?.orgId || !ctx.userId) throw new Error("No tenant context on this request.");
  return ctx;
}

// --- Tenant-scoped names ------------------------------------------------------
// Anything the server stores or sends under a name starts with the company,
// so two companies can never share an entry (book lesson 18.12). The company
// and user in these names always come from the context, never from input.

// A part of a name must be non-empty and contain no ":", so that one
// company's key can never be spelled to look like another's
// ("org:A" + "x:org:B..." is refused, not joined).
function checkPart(part: string): string {
  if (!part || part.includes(":")) {
    throw new Error(`Invalid tenant key part ${JSON.stringify(part)}: it must be non-empty and contain no ':'.`);
  }
  return part;
}

// A Workers KV key (or any cache key): org:<orgId>:<part>:<part>...
// e.g. tenantKey(ctx, "settings") -> "org:<orgId>:settings".
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return ["org", checkPart(ctx.orgId), ...parts.map(checkPart)].join(":");
}

// A Durable Object name (step 11 on). Per-person state, such as a draft order
// or a rate limit, is named org:<orgId>:user:<userId>; company-wide state is
// named org:<orgId>. Never built from tool input.
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
): string {
  return scope === "company"
    ? `org:${checkPart(ctx.orgId)}`
    : `org:${checkPart(ctx.orgId)}:user:${checkPart(ctx.userId)}`;
}

// --- The tenant envelope --------------------------------------------------------
// Carried by every queue message, Workflow run, task and event from step 12 on.
// Background work can run long after the request that started it, so its
// handler re-checks this user's membership and role before each consequential
// action instead of trusting what was true when the work began.
export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
