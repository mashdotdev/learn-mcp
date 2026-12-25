// THE APPROVAL PAGE'S SERVER SIDE: the only place a purchase order is approved
// or rejected, or the approval limit changed (SECURITY.md risk 3).
//
// The tools can't do either. They return a link to /approve (src/confirm.ts),
// and the page (src/pages.ts) makes two calls here:
//   POST /approve/view    what is being decided, to show the person
//   POST /approve/decide  the button they pressed
//
// There is no access token on these calls, so each one checks, in this order:
//   1. the request comes from our own page (its Origin header), so another
//      site can't make a signed-in manager's browser approve something;
//   2. the link is ours, unaltered and not expired;
//   3. the browser is signed in as the very person the link was made for;
//   4. that person is a manager of the link's company NOW, read from D1 here,
//      so removing or demoting them after the link was made stops them.
// Then the write itself checks the order's status, or that the settings
// haven't changed, under a row lock. That is what makes a link single-use: a
// second click finds the order decided and changes nothing.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { type AuditOutcome, recordToolCall } from "./audit";
import { type Auth, MANAGER } from "./auth";
import { listMyCompanies } from "./company";
import { type ApprovalAction, openApproval } from "./confirm";
import { decidePurchaseOrder, getPurchaseOrder } from "./purchase-orders";
import { FIRST_SAVE_DEFAULTS, getSettings, sameSettings, updateSettings } from "./settings";
import { resolveTenant, type TenantContext } from "./tenant";

const Body = z.object({
  // A request with a 500-character note, sealed, is well under this.
  link: z.string().max(8192),
  decision: z.enum(["approve", "reject"]).optional(),
  note: z.string().trim().max(500).optional(),
});

const reply = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refuse = (status: number, code: string, message: string) => reply(status, { code, message });

const STALE = "The company's settings have changed since this link was made, so nothing was saved. Ask for the change again in your chat.";

export async function handleApproval(request: Request, auth: Auth, step: "view" | "decide"): Promise<Response> {
  if (request.method !== "POST") return refuse(405, "method", "Not allowed.");
  if (request.headers.get("origin") !== new URL(env.BETTER_AUTH_URL).origin) return refuse(403, "cross_site", "This request didn't come from Stockroom's page.");

  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return refuse(400, "bad_request", "This request can't be read. Open the link from your chat again.");

  const opened = await openApproval(body.data.link);
  if (!opened.ok) {
    return opened.why === "expired"
      ? refuse(410, "expired", "This link has expired. Ask for it again in your chat.")
      : refuse(400, "altered", "This link isn't complete. Open it again from your chat, or ask for a new one.");
  }
  const { orgId, userId, action } = opened.request;

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return refuse(401, "sign_in", "Sign in to Stockroom to see what is waiting for you.");
  if (session.user.id !== userId) {
    return refuse(403, "wrong_account", `This link was made for someone else. You are signed in as ${session.user.email}. If you have another account, sign in with it.`);
  }

  const resolved = await resolveTenant(env.AUTH_DB, { userId, orgId });
  if (!resolved.ok) {
    console.log(JSON.stringify({ event: "approval_refused", reason: resolved.reason, orgId, userId }));
    return refuse(403, "not_member", "You are no longer a member of this company, so you can't decide this.");
  }
  const { ctx } = resolved;

  if (step === "view") {
    if (ctx.role !== MANAGER) return notManager();
    return view(ctx, action, session.user.email);
  }
  return decideAndRecord(ctx, action, body.data);
}

const notManager = () => refuse(403, "not_manager", "Only a manager of this company can decide this, and you aren't one now.");

async function view(ctx: TenantContext, action: ApprovalAction, email: string): Promise<Response> {
  const company = (await listMyCompanies(env.AUTH_DB, ctx)).find((c) => c.current)?.name ?? "Your company";

  if (action.kind === "order") {
    const found = await getPurchaseOrder(ctx, action.n);
    if (!found.ok) return refuse(404, "not_found", found.message);
    const { order: o, lines } = found;
    const waiting = o.status === "awaiting_approval";
    const currency = o.currency ? ` ${o.currency}` : "";
    return reply(200, {
      kind: "order",
      company,
      email,
      heading: `Purchase order ${o.po_number}`,
      summary: `${o.supplier}, total ${o.total.toFixed(2)}${currency}. ${
        waiting ? "Approving makes it final and marks it sent. Rejecting closes it for good." : `This order is ${o.status.replace("_", " ")}, so there is nothing to decide.`
      }`,
      columns: ["Product", "Quantity", "Unit cost", "Total"],
      rows: lines.map((l) => [`${l.name} (${l.sku})`, `${l.quantity_ordered} ${l.unit}`, l.unit_cost.toFixed(2), l.line_total.toFixed(2)]),
      order_note: o.note,
      asked: waiting ? `Asked for in your chat: ${action.decision}.` : "",
      note: action.note ?? "",
      yes: `Approve ${o.po_number}`,
      no: `Reject ${o.po_number}`,
      can_decide: waiting,
    });
  }

  const now = await getSettings(ctx);
  const current = sameSettings(now, action.base);
  const { change } = action;
  // A first save fills the gaps with defaults: show those too.
  const leadTime = change.default_lead_time_days ?? (now ? undefined : FIRST_SAVE_DEFAULTS.default_lead_time_days);
  const limit = (amount: number | undefined) => (amount === undefined ? "not set" : amount === 0 ? "0 (every order needs approval)" : amount.toFixed(2));
  return reply(200, {
    kind: "settings",
    company,
    email,
    heading: "Change the approval limit",
    summary: current
      ? `Orders below the limit are sent without a manager's approval. New limit: ${limit(change.approval_threshold)} ${change.currency ?? now?.currency ?? ""}`.trim()
      : STALE,
    columns: ["Setting", "Now", "New"],
    rows: [
      ["Approval limit", limit(now?.approval_threshold), limit(change.approval_threshold)],
      ...(change.currency !== undefined ? [["Currency", now?.currency ?? "not set", change.currency]] : []),
      ...(leadTime !== undefined ? [["Default lead time (days)", String(now?.default_lead_time_days ?? "not set"), String(leadTime)]] : []),
    ],
    asked: "",
    yes: "Save these settings",
    no: "Keep them as they are",
    can_decide: current,
  });
}

// Makes the decision and leaves the same two records a tool call leaves
// (safely() in src/index.ts): a log line and an audit row, under names of
// their own, so "who approved PO-0012?" shows the click and not just the ask.
async function decideAndRecord(ctx: TenantContext, action: ApprovalAction, body: z.infer<typeof Body>): Promise<Response> {
  const started = Date.now();
  const name = action.kind === "settings" ? "page_save_settings" : body.decision === "reject" ? "page_reject_order" : "page_approve_order";
  const finish = (outcome: AuditOutcome, errorCode: string | null = null) => {
    const durationMs = Date.now() - started;
    const line = JSON.stringify({ event: "approval_page", orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, tool: name, outcome, durationMs, ...(errorCode ? { code: errorCode } : {}) });
    if (outcome === "failed") console.error(line);
    else console.log(line);
    recordToolCall(ctx, { tool: name, outcome, durationMs, errorCode });
  };
  try {
    const response = ctx.role === MANAGER ? await decide(ctx, action, body) : notManager();
    finish(response.ok ? "ok" : "refused");
    return response;
  } catch (err) {
    const e = err as { name?: string; code?: string };
    finish("failed", e.code ?? e.name ?? "Error");
    return refuse(500, "failed", "Stockroom couldn't save this because of a temporary problem. Try again in a moment.");
  }
}

async function decide(ctx: TenantContext, action: ApprovalAction, { decision, note }: z.infer<typeof Body>): Promise<Response> {
  if (!decision) return refuse(400, "bad_request", "Choose what to do first.");

  if (action.kind === "order") {
    const r = await decidePurchaseOrder(ctx, action.n, decision, note || undefined);
    if (!r.ok) return refuse(409, "not_waiting", r.message);
    const done = decision === "approve" ? "approved" : "rejected";
    return reply(200, {
      status: r.order.status,
      replayed: r.replayed,
      message: r.replayed
        ? `${r.order.po_number} was already ${done}; nothing changed.`
        : decision === "approve"
          ? `${r.order.po_number} is approved and marked sent. Stockroom sends no email, so send it to the supplier yourself.`
          : `${r.order.po_number} is rejected and closed.`,
    });
  }

  if (decision !== "approve") return refuse(400, "bad_request", "Nothing was changed.");
  const saved = await updateSettings(ctx, action.change, { settings: action.base });
  if (!saved.ok) return refuse(409, "stale", STALE);
  return reply(200, { settings: saved.settings, message: "The new settings are saved, for everyone in your company." });
}
