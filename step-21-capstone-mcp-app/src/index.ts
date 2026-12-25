// STOCKROOM INVENTORY (step 21, the capstone): the MCP server.
//
// Inventory and purchasing for small distributors and retailers, used from
// Claude and ChatGPT. This file holds the request gate (/mcp), the page and
// webhook routes, and every tool. Each request gets a fresh McpServer built
// from that request's tenant context (src/tenant.ts): the company and user
// from the verified token, and the role (manager or staff) read from D1 on
// this very request. No tool takes a company or user ID.
//
// The design, and why each piece is here, is in NOTES.md.
import { env, tracing } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { z } from "zod";
import { type Auth, createAuth, MANAGER, ORG_CLAIM, ROLES, STAFF } from "./auth";
import { BillingNotConfigured, handleStripeWebhook, startCheckout } from "./billing";
import { inviteMember, listMyCompanies, removeMember } from "./company";
import { handleApproval } from "./approval-page";
import { askToOpenLink, clientSupportsUrlElicitation, confirmationInput, confirmFirst, confirmOnPage, linkAnswer } from "./confirm";
import { companyUsage, METERS } from "./company-usage";
import { giveBack, PLAN_EXEMPT_TOOLS, planRefusal, plansPageUrl, refreshPlan, shareText, usePlan } from "./plan-check";
import { CSV_COLUMNS, CSV_LIMITS, IMPORT_KINDS, readCsv } from "./csv";
import { runImport } from "./imports";
import { getPlaybook, Playbook, PLAYBOOK_LIMITS, playbookChange, updatePlaybook } from "./playbook";
import { registerSkills, reviewGuideFor } from "./skills";
import { q as quoted, UNTRUSTED_FIELDS, UNTRUSTED_META_KEY, UNTRUSTED_NOTICE } from "./untrusted";
import { findCompanyMember, listCompanyMembers } from "./members";
import { renderPage } from "./pages";
import { formatPrice, METER_LABELS, PLAN_IDS, PLAN_USABLE_STATUSES, PLANS } from "./plans";
import { CONNECT_SCOPES, requiredScopeFor, SCOPE, scopesToRequest, withToolScopes } from "./scopes";
import { FIRST_SAVE_DEFAULTS, getSettings, type Settings, updateSettings } from "./settings";
import { resolveTenant, type TenantContext, tenantAuthExtra, tenantFrom } from "./tenant";
import { type AuditOutcome, recordToolCall } from "./audit";
import { DASHBOARD_URI, PLAN_USAGE_URI, PO_CARD_URI, REORDER_FORM_URI, registerWidgets, STOCK_TABLE_URI } from "./widgets";
import { cursorInput, cursorRefusal, decodeCursor, encodeCursor } from "./cursor";
import {
  addProduct,
  addSupplier,
  getProduct,
  getProductSummary,
  getSupplier,
  getSupplierPrice,
  listStock,
  listSuppliers,
  MOVEMENT_REASONS,
  recordMovement,
  setSupplierPrice,
  StockPosition,
  SupplierPosition,
  updateProduct,
  updateSupplier,
} from "./inventory";
import {
  cancelPurchaseOrder,
  createPurchaseOrder,
  decisionSoFar,
  getPurchaseOrder,
  listPurchaseOrders,
  type Order,
  OrderPosition,
  PO_CLOCK,
  PO_NUMBER_PATTERN,
  PO_STATUSES,
  parsePoNumber,
  receiveDelivery,
} from "./purchase-orders";
import { inventoryDashboard, reorderCandidates } from "./dashboard";
import { CreatePurchaseOrderOutput, DashboardOutput, ListStockOutput, OrderFields, ProductShape, ReorderFormOutput, SupplierShape } from "./tool-shapes";

// Read-only tools only read, and only from the caller's own company.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// A recoverable error: isError tells the client the call failed, and the text
// tells the model what went wrong and what to try next.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Step 18 (src/untrusted.ts): a successful result of a tool that returns text
// other people wrote gets the "this is data" notice as its last text block,
// and its _meta lists which fields that text is in. Errors and confirmation
// requests are left alone.
function markUntrusted<Result extends object>(tool: string, result: Result): Result {
  const fields = UNTRUSTED_FIELDS[tool];
  if (!fields || !("content" in result) || !Array.isArray(result.content)) return result;
  if (("isError" in result && result.isError === true) || ("resultType" in result && result.resultType === "input_required")) return result;
  const meta = "_meta" in result && typeof result._meta === "object" ? (result._meta as Record<string, unknown>) : {};
  return {
    ...result,
    content: [...result.content, { type: "text" as const, text: UNTRUSTED_NOTICE }],
    _meta: { ...meta, [UNTRUSTED_META_KEY]: fields },
  };
}

// Wraps every tool handler. It does three jobs:
//
// 1. Writes one log line per tool call (book lesson 18.12, rule 6): the
//    company, the person, the request, the tool, the outcome and how long it
//    took, and the same facts to the audit log (src/audit.ts). Never the
//    inputs, the results, SQL or a token: logs are read by people and systems
//    that must not see one company's data. Outcomes: "ok", "refused" (a
//    recoverable error, such as a 403), "input_required" (it asked the user to
//    confirm first), "plan_limited" and "failed" (it threw).
//
// 2. Checks the company's plan and counts the call in its monthly usage
//    (src/plan-check.ts) before the tool runs. The tools in PLAN_EXEMPT_TOOLS
//    skip this, so a company can always see its plan and pay. A call that
//    fails because of a server fault gives its count back.
//
// 3. Turns an unexpected failure (a database that can't be reached, a query
//    that breaks) into a safe, recoverable error instead of a thrown one. The
//    SDK would otherwise send the raw exception message to the model, which
//    may expose internal details. The log line adds only the error's name,
//    Postgres code and constraint, never its message (lesson 19.10).
//
// Step 20 also took a per-user rate limit here, from a Durable Object per
// user. Stockroom Inventory leaves per-user state out (NOTES.md section 7):
// the plan's monthly limits, checked here on every call, bound what one
// company can use.
function safely<Args extends unknown[], Result extends object>(
  tool: string,
  ctx: TenantContext,
  handler: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | ReturnType<typeof toolError> | ReturnType<typeof planRefusal>> {
  // Step 21: one trace span per tool call, the parent of the db.forTenant
  // spans its transactions open (src/db.ts), so a trace shows which tool a
  // slow query belonged to. Its attributes are the log line's facts, never
  // inputs or results (OBSERVABILITY.md).
  return (...args) => tracing.enterSpan("tool.call", (span) => run(span, ...args));
  async function run(span: Span, ...args: Args): Promise<Result | ReturnType<typeof toolError> | ReturnType<typeof planRefusal>> {
    const started = Date.now();
    let counted: string | null = null;
    span.setAttributes({ "stockroom.tool": tool, "stockroom.org_id": ctx.orgId, "stockroom.request_id": ctx.requestId, "stockroom.role": ctx.role });
    const finish = (outcome: AuditOutcome, extra: { error?: string; code?: string | null; constraint?: string | null } = {}) => {
      const durationMs = Date.now() - started;
      const line = JSON.stringify({ event: "tool_call", orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, tool, outcome, durationMs, ...extra });
      if (outcome === "failed") console.error(line);
      else console.log(line);
      span.setAttributes({ "stockroom.outcome": outcome, ...(extra.code ? { "stockroom.error_code": extra.code } : {}) });
      recordToolCall(ctx, { tool, outcome, durationMs, errorCode: extra.code ?? extra.error ?? null });
    };
    try {
      if (!PLAN_EXEMPT_TOOLS.has(tool)) {
        const use = await usePlan(ctx, { toolCalls: 1 });
        if (!use.ok) {
          finish("plan_limited");
          return planRefusal(ctx, tool, use.refusal);
        }
        counted = use.month;
      }
      const result = markUntrusted(tool, await handler(...args));
      // A confirmation request is "input_required" by either path: the
      // elicitation, or the two-call fallback's first reply.
      const asked =
        ("resultType" in result && result.resultType === "input_required") ||
        ("structuredContent" in result && (result.structuredContent as { confirmation_required?: unknown } | undefined)?.confirmation_required === true);
      finish(asked ? "input_required" : "isError" in result && result.isError === true ? "refused" : "ok");
      return result;
    } catch (err) {
      const e = err as { name?: string; code?: string; constraint?: string };
      finish("failed", { error: e.name ?? "Error", code: e.code ?? null, constraint: e.constraint ?? null });
      // Our fault, not the company's: the call doesn't count. If even that
      // fails, the company loses one call, which is better than hiding the error.
      if (counted) await giveBack(ctx, { toolCalls: 1 }, counted).catch(() => {});
      return toolError(
        `${tool} failed because of a temporary server problem, not a problem with your input. Try once more, and if it fails again, tell the user the Stockroom data service is unavailable.`,
      );
    }
  }
}

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so nothing about one caller is kept for the next.
function createServer({ authInfo }: { authInfo?: AuthInfo }): McpServer {
  // The request's tenant context (src/tenant.ts): the company and user from
  // the verified token, the role read from the membership table on this very
  // request, and the company's tier. Every handler below closes over it and
  // takes the company from here, never from its arguments.
  const ctx = tenantFrom(authInfo);
  // withToolScopes (src/scopes.ts): every tool registered below gets its
  // OAuth scope check from the TOOL_SCOPES table, enforced by the SDK before
  // the tool's handler runs. The handler's own role check still follows.
  const server = withToolScopes(new McpServer({ name: "learn-mcp-step-21", version: "0.21.0" }));

  // --- The company: who I am in, its settings, its people -------------------
  // A token speaks for one company for its whole life. No tool changes it, and
  // none accepts a company or user ID: everything below uses ctx. Managers-only
  // tools check ctx.role, read from the membership table on this request (so a
  // demoted manager loses them on their very next call), and answer staff with
  // a 403-style error the model can explain. NOTES.md section 1 has the table
  // of who may do what.
  const managersOnly = (what: string) =>
    toolError(
      `Forbidden (403): only company managers can ${what}, and your role is '${ctx.role}'. Tell the user to ask a manager of their company.`,
    );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company with their name, email, role (manager or staff) and when they joined. Use when the user asks who is in their company, who the managers are (for example, who can approve a purchase order), or who has which role.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string(),
            joinedAt: z.string(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    safely("list_company_members", ctx, async () => {
      // Open to staff too (NOTES.md section 3): staff need to know which
      // manager can approve their purchase order.
      const members = await listCompanyMembers(env.AUTH_DB, ctx.orgId);
      const lines = members.map((m) => `- ${quoted(m.name)} <${m.email}> (${m.role})`);
      return {
        content: [{ type: "text", text: `${members.length} member(s):\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    }),
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every Stockroom Inventory company the user belongs to, with their role in each (manager or staff), and mark the one this connection works with. Use when the user asks which companies they can access, which company they are in, what their role is, or wants to work with another company. This connection always works with one company: to work with another, the user must disconnect the Stockroom connector in their AI app and connect again, choosing that company when asked. No tool can switch companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
      }),
      annotations: READ_ONLY,
    },
    safely("list_my_companies", ctx, async () => {
      const companies = await listMyCompanies(env.AUTH_DB, ctx);
      const lines = companies.map((c) => `- ${quoted(c.name)} (${c.role})${c.current ? " <- this connection" : ""}`);
      const more =
        companies.length > 1
          ? "\n\nTo work with another of these companies, disconnect the Stockroom connector and connect again, choosing that company. This connection can't switch."
          : "";
      return {
        content: [{ type: "text", text: `${companies.length} company(ies):\n${lines.join("\n")}${more}` }],
        structuredContent: { companies },
      };
    }),
  );

  const settingsShape = z.object({
    currency: z.string(),
    approval_threshold: z.number(),
    default_lead_time_days: z.number(),
    updated_at: z.string(),
  });
  // A threshold of 0 means every purchase order waits for a manager.
  const describeSettings = (s: Settings) =>
    `currency ${s.currency}, ${
      s.approval_threshold > 0
        ? `purchase orders of ${s.approval_threshold.toFixed(2)} ${s.currency} or more need a manager's approval`
        : "every purchase order needs a manager's approval"
    }, default supplier lead time ${s.default_lead_time_days} day(s) (last changed ${s.updated_at})`;

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the user's company's settings: its currency (ISO code such as USD), the purchase-order approval threshold (orders of this amount or more wait for a manager; 0 means every order does), and the delivery lead time in days assumed for a supplier with none of its own. Use before presenting money amounts, when the user asks whether an order needs approval, or when they ask about the company's settings. If the settings haven't been set, it says so: don't assume defaults.",
      inputSchema: z.object({}),
      outputSchema: z.object({ settings: settingsShape.nullable() }),
      annotations: READ_ONLY,
    },
    safely("get_company_settings", ctx, async () => {
      const settings = await getSettings(ctx);
      const text = settings
        ? `Company settings: ${describeSettings(settings)}.`
        : "This company hasn't set its settings yet (currency, approval threshold, default lead time). A company manager can set them with update_company_settings. Don't assume defaults.";
      return { content: [{ type: "text", text }], structuredContent: { settings } };
    }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the user's company's settings. Company managers only; staff get a permission error. Pass only the settings to change. The first time, currency is required; if not given, every purchase order needs approval (threshold 0) and the default lead time is 7 days. Say so when you confirm. The user confirms the change before it is saved: call it with the values they gave, and it asks them. A change to approval_threshold is confirmed on Stockroom's approval page: the tool returns a link for the user to open, and nothing is saved until they save it there. The change applies to everyone in the company.",
      inputSchema: z.object({
        currency: z
          .string()
          .max(3, { error: "currency must be a three-letter ISO 4217 code such as USD, EUR or PKR." })
          .regex(/^[A-Za-z]{3}$/, { error: "currency must be a three-letter ISO 4217 code such as USD, EUR or PKR." })
          .transform((c) => c.toUpperCase())
          .optional()
          .describe("ISO 4217 currency code, e.g. USD."),
        approval_threshold: z
          .number({ error: "approval_threshold must be a number from 0 to 9999999999.99." })
          .min(0, { error: "approval_threshold can't be negative." })
          .max(9_999_999_999.99, { error: "approval_threshold can be at most 9999999999.99." })
          .optional()
          .describe("Purchase orders of this amount or more, in the company's currency, wait for a manager's approval. 0 means every order does."),
        default_lead_time_days: z
          .number({ error: "default_lead_time_days must be a whole number of days from 1 to 180." })
          .int({ error: "default_lead_time_days must be a whole number of days from 1 to 180." })
          .min(1, { error: "default_lead_time_days must be at least 1." })
          .max(180, { error: "default_lead_time_days can be at most 180." })
          .optional()
          .describe("Days from sending a purchase order to its expected delivery, for a supplier with no lead time of its own."),
        ...confirmationInput,
      }),
      outputSchema: z.object({ settings: settingsShape }),
      annotations: {
        readOnlyHint: false,
        // It overwrites the previous values.
        destructiveHint: true,
        // The same values twice leave the same settings.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    safely("update_company_settings", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("change company settings");
      const { confirmation_token: _token, confirm: _confirm, ...change } = args;
      if (change.currency === undefined && change.approval_threshold === undefined && change.default_lead_time_days === undefined) {
        return toolError("Nothing to change: pass at least one of currency, approval_threshold and default_lead_time_days.");
      }
      // The user confirms the exact change (src/confirm.ts). Ask for a missing
      // currency before the confirmation, not after it.
      const now = await getSettings(ctx);
      if (now === null && change.currency === undefined) {
        return toolError("This company has no settings yet, so the first update must set the currency. Ask the user which currency the company uses.");
      }
      // A first save fills the gaps with defaults: show those too, so the
      // user confirms exactly what will be stored.
      const first = now === null;
      const threshold = change.approval_threshold ?? (first ? FIRST_SAVE_DEFAULTS.approval_threshold : undefined);
      const leadTime = change.default_lead_time_days ?? (first ? FIRST_SAVE_DEFAULTS.default_lead_time_days : undefined);
      const changes = [
        change.currency !== undefined && `currency ${now?.currency ?? "(not set)"} -> ${change.currency}`,
        threshold !== undefined &&
          `approval threshold ${now?.approval_threshold ?? "(not set)"} -> ${threshold}${change.approval_threshold === undefined ? " (default: every order needs approval)" : ""}`,
        leadTime !== undefined &&
          `default lead time ${now?.default_lead_time_days ?? "(not set)"} -> ${leadTime} day(s)${change.default_lead_time_days === undefined ? " (default)" : ""}`,
      ].filter(Boolean);
      const summary = `Change this company's settings, for everyone in it: ${changes.join("; ")}.`;
      // The approval limit decides which orders are sent without a manager,
      // so raising it is as good as approving them. Only the approval page
      // can change it (src/approval-page.ts), never this tool.
      if (change.approval_threshold !== undefined) {
        const saved =
          now !== null &&
          now.approval_threshold === change.approval_threshold &&
          (change.currency === undefined || now.currency === change.currency) &&
          (change.default_lead_time_days === undefined || now.default_lead_time_days === change.default_lead_time_days);
        if (saved) {
          return { content: [{ type: "text", text: `The company's settings already have these values: ${describeSettings(now)}.` }], structuredContent: { settings: now } };
        }
        return confirmOnPage(ctx, request, {
          tool: "update_company_settings",
          args,
          action: { kind: "settings", change: { ...change, approval_threshold: change.approval_threshold }, base: now },
          summary,
          check: "get_company_settings",
        });
      }
      const confirmed = await confirmFirst(ctx, request, {
        tool: "update_company_settings",
        args,
        summary,
        word: "UPDATE",
        label: "Type UPDATE to save these settings",
      });
      if (!confirmed.ok) return confirmed.result;
      const result = await updateSettings(ctx, change);
      if (!result.ok) {
        return toolError("This company has no settings yet, so the first update must set the currency. Ask the user which currency the company uses.");
      }
      return {
        content: [{ type: "text", text: `Company settings saved: ${describeSettings(result.settings)}.` }],
        structuredContent: { settings: result.settings },
      };
    }),
  );


  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Invite a person, by email address, to join the user's company as staff or a manager. Company managers only; staff get a permission error. Stockroom sends no email: the result has an invitation link that the manager must send to that person themselves. They open it, sign in (or create an account) with that same email address, and accept. Their email address must be verified before they can accept. Inviting the same address again returns the open invitation instead of creating another. The user confirms the address and role before anyone is invited: call it with the details they gave, and it asks them.",
      inputSchema: z.object({
        email: z
          .email({ error: "email must be an email address like sam@example.com." })
          .max(254, { error: "email can be at most 254 characters." })
          .describe("The email address of the person to invite."),
        role: z
          .enum(ROLES, { error: `role must be '${STAFF}' or '${MANAGER}'.` })
          .default(STAFF)
          .describe("Their role once they join: staff (default: record stock, create purchase orders, receive deliveries) or manager (also approve orders, edit products and suppliers, manage people, settings and the plan)."),
        ...confirmationInput,
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.string(),
        accept_url: z.string(),
        expires_at: z.string(),
        already_invited: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        // Inviting the same address again returns the open invitation.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    safely("invite_member", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("invite people");
      const { email, role } = args;
      // Step 18 (tool-set review): the server asks, so a model that skips
      // asking can't invite anyone on its own (src/confirm.ts). An existing member is refused first, so
      // nobody confirms an invitation that can't be sent.
      if (await findCompanyMember(env.AUTH_DB, ctx.orgId, email)) {
        return toolError(`${email} is already a member of this company. Nothing to do.`);
      }
      const confirmed = await confirmFirst(ctx, request, {
        tool: "invite_member",
        args,
        summary: `Invite ${email} to this company as ${role}. ${role === MANAGER ? "As a manager they could approve purchase orders and manage products, suppliers, people, settings and the plan." : "As staff they could see stock, record stock movements, create purchase orders and receive deliveries."} The invitation link works for 48 hours.`,
        word: "INVITE",
        label: "Type INVITE to send the invitation",
      });
      if (!confirmed.ok) return confirmed.result;
      const result = await inviteMember(getAuth(), ctx, email, role);
      if (!result.ok) {
        return toolError(
          result.reason === "already_member"
            ? `${email} is already a member of this company. Nothing to do.`
            : "This company already has 50 open invitations. Wait for some to be accepted or to expire (after 48 hours) before inviting more.",
        );
      }
      const acceptUrl = `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(result.invitationId)}`;
      const text = [
        result.reused
          ? `${result.email} already had an open invitation (as ${result.role}); here it is again.`
          : `Invited ${result.email} as ${result.role}.`,
        `Stockroom sends no email. Give the user this link to send to them: ${acceptUrl}`,
        `They must sign in with ${result.email}, and their email address must be verified, to accept. It expires ${result.expiresAt}.`,
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          email: result.email,
          role: result.role,
          accept_url: acceptUrl,
          expires_at: result.expiresAt,
          already_invited: result.reused,
        },
      };
    }),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Remove a person, by email address, from the user's company. Company managers only; staff get a permission error. They lose access to this company's data on their next request, from any app they had connected. Their account and their other companies are not affected. Managers can't remove themselves. Always confirm the exact email address with the user before calling: this can't be undone except by inviting them again.",
      inputSchema: z.object({
        email: z
          .email({ error: "email must be an email address like sam@example.com." })
          .max(254, { error: "email can be at most 254 characters." })
          .describe("The email address of the member to remove."),
        ...confirmationInput,
      }),
      outputSchema: z.object({ email: z.string(), role: z.string() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        // Removing someone already removed changes nothing more.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    safely("remove_member", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("remove people");
      const { email } = args;
      // Step 18: the user confirms by typing the exact email (src/confirm.ts).
      // Only the email and role are shown, never the person's display name,
      // which anyone can set and so could carry injected text.
      const target = await findCompanyMember(env.AUTH_DB, ctx.orgId, email);
      if (!target) return toolError(`No member of this company has the email ${email}. Check the address with list_company_members.`);
      const confirmed = await confirmFirst(ctx, request, {
        tool: "remove_member",
        args,
        summary: `Remove ${target.email} (${target.role}) from this company. They lose access to its data on their next request, from every app, and their connections to it are revoked. Only inviting them again undoes it.`,
        word: target.email,
        label: "Type the member's email address to remove them",
      });
      if (!confirmed.ok) return confirmed.result;
      const result = await removeMember(getAuth(), ctx, email);
      if (!result.ok) {
        return toolError(
          result.reason === "self"
            ? "You can't remove yourself from the company. Another manager can remove you."
            : `No member of this company has the email ${email}. Check the address with list_company_members.`,
        );
      }
      return {
        content: [
          {
            type: "text",
            text: `Removed ${result.email} (${result.role}) from the company. They lose access to its data on their next request.`,
          },
        ],
        structuredContent: { email: result.email, role: result.role },
      };
    }),
  );

  // --- Prompt 4: stock, products, suppliers and purchase orders -------------
  // NOTES.md section 3 has the table of tools, roles and annotations. Reads
  // and the everyday writes (a stock movement, a purchase order, a delivery)
  // are open to everyone in the company; approving, cancelling and changing
  // the catalog are for managers. The domain code is in src/inventory.ts and
  // src/purchase-orders.ts; these handlers check the role, ask for a
  // confirmation where one is due, and word the reply.
  //
  // Lookups are by SKU, supplier name and PO number, always inside the
  // caller's company: another company's SKU or PO-0001 is "not found" here.
  // Product and supplier names, categories, units and notes are written by
  // people, so replies quote them (src/untrusted.ts) and confirmations never
  // show stored text, only the SKU, the PO number, counts and amounts.

  // The everyday writes are safe to retry: a repeated request_id returns the
  // first result instead of doing it twice.
  const WRITE_ONCE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
  // Changes that replace what was there, or close something for good.
  const OVERWRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

  const skuInput = z
    .string()
    .trim()
    .max(40, { error: "sku can be at most 40 characters." })
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, { error: "sku must be 1 to 40 letters, digits, dots, dashes or underscores, such as HH-SCR-35." })
    .transform((s) => s.toUpperCase())
    .describe("The product's SKU, such as HH-SCR-35 (capitals or not).");
  const requestIdInput = z
    .string()
    .max(64, { error: "request_id can be at most 64 characters." })
    .regex(/^[A-Za-z0-9_-]{8,64}$/, { error: "request_id must be 8 to 64 letters, digits, dashes or underscores, such as a UUID." })
    .describe(
      "A key you make up for this one action, 8 to 64 letters, digits, - or _ (a UUID is ideal). If the call fails or times out, retry with the SAME key and the action happens only once. A new action needs a new key.",
    );
  const supplierNameInput = z
    .string()
    .trim()
    .min(1, { error: "supplier can't be empty." })
    .max(120, { error: "supplier can be at most 120 characters." });
  const poNumberInput = z
    .string()
    .max(20, { error: "po_number must be a purchase order number such as PO-0012." })
    .regex(PO_NUMBER_PATTERN, { error: "po_number must be a purchase order number such as PO-0012 (12 also works)." })
    .describe("The purchase order's number, such as PO-0012 (12 also works).");
  const quantityInput = z
    .number({ error: "quantity must be a whole number from 1 to 1000000." })
    .int({ error: "quantity must be a whole number from 1 to 1000000." })
    .min(1, { error: "quantity must be at least 1." })
    .max(1_000_000, { error: "quantity can be at most 1000000." });
  const limitInput = z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int({ error: "limit must be a whole number from 1 to 50." })
    .min(1, { error: "limit must be at least 1." })
    .max(50, { error: "limit can be at most 50." })
    .default(20)
    .describe("How many to return on this page, 1 to 50 (default 20).");
  const noteInput = (what: string) =>
    z.string().trim().max(500, { error: "note can be at most 500 characters." }).optional().describe(what);
  const linesInput = (what: string) =>
    z
      .array(z.object({ sku: skuInput, quantity: quantityInput }), { error: "lines must be a list of { sku, quantity }." })
      .min(1, { error: "lines needs at least one line." })
      .max(50, { error: "lines can have at most 50 lines." })
      .refine((lines) => new Set(lines.map((l) => l.sku)).size === lines.length, { error: "lines: each SKU may appear only once; add its quantities together." })
      .describe(what);

  // The result shapes live in src/tool-shapes.ts, which the widgets read too.
  // can_approve tells the PO card whether to offer Approve and Reject; the
  // tools check the role again on every call.
  const orderOutput = OrderFields;
  const canApprove = ctx.role === MANAGER;

  const money = (amount: number, currency: string | null) => `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;
  const statusText = (s: string) => s.replace("_", " ");
  // One order as text: the header, then a line per product.
  const describeOrder = ({ order: o, lines }: Order) => {
    const when =
      o.status === "sent" || o.status === "partially_received"
        ? `, expected by ${o.expected_by}${o.overdue ? ` (OVERDUE by ${o.days_overdue} day(s)${o.flagged ? `; FLAGGED for a manager: ${PO_CLOCK.flagAfterDaysOverdue}+ days late, past chasing` : ""})` : ""}`
        : o.status === "awaiting_approval" && o.approval_expires_at
          ? `, expires unapproved at ${o.approval_expires_at}`
          : "";
    const out = [`${o.po_number} to ${quoted(o.supplier)}: ${statusText(o.status)}, total ${money(o.total, o.currency)}${when}.`];
    for (const l of lines) {
      out.push(
        `- ${l.sku} ${quoted(l.name)}: ${l.quantity_ordered} ${quoted(l.unit)} at ${l.unit_cost.toFixed(2)} = ${l.line_total.toFixed(2)}, received ${l.quantity_received}`,
      );
    }
    if (o.note) out.push(`Note: ${quoted(o.note)}`);
    if (o.decision_note) out.push(`Decision or cancellation note: ${quoted(o.decision_note)}`);
    return out.join("\n");
  };
  const morePages = (more: boolean, next: string | null) => (more ? `\nMore on the next page: call again with cursor "${next}".` : "");

  registerAppTool(
    server,
    "list_stock",
    {
      title: "List stock",
      description:
        "List the company's active products, a page at a time by SKU: name, category, on hand, reorder point, reorder quantity and preferred supplier. low_only lists only products at or below their reorder point (what needs reordering). Use when the user wants to see, browse or search stock, asks what is running low, or how many of something they have. Use get_inventory_dashboard instead for an overview (stock value, low counts, open and overdue orders), get_product for one product's suppliers, prices and movements, and open_reorder_form to start reordering. Every reply also says how many products are low in all. In apps that show widgets, the list appears as a sortable stock table the user can filter and page through, so reply with a one-line summary instead of repeating the rows.",
      inputSchema: z.object({
        search: z.string().trim().max(80, { error: "search can be at most 80 characters." }).optional().describe("Part of a product's name or SKU."),
        category: z.string().trim().max(60, { error: "category can be at most 60 characters." }).optional().describe("Only this category (exact name, any case)."),
        low_only: z.boolean().default(false).describe("Only products at or below their reorder point."),
        limit: limitInput,
        cursor: cursorInput,
      }),
      outputSchema: ListStockOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    safely("list_stock", ctx, async ({ search, category, low_only, limit, cursor }) => {
      let after: string | null = null;
      if (cursor) {
        const d = decodeCursor(ctx, "stock", cursor, StockPosition);
        if (!d.ok) return toolError(cursorRefusal("list_stock", d.reason));
        after = d.position.sku;
      }
      const page = await listStock(ctx, { search, category, lowOnly: low_only, limit, after });
      const next = page.more ? encodeCursor(ctx, "stock", { sku: page.items.at(-1)!.sku }) : null;
      const lines = page.items.map(
        (i) => `- ${i.sku} ${quoted(i.name)}: ${i.on_hand} ${quoted(i.unit)} on hand, reorder at ${i.reorder_point}${i.low ? " (LOW)" : ""}`,
      );
      const head =
        page.items.length === 0
          ? cursor
            ? "No more products."
            : "No products match."
          : `${page.items.length} product(s)${low_only ? " at or below their reorder point" : ""}:`;
      return {
        content: [{ type: "text", text: `${head}\n${lines.join("\n")}\n${page.low_count} active product(s) in all are at or below their reorder point.${morePages(page.more, next)}` }],
        structuredContent: { items: page.items, low_count: page.low_count, next_cursor: next },
      };
    }),
  );

  server.registerTool(
    "get_product",
    {
      title: "Get a product",
      description:
        "Get one product by SKU: on hand, reorder point and quantity, how many are on order, every supplier's price and minimum order (cheapest first), and its last 10 stock movements. Use when the user asks about one product, to check its price from each supplier, or before ordering it. Use list_stock for several products, and to find the SKU when the user gives a name.",
      inputSchema: z.object({ sku: skuInput }),
      outputSchema: z.object({
        product: ProductShape,
        suppliers: z.array(
          z.object({
            supplier: z.string(),
            unit_cost: z.number(),
            min_order_qty: z.number().int(),
            supplier_sku: z.string().nullable(),
            lead_time_days: z.number().int().nullable(),
            preferred: z.boolean(),
          }),
        ),
        movements: z.array(
          z.object({ at: z.string(), reason: z.string(), quantity: z.number().int(), po_number: z.string().nullable(), note: z.string().nullable() }),
        ),
      }),
      annotations: READ_ONLY,
    },
    safely("get_product", ctx, async ({ sku }) => {
      const r = await getProduct(ctx, sku);
      if (!r.ok) return toolError(r.message);
      const p = r.product;
      const text = [
        `${p.sku} ${quoted(p.name)}${p.active ? "" : " (inactive)"}: ${p.on_hand} ${quoted(p.unit)} on hand, ${p.on_order} on order, reorder ${p.reorder_qty} at ${p.reorder_point}${p.low ? " (LOW)" : ""}.`,
        r.suppliers.length === 0
          ? "No supplier has a price for it yet (a manager adds one with set_supplier_price)."
          : `Suppliers:\n${r.suppliers.map((s) => `- ${quoted(s.supplier)}${s.preferred ? " (preferred)" : ""}: ${s.unit_cost.toFixed(2)} each, minimum ${s.min_order_qty}`).join("\n")}`,
        r.movements.length === 0
          ? "No stock movements yet."
          : `Last movements:\n${r.movements.map((m) => `- ${m.at} ${m.reason} ${m.quantity > 0 ? "+" : ""}${m.quantity}${m.po_number ? ` (${m.po_number})` : ""}${m.note ? ` ${quoted(m.note)}` : ""}`).join("\n")}`,
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { product: p, suppliers: r.suppliers, movements: r.movements } };
    }),
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "List the company's suppliers by name, a page at a time, with contact details, lead time, payment terms, notes, how many products each has a price for and how many orders are open with it. Use when the user asks who supplies what, for a supplier's details, or to find the exact supplier name for create_purchase_order. Inactive suppliers are left out unless include_inactive is true.",
      inputSchema: z.object({
        search: z.string().trim().max(80, { error: "search can be at most 80 characters." }).optional().describe("Part of a supplier's name."),
        include_inactive: z.boolean().default(false),
        limit: limitInput,
        cursor: cursorInput,
      }),
      outputSchema: z.object({ suppliers: z.array(SupplierShape), next_cursor: z.string().nullable() }),
      annotations: READ_ONLY,
    },
    safely("list_suppliers", ctx, async ({ search, include_inactive, limit, cursor }) => {
      let after: string | null = null;
      if (cursor) {
        const d = decodeCursor(ctx, "suppliers", cursor, SupplierPosition);
        if (!d.ok) return toolError(cursorRefusal("list_suppliers", d.reason));
        after = d.position.name;
      }
      const page = await listSuppliers(ctx, { search, includeInactive: include_inactive, limit, after });
      const next = page.more ? encodeCursor(ctx, "suppliers", { name: page.suppliers.at(-1)!.name.toLowerCase() }) : null;
      const lines = page.suppliers.map(
        (s) =>
          `- ${quoted(s.name)}${s.active ? "" : " (inactive)"}: lead time ${s.lead_time_days === null ? "company default" : `${s.lead_time_days} day(s)`}, ${s.products_priced} product(s) priced, ${s.open_orders} open order(s)`,
      );
      return {
        content: [{ type: "text", text: `${page.suppliers.length === 0 ? "No suppliers match." : `${page.suppliers.length} supplier(s):`}\n${lines.join("\n")}${morePages(page.more, next)}` }],
        structuredContent: { suppliers: page.suppliers, next_cursor: next },
      };
    }),
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List the company's purchase orders, newest first, a page at a time, with supplier, status, total, expected date and whether each is overdue. Filter by status (awaiting_approval lists what waits for a manager; an order nobody decides within 3 days becomes expired), by part of the supplier's name, overdue_only (sent, past the expected date, not fully received: chase the supplier) or open_only (not yet closed). An order 14 or more days overdue is flagged for a manager to decide. Every reply also counts how many orders await approval, are overdue, are flagged and are open. Use get_purchase_order for one order's lines.",
      inputSchema: z.object({
        status: z.enum(PO_STATUSES, { error: `status must be one of: ${PO_STATUSES.join(", ")}.` }).optional(),
        supplier: z.string().trim().max(120, { error: "supplier can be at most 120 characters." }).optional().describe("Part of the supplier's name."),
        overdue_only: z.boolean().default(false),
        open_only: z.boolean().default(false).describe("Only orders awaiting approval, approved, sent or partly received."),
        limit: limitInput,
        cursor: cursorInput,
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            po_number: z.string(),
            supplier: z.string(),
            status: z.enum(PO_STATUSES),
            total: z.number(),
            lines: z.number().int(),
            created_at: z.string(),
            expected_by: z.string().nullable(),
            overdue: z.boolean(),
            days_overdue: z.number().int(),
            flagged: z.boolean(),
          }),
        ),
        counts: z.object({ awaiting_approval: z.number().int(), overdue: z.number().int(), flagged: z.number().int(), open: z.number().int() }),
        currency: z.string().nullable(),
        next_cursor: z.string().nullable(),
      }),
      annotations: READ_ONLY,
    },
    safely("list_purchase_orders", ctx, async ({ status, supplier, overdue_only, open_only, limit, cursor }) => {
      let after: number | null = null;
      if (cursor) {
        const d = decodeCursor(ctx, "purchase_orders", cursor, OrderPosition);
        if (!d.ok) return toolError(cursorRefusal("list_purchase_orders", d.reason));
        after = d.position.n;
      }
      const page = await listPurchaseOrders(ctx, { status, supplier, overdueOnly: overdue_only, openOnly: open_only, limit, after });
      const currency = (await getSettings(ctx))?.currency ?? null;
      const last = page.orders.at(-1);
      const next = page.more && last ? encodeCursor(ctx, "purchase_orders", { n: parsePoNumber(last.po_number)! }) : null;
      const lines = page.orders.map(
        (o) =>
          `- ${o.po_number} ${quoted(o.supplier)}: ${statusText(o.status)}, ${money(o.total, currency)}${o.expected_by && (o.status === "sent" || o.status === "partially_received") ? `, expected ${o.expected_by}` : ""}${o.overdue ? ` (OVERDUE ${o.days_overdue} day(s)${o.flagged ? ", FLAGGED for a manager" : ""})` : ""}`,
      );
      const c = page.counts;
      return {
        content: [
          {
            type: "text",
            text: `${page.orders.length === 0 ? "No purchase orders match." : `${page.orders.length} purchase order(s):`}\n${lines.join("\n")}\nIn all: ${c.awaiting_approval} awaiting approval, ${c.overdue} overdue (${c.flagged} flagged), ${c.open} open.${morePages(page.more, next)}`,
          },
        ],
        structuredContent: { orders: page.orders, counts: c, currency, next_cursor: next },
      };
    }),
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Get a purchase order",
      description:
        "Show one purchase order by number (PO-0012, or 12): supplier, status, each line ordered and received, the total, when it was created, decided, sent and is expected, whether it is overdue, and any note. Use when the user asks about one order or wants to approve, reject or receive it. Use list_purchase_orders for several orders or to find a number. In apps that show widgets, it appears as a purchase-order card: a manager can approve or reject an order awaiting approval from the card, and anyone can record a delivery against a sent order, so reply with a one-line summary.",
      inputSchema: z.object({ po_number: poNumberInput }),
      outputSchema: z.object(orderOutput),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    safely("get_purchase_order", ctx, async ({ po_number }) => {
      const r = await getPurchaseOrder(ctx, parsePoNumber(po_number)!);
      if (!r.ok) return toolError(r.message);
      return { content: [{ type: "text", text: describeOrder(r) }], structuredContent: { order: r.order, lines: r.lines, can_approve: canApprove } };
    }),
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record stock going out or coming back for one product, outside purchase orders (use receive_delivery for a supplier's delivery). reason and quantity: sale or damage = how many went out (positive); return = how many came back (positive); adjustment = a signed correction (+5 found, -2 missing); count = the quantity counted on the shelf (0 or more), which sets the stock to it. Stock can't go below zero: a movement that would is refused. Anyone in the company may record one. Pass a new request_id per movement; retrying with the same one never records it twice.",
      inputSchema: z.object({
        sku: skuInput,
        reason: z.enum(MOVEMENT_REASONS, { error: `reason must be one of: ${MOVEMENT_REASONS.join(", ")}.` }),
        quantity: z
          .number({ error: "quantity must be a whole number." })
          .int({ error: "quantity must be a whole number." })
          .min(-1_000_000, { error: "quantity can be at least -1000000." })
          .max(1_000_000, { error: "quantity can be at most 1000000." })
          .describe("See the description: positive for sale, damage and return; signed for adjustment; the counted level for count."),
        note: noteInput("Why, in a few words (optional), e.g. the customer or what was damaged."),
        request_id: requestIdInput,
      }),
      outputSchema: z.object({
        sku: z.string(),
        name: z.string(),
        unit: z.string(),
        reason: z.enum(MOVEMENT_REASONS),
        quantity: z.number().int().describe("As stored: negative out, positive in, 0 for a count that matched."),
        on_hand_before: z.number().int(),
        on_hand_after: z.number().int(),
        low: z.boolean(),
        reorder_point: z.number().int(),
        replayed: z.boolean().describe("True if this request_id was already recorded: nothing new was recorded."),
      }),
      annotations: WRITE_ONCE,
    },
    safely("record_stock_movement", ctx, async ({ sku, reason, quantity, note, request_id }) => {
      if ((reason === "sale" || reason === "damage" || reason === "return") && quantity <= 0) {
        return toolError(`For a ${reason}, quantity is how many ${reason === "return" ? "came back" : "went out"}, so it must be positive.`);
      }
      if (reason === "adjustment" && quantity === 0) return toolError("An adjustment of 0 changes nothing: pass the signed correction, such as 5 or -2.");
      const r = await recordMovement(ctx, { sku, reason, quantity, note, requestId: request_id });
      if (!r.ok) return toolError(r.message);
      const { ok: _ok, ...result } = r;
      const what =
        result.quantity === 0
          ? `The count matches the records: ${result.on_hand_after} ${quoted(result.unit)} of ${result.sku} ${quoted(result.name)}. Nothing to change.`
          : `${result.replayed ? "Already recorded (same request_id), nothing new" : "Recorded"}: ${reason} of ${Math.abs(result.quantity)} for ${result.sku} ${quoted(result.name)}. On hand ${result.on_hand_before} -> ${result.on_hand_after} ${quoted(result.unit)}.`;
      const low = result.low ? ` It is now at or below its reorder point (${result.reorder_point}): consider reordering it with create_purchase_order.` : "";
      return { content: [{ type: "text", text: what + low }], structuredContent: result };
    }),
  );

  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Create a purchase order to one supplier for one or more products, priced from that supplier's price list (get_product shows each supplier's price and minimum order). Use when the user has given the supplier, the products and the quantities. When they only ask to reorder, restock or top up low stock, use open_reorder_form instead so they can choose. If the total is at or above the company's approval threshold (0 means always), it waits for a manager to approve it with approve_purchase_order, for up to 3 days before it expires; otherwise it is final at once, marked sent, with an expected date from the supplier's lead time. Stockroom sends no email: tell the user to send a sent order to the supplier. Anyone in the company may create one. Pass a new request_id per order; retrying with the same one returns the first order instead of a second. In apps that show widgets, the new order appears as a purchase-order card.",
      inputSchema: z.object({
        supplier: supplierNameInput.describe("The supplier's name, as list_suppliers shows it (any case)."),
        lines: linesInput("What to order: each product's SKU and quantity, once per SKU."),
        note: noteInput("A note for the order (optional), e.g. a delivery instruction."),
        request_id: requestIdInput,
      }),
      outputSchema: CreatePurchaseOrderOutput,
      annotations: WRITE_ONCE,
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    safely("create_purchase_order", ctx, async ({ supplier, lines, note, request_id }) => {
      const r = await createPurchaseOrder(ctx, { supplier, lines, note, requestId: request_id });
      if (!r.ok) return toolError(r.message);
      const o = r.order;
      const head = r.replayed
        ? `Already created with this request_id, nothing new: ${o.po_number}.`
        : r.needs_approval
          ? `Created ${o.po_number}. Its total (${money(o.total, o.currency)}) is at or above the approval threshold (${money(r.threshold, o.currency)}), so it waits for a manager to approve it with approve_purchase_order. Nothing goes to the supplier until then.`
          : `Created ${o.po_number} and marked it sent: it is below the approval threshold. Stockroom sends no email, so the user must send it to the supplier. Expected by ${o.expected_by}.`;
      return {
        content: [{ type: "text", text: `${head}\n${describeOrder(r)}` }],
        structuredContent: { order: r.order, lines: r.lines, can_approve: canApprove, needs_approval: r.needs_approval, replayed: r.replayed },
      };
    }),
  );

  registerAppTool(
    server,
    "receive_delivery",
    {
      title: "Receive a delivery",
      description:
        "Record a supplier's delivery against a sent purchase order: the quantities go into stock. Leave out lines when everything still outstanding arrived; pass lines (SKU and quantity) for a partial delivery. More than is outstanding is refused (record any extra with record_stock_movement as an adjustment). The order becomes partially received or received. Anyone in the company may record one. Pass a new request_id per delivery; retrying with the same one never adds the stock twice. In apps that show widgets, the updated order appears as a purchase-order card.",
      inputSchema: z.object({
        po_number: poNumberInput,
        lines: linesInput("Only for a partial delivery: what arrived, each SKU once. Leave out if everything outstanding arrived.").optional(),
        note: noteInput("A note (optional), e.g. the delivery note number or a damaged box."),
        request_id: requestIdInput,
      }),
      outputSchema: z.object({
        ...orderOutput,
        received: z.array(z.object({ sku: z.string(), quantity: z.number().int() })),
        replayed: z.boolean().describe("True if this request_id was already recorded: nothing new was added to stock."),
      }),
      annotations: WRITE_ONCE,
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    safely("receive_delivery", ctx, async ({ po_number, lines, note, request_id }) => {
      const r = await receiveDelivery(ctx, { n: parsePoNumber(po_number)!, lines, note, requestId: request_id });
      if (!r.ok) return toolError(r.message);
      const got = r.received.map((x) => `${x.quantity} x ${x.sku}`).join(", ");
      const head = r.replayed
        ? `Already recorded with this request_id, nothing new added: ${got}.`
        : `Received ${got} into stock. ${r.order.po_number} is now ${statusText(r.order.status)}.`;
      return {
        content: [{ type: "text", text: `${head}\n${describeOrder(r)}` }],
        structuredContent: { order: r.order, lines: r.lines, can_approve: canApprove, received: r.received, replayed: r.replayed },
      };
    }),
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve or reject a purchase order",
      description:
        "Approve or reject a purchase order that is awaiting approval. Company managers only; staff get a permission error. An order nobody decides within 3 days of its creation expires and can no longer be approved: the user creates a new one. Approving makes it final and marks it sent, with an expected date from the supplier's lead time (Stockroom sends no email: the user sends it to the supplier). Rejecting closes it for good; give the reason in note. The user confirms on Stockroom's approval page, in their browser: call this with the decision they gave, and it returns a link for them to open. Nothing changes until they press Approve or Reject there, so don't say it is decided before get_purchase_order shows it. Use list_purchase_orders with status awaiting_approval to find what waits. In apps that show widgets, the decided order appears as a purchase-order card.",
      inputSchema: z.object({
        po_number: poNumberInput,
        decision: z.enum(["approve", "reject"], { error: "decision must be approve or reject." }),
        note: noteInput("For a rejection, why (optional, but helps the person who created it). The user can change it on the approval page."),
      }),
      outputSchema: z.object({ ...orderOutput, replayed: z.boolean() }),
      annotations: OVERWRITES,
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    safely("approve_purchase_order", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("approve or reject purchase orders");
      const n = parsePoNumber(args.po_number)!;
      // An order already decided or expired is answered here, changing
      // nothing. One that still waits is decided only on the approval page
      // (src/approval-page.ts): this tool has no way to do it.
      const r = await decisionSoFar(ctx, n, args.decision);
      if (!r.ok) {
        if (!("undecided" in r)) return toolError(r.message);
        const o = r.order;
        return confirmOnPage(ctx, request, {
          tool: "approve_purchase_order",
          args,
          action: { kind: "order", n, decision: args.decision, note: args.note },
          summary:
            args.decision === "approve"
              ? `Approve ${o.po_number}: ${r.lines.length} line(s), total ${money(o.total, o.currency)}. It becomes final and is marked sent to the supplier.`
              : `Reject ${o.po_number}: ${r.lines.length} line(s), total ${money(o.total, o.currency)}. It is closed for good and nothing is ordered.`,
          check: "get_purchase_order",
        });
      }
      const head =
        args.decision === "approve"
          ? `${r.order.po_number} is already approved; nothing changed now. Stockroom sends no email, so the user must send it to the supplier.`
          : `${r.order.po_number} is already rejected; nothing changed now.`;
      return { content: [{ type: "text", text: `${head}\n${describeOrder(r)}` }], structuredContent: { order: r.order, lines: r.lines, can_approve: canApprove, replayed: r.replayed } };
    }),
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancel a purchase order that nothing has been received against (awaiting approval, approved or sent). Company managers only; staff get a permission error. A partly delivered order can't be cancelled. If it was already sent, the user must tell the supplier too (Stockroom sends no email). The user confirms by typing the PO number before it is cancelled: call it with the order they named, and it asks them. Can't be undone.",
      inputSchema: z.object({
        po_number: poNumberInput,
        reason: noteInput("Why it is cancelled (optional)."),
        ...confirmationInput,
      }),
      outputSchema: z.object({ ...orderOutput, replayed: z.boolean() }),
      annotations: OVERWRITES,
    },
    safely("cancel_purchase_order", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("cancel purchase orders");
      const n = parsePoNumber(args.po_number)!;
      const now = await getPurchaseOrder(ctx, n);
      if (!now.ok) return toolError(now.message);
      if (["awaiting_approval", "approved", "sent"].includes(now.order.status)) {
        const o = now.order;
        const confirmed = await confirmFirst(ctx, request, {
          tool: "cancel_purchase_order",
          args,
          summary: `Cancel ${o.po_number} (${statusText(o.status)}): ${now.lines.length} line(s), total ${money(o.total, o.currency)}.${o.status === "sent" ? " It was already sent, so the supplier must be told as well." : ""} This can't be undone.`,
          word: o.po_number,
          label: `Type ${o.po_number} to cancel it`,
        });
        if (!confirmed.ok) return confirmed.result;
      }
      const r = await cancelPurchaseOrder(ctx, n, args.reason);
      if (!r.ok) return toolError(r.message);
      const head = r.replayed
        ? `${r.order.po_number} was already cancelled; nothing changed.`
        : `Cancelled ${r.order.po_number}.${now.order.status === "sent" ? " It had been sent: the user must tell the supplier." : ""}`;
      return { content: [{ type: "text", text: `${head}\n${describeOrder(r)}` }], structuredContent: { order: r.order, lines: r.lines, can_approve: canApprove, replayed: r.replayed } };
    }),
  );

  // --- Prompt 5: the dashboard and the reorder form ---------------------------
  registerAppTool(
    server,
    "get_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Show the stockroom at a glance: stock value at cost, how many products are low or out of stock, open purchase orders by status with their value, how many are overdue or wait for a manager's approval, and the five lowest products and most overdue orders. Use when the user asks for an overview or a summary, how their stock or purchasing is doing, or what needs attention today. Use list_stock to list products and list_purchase_orders to list orders. It reads only. In apps that show widgets, it appears as a KPI dashboard with a chart of open orders by status, so reply with a one-line summary of what needs attention.",
      inputSchema: z.object({}),
      outputSchema: DashboardOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: DASHBOARD_URI } },
    },
    safely("get_inventory_dashboard", ctx, async () => {
      const d = await inventoryDashboard(ctx);
      const st = d.stock;
      const o = d.orders;
      const text = [
        `Stock: ${st.active_products} active product(s) worth ${money(st.value_at_cost, d.currency)} at cost${st.unpriced_products > 0 ? ` (${st.unpriced_products} with stock have no supplier price and aren't counted)` : ""}; ${st.low} at or below their reorder point, ${st.out_of_stock} out of stock.`,
        `Orders: ${o.open} open worth ${money(o.open_value, d.currency)}; ${o.awaiting_approval} awaiting approval (${money(o.awaiting_approval_value, d.currency)}); ${o.overdue} overdue, ${o.flagged} of them flagged for a manager (${PO_CLOCK.flagAfterDaysOverdue}+ days late).`,
        `Open by status: ${o.by_status.map((b) => `${statusText(b.status)} ${b.orders}`).join(", ")}.`,
        ...(d.low_items.length > 0
          ? ["Lowest products:", ...d.low_items.map((i) => `- ${i.sku} ${quoted(i.name)}: ${i.on_hand} ${quoted(i.unit)} on hand, reorder at ${i.reorder_point}, ${i.on_order} on order`)]
          : ["No product is low."]),
        ...(d.overdue_orders.length > 0
          ? ["Overdue orders:", ...d.overdue_orders.map((x) => `- ${x.po_number} ${quoted(x.supplier)}: expected ${x.expected_by}, ${x.days_overdue} day(s) late${x.flagged ? " (FLAGGED)" : ""}`)]
          : ["No order is overdue."]),
      ];
      if (d.currency === null) text.push("The company hasn't set its settings yet (currency, approval threshold): a manager sets them with update_company_settings.");
      return { content: [{ type: "text", text: text.join("\n") }], structuredContent: d };
    }),
  );

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Open a reorder form, filled in with what needs reordering: each product at or below its reorder point that isn't already covered by what is on order, with its reorder quantity as the suggestion, every supplier's price and minimum order, and the supplier most of them prefer. Use when the user wants to reorder, restock or top up low stock but hasn't given exact lines; pass skus to reorder particular products (low or not) and supplier to start with that supplier. It reads only and orders nothing: the user picks the supplier, lines and quantities in the form, which then calls create_purchase_order. When the user already gave the supplier, SKUs and quantities, call create_purchase_order directly instead. In apps without widgets, propose the order from the suggested lines and ask the user to confirm before calling create_purchase_order. In apps that show widgets, reply with a one-line summary.",
      inputSchema: z.object({
        supplier: supplierNameInput.optional().describe("Start the form with this supplier (its name, any case). Leave out to start with the supplier most of the products prefer."),
        skus: z
          .array(skuInput, { error: "skus must be a list of SKUs." })
          .min(1, { error: "skus needs at least one SKU, or leave it out for every low product." })
          .max(50, { error: "skus can have at most 50 SKUs." })
          .refine((skus) => new Set(skus).size === skus.length, { error: "skus: list each SKU once." })
          .optional()
          .describe("Only these products, low or not. Leave out for every low product not already covered by what is on order."),
      }),
      outputSchema: ReorderFormOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    safely("open_reorder_form", ctx, async ({ supplier, skus }) => {
      const r = await reorderCandidates(ctx, { supplier, skus });
      if (!r.ok) return toolError(r.message);
      const { ok: _ok, ...form } = r;
      const sel = form.selected_supplier;
      const lines = form.items.map((i) => {
        const price = sel ? i.prices.find((p) => p.supplier === sel) : undefined;
        const priced = price ? `${price.unit_cost.toFixed(2)} each from ${quoted(sel)}, minimum ${price.min_order_qty}` : sel ? `no price from ${quoted(sel)}` : "no supplier";
        return `- ${i.sku} ${quoted(i.name)}: ${i.on_hand} ${quoted(i.unit)} on hand, reorder at ${i.reorder_point}, ${i.on_order} on order; suggest ${i.reorder_qty} (${priced})`;
      });
      const head =
        form.items.length === 0
          ? `Nothing needs reordering${form.covered_count > 0 ? `: ${form.covered_count} low product(s) already have enough on order` : ""}.`
          : `${form.items.length} product(s) to reorder${sel ? `, starting with supplier ${quoted(sel)}` : ""}${form.covered_count > 0 ? ` (${form.covered_count} more are low but already have enough on order)` : ""}${form.truncated ? ". More need reordering than the form shows (50)" : ""}:`;
      const tail = `Orders of ${money(form.approval_threshold, form.currency)} or more wait for a manager's approval. Nothing is ordered until create_purchase_order is called.`;
      return { content: [{ type: "text", text: [head, ...lines, tail].join("\n") }], structuredContent: form };
    }),
  );

  // --- The catalog: products, suppliers and prices (managers) -----------------
  const productNameInput = z.string().trim().min(1, { error: "name can't be empty." }).max(120, { error: "name can be at most 120 characters." });
  const unitInput = z.string().trim().min(1, { error: "unit can't be empty." }).max(20, { error: "unit can be at most 20 characters." });
  const categoryInput = z.string().trim().min(1, { error: "category can't be empty." }).max(60, { error: "category can be at most 60 characters." });
  const countInput = (field: string, min: number) =>
    z
      .number({ error: `${field} must be a whole number from ${min} to 1000000.` })
      .int({ error: `${field} must be a whole number from ${min} to 1000000.` })
      .min(min, { error: `${field} must be at least ${min}.` })
      .max(1_000_000, { error: `${field} can be at most 1000000.` });
  const leadTimeInput = z
    .number({ error: "lead_time_days must be a whole number of days from 1 to 180." })
    .int({ error: "lead_time_days must be a whole number of days from 1 to 180." })
    .min(1, { error: "lead_time_days must be at least 1." })
    .max(180, { error: "lead_time_days can be at most 180." });
  const supplierEmailInput = z.email({ error: "email must be an email address like orders@supplier.com." }).max(254, { error: "email can be at most 254 characters." });
  const phoneInput = z.string().trim().max(40, { error: "phone can be at most 40 characters." });
  const termsInput = z.string().trim().max(120, { error: "payment_terms can be at most 120 characters." });
  const supplierNotesInput = z.string().trim().max(1000, { error: "notes can be at most 1000 characters." });
  const describeProduct = (p: { sku: string; name: string; unit: string; on_hand: number; reorder_point: number; reorder_qty: number; preferred_supplier: string | null; active: boolean }) =>
    `${p.sku} ${quoted(p.name)}${p.active ? "" : " (inactive)"}: unit ${quoted(p.unit)}, reorder ${p.reorder_qty} at ${p.reorder_point}, preferred supplier ${p.preferred_supplier ? quoted(p.preferred_supplier) : "none"}, ${p.on_hand} on hand`;

  server.registerTool(
    "add_product",
    {
      title: "Add a product",
      description:
        "Add a product to the company's catalog. Company managers only; staff get a permission error. It starts with 0 on hand: record what is on the shelf with record_stock_movement (reason count). Give each supplier's price with set_supplier_price before ordering it. A SKU already in use is refused.",
      inputSchema: z.object({
        sku: skuInput,
        name: productNameInput,
        unit: unitInput.optional().describe("How it is counted: each (default), box, kg, bag ..."),
        category: categoryInput.optional(),
        reorder_point: countInput("reorder_point", 0).optional().describe("Reorder when on hand falls to this or below (default 0)."),
        reorder_qty: countInput("reorder_qty", 1).optional().describe("How many to order when it does (default 1)."),
        preferred_supplier: supplierNameInput.optional().describe("The usual supplier's name, as list_suppliers shows it."),
      }),
      outputSchema: z.object({ product: ProductShape }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safely("add_product", ctx, async (args) => {
      if (ctx.role !== MANAGER) return managersOnly("add products");
      const r = await addProduct(ctx, args);
      if (!r.ok) return toolError(r.message);
      return {
        content: [{ type: "text", text: `Added ${describeProduct(r.product)}. Record the shelf quantity with record_stock_movement (reason count).` }],
        structuredContent: { product: r.product },
      };
    }),
  );

  server.registerTool(
    "update_product",
    {
      title: "Update a product",
      description:
        "Change a product's name, unit, category, reorder point or quantity, preferred supplier, or make it inactive or active again (inactive products leave list_stock and can't be ordered). Pass only what changes; null clears category or preferred_supplier. Company managers only; staff get a permission error. Stock levels change only through stock movements, never here. The user confirms by typing the SKU before it is saved: call it with the changes they gave, and it asks them.",
      inputSchema: z.object({
        sku: skuInput,
        name: productNameInput.optional(),
        unit: unitInput.optional(),
        category: categoryInput.nullable().optional(),
        reorder_point: countInput("reorder_point", 0).optional(),
        reorder_qty: countInput("reorder_qty", 1).optional(),
        preferred_supplier: supplierNameInput.nullable().optional(),
        active: z.boolean().optional(),
        ...confirmationInput,
      }),
      outputSchema: z.object({ product: ProductShape }),
      annotations: OVERWRITES,
    },
    safely("update_product", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("change products");
      const { sku, confirmation_token: _t, confirm: _c, ...change } = args;
      if (Object.values(change).every((v) => v === undefined)) {
        return toolError("Nothing to change: pass at least one of name, unit, category, reorder_point, reorder_qty, preferred_supplier and active.");
      }
      const before = await getProductSummary(ctx, sku);
      if (!before) return toolError(`No product with SKU ${sku} in this company. Check the SKU with list_stock.`);
      // Numbers and flags show before and after. New text is what the user
      // just gave, so it is shown quoted; stored text is never shown here.
      const changes = [
        change.name !== undefined && `name -> ${quoted(change.name)}`,
        change.unit !== undefined && `unit -> ${quoted(change.unit)}`,
        change.category !== undefined && (change.category === null ? "category cleared" : `category -> ${quoted(change.category)}`),
        change.reorder_point !== undefined && `reorder point ${before.reorder_point} -> ${change.reorder_point}`,
        change.reorder_qty !== undefined && `reorder quantity ${before.reorder_qty} -> ${change.reorder_qty}`,
        change.preferred_supplier !== undefined &&
          (change.preferred_supplier === null ? "preferred supplier cleared" : `preferred supplier -> ${quoted(change.preferred_supplier)}`),
        change.active !== undefined && `active ${before.active} -> ${change.active}`,
      ].filter(Boolean);
      const confirmed = await confirmFirst(ctx, request, {
        tool: "update_product",
        args,
        summary: `Change product ${sku}: ${changes.join("; ")}.`,
        word: sku,
        label: `Type ${sku} to save these changes`,
      });
      if (!confirmed.ok) return confirmed.result;
      const r = await updateProduct(ctx, sku, change);
      if (!r.ok) return toolError(r.message);
      return { content: [{ type: "text", text: `Saved. ${describeProduct(r.product)}.` }], structuredContent: { product: r.product } };
    }),
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier",
      description:
        "Add a supplier to the company. Company managers only; staff get a permission error. lead_time_days is how many days it usually takes to deliver; leave it out to use the company's default. A name already in use (any case) is refused. Then give its prices with set_supplier_price.",
      inputSchema: z.object({
        name: supplierNameInput.describe("The supplier's name, unique in the company."),
        email: supplierEmailInput.optional(),
        phone: phoneInput.optional(),
        lead_time_days: leadTimeInput.optional(),
        payment_terms: termsInput.optional().describe("e.g. Net 30."),
        notes: supplierNotesInput.optional(),
      }),
      outputSchema: z.object({ supplier: SupplierShape }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safely("add_supplier", ctx, async (args) => {
      if (ctx.role !== MANAGER) return managersOnly("add suppliers");
      const r = await addSupplier(ctx, args);
      if (!r.ok) return toolError(r.message);
      return {
        content: [{ type: "text", text: `Added the supplier ${quoted(r.supplier.name)}. Give its prices with set_supplier_price.` }],
        structuredContent: { supplier: r.supplier },
      };
    }),
  );

  server.registerTool(
    "update_supplier",
    {
      title: "Update a supplier",
      description:
        "Change a supplier's name, email, phone, lead time, payment terms or notes, or make it inactive or active again (inactive suppliers can't be ordered from). Pass only what changes; null clears an optional field. Company managers only; staff get a permission error. The user confirms by typing UPDATE before it is saved: call it with the changes they gave, and it asks them.",
      inputSchema: z.object({
        name: supplierNameInput.describe("The supplier's current name."),
        new_name: supplierNameInput.optional(),
        email: supplierEmailInput.nullable().optional(),
        phone: phoneInput.nullable().optional(),
        lead_time_days: leadTimeInput.nullable().optional().describe("null: use the company's default."),
        payment_terms: termsInput.nullable().optional(),
        notes: supplierNotesInput.nullable().optional(),
        active: z.boolean().optional(),
        ...confirmationInput,
      }),
      outputSchema: z.object({ supplier: SupplierShape }),
      annotations: OVERWRITES,
    },
    safely("update_supplier", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("change suppliers");
      const { name, confirmation_token: _t, confirm: _c, ...change } = args;
      if (Object.values(change).every((v) => v === undefined)) {
        return toolError("Nothing to change: pass at least one of new_name, email, phone, lead_time_days, payment_terms, notes and active.");
      }
      const before = await getSupplier(ctx, name);
      if (!before) return toolError(`No supplier named ${quoted(name)} in this company. Check the name with list_suppliers.`);
      const shown = (field: string, v: string | null | undefined) => v !== undefined && (v === null ? `${field} cleared` : `${field} -> ${quoted(v)}`);
      const changes = [
        shown("name", change.new_name),
        shown("email", change.email),
        shown("phone", change.phone),
        change.lead_time_days !== undefined &&
          `lead time ${before.lead_time_days ?? "company default"} -> ${change.lead_time_days ?? "company default"}`,
        shown("payment terms", change.payment_terms),
        shown("notes", change.notes),
        change.active !== undefined && `active ${before.active} -> ${change.active}`,
      ].filter(Boolean);
      const confirmed = await confirmFirst(ctx, request, {
        tool: "update_supplier",
        args,
        summary: `Change this supplier (${before.products_priced} product(s) priced, ${before.open_orders} open order(s)): ${changes.join("; ")}.`,
        word: "UPDATE",
        label: "Type UPDATE to save these changes",
      });
      if (!confirmed.ok) return confirmed.result;
      const r = await updateSupplier(ctx, name, change);
      if (!r.ok) return toolError(r.message);
      return { content: [{ type: "text", text: `Saved the supplier ${quoted(r.supplier.name)}.` }], structuredContent: { supplier: r.supplier } };
    }),
  );

  server.registerTool(
    "set_supplier_price",
    {
      title: "Set a supplier's price",
      description:
        "Add or replace what one supplier charges for one product, in the company's currency, with its minimum order quantity. New purchase orders to that supplier use it; orders already made keep their prices. Company managers only; staff get a permission error. Replacing an existing price asks the user to type UPDATE first: call it with the values they gave, and it asks them. A new price is saved at once.",
      inputSchema: z.object({
        supplier: supplierNameInput.describe("The supplier's name, as list_suppliers shows it."),
        sku: skuInput,
        unit_cost: z
          .number({ error: "unit_cost must be a number from 0 to 9999999999.99." })
          .min(0, { error: "unit_cost can't be negative." })
          .max(9_999_999_999.99, { error: "unit_cost can be at most 9999999999.99." })
          .describe("Price per unit, in the company's currency."),
        min_order_qty: countInput("min_order_qty", 1).default(1).describe("The fewest the supplier accepts per order (default 1)."),
        supplier_sku: z.string().trim().max(40, { error: "supplier_sku can be at most 40 characters." }).nullable().optional().describe("The supplier's own code for it."),
        ...confirmationInput,
      }),
      outputSchema: z.object({
        supplier: z.string(),
        sku: z.string(),
        name: z.string(),
        unit_cost: z.number(),
        min_order_qty: z.number().int(),
        supplier_sku: z.string().nullable(),
        currency: z.string().nullable(),
        previous: z.object({ unit_cost: z.number(), min_order_qty: z.number().int(), supplier_sku: z.string().nullable() }).nullable(),
      }),
      annotations: OVERWRITES,
    },
    safely("set_supplier_price", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("set supplier prices");
      const unitCost = Math.round(args.unit_cost * 100) / 100;
      const now = await getSupplierPrice(ctx, args.supplier, args.sku);
      if (!now.ok) return toolError(now.message);
      if (now.current) {
        const confirmed = await confirmFirst(ctx, request, {
          tool: "set_supplier_price",
          args,
          summary: `Replace this supplier's price for ${args.sku}: ${now.current.unit_cost.toFixed(2)} -> ${unitCost.toFixed(2)} per unit, minimum order ${now.current.min_order_qty} -> ${args.min_order_qty}. Orders already made keep their prices.`,
          word: "UPDATE",
          label: "Type UPDATE to replace the price",
        });
        if (!confirmed.ok) return confirmed.result;
      }
      const r = await setSupplierPrice(ctx, { ...args, unit_cost: unitCost });
      if (!r.ok) return toolError(r.message);
      const { ok: _ok, ...result } = r;
      const was = result.previous ? ` (was ${result.previous.unit_cost.toFixed(2)}, minimum ${result.previous.min_order_qty})` : "";
      return {
        content: [
          {
            type: "text",
            text: `${quoted(result.supplier)} now charges ${money(result.unit_cost, result.currency)} per unit for ${result.sku} ${quoted(result.name)}, minimum order ${result.min_order_qty}${was}.`,
          },
        ],
        structuredContent: result,
      };
    }),
  );

  // --- Prompt 6: CSV imports, in one call (NOTES.md sections 3 and 7) --------
  // A supplier's price list or a stock count. The file comes in as a tool
  // argument (so it is small), every row is checked, and the good ones are
  // written with the import's record in one transaction (src/imports.ts). No
  // queue: see src/imports.ts for why one turned out not to be needed.
  server.registerTool(
    "import_csv",
    {
      title: "Import a price list or a stock count from CSV",
      description:
        `Use this when the user pastes, attaches or sends a supplier's price list or a stock count as CSV rows and wants it loaded: this is the only tool that loads one, so look the supplier up if needed and then call it, rather than only answering. ` +
        `Import a CSV file into the user's company: kind price_list is one supplier's prices (header ${CSV_COLUMNS.price_list.required.join(",")}, optionally ${CSV_COLUMNS.price_list.optional.join(" and ")}; pass supplier, the supplier's exact name as list_suppliers shows it, e.g. "Acme Supply Ltd" where the user said "Acme": if you don't have the exact name, call list_suppliers first), and kind stock_count is what was counted on the shelves (header ${CSV_COLUMNS.stock_count.required.join(",")}): each product's stock is set to the counted quantity, and the difference is recorded as a count movement. ` +
        `Company managers only; staff get a permission error. At most ${CSV_LIMITS.maxRows} rows and ${CSV_LIMITS.maxBytes / 1000} KB: split a larger file and import each part with its own request_id. Pass the user's rows exactly as given: never invent, correct or drop one. ` +
        "The user confirms by typing IMPORT before anything is written, and the rows count against the plan's monthly import rows. Good rows are saved at once, all together, and the reply lists the rows that failed and why (row 1 is the first row after the header): to fix them, send a CSV of only those rows, corrected, with a new request_id. Retrying with the same request_id and file never imports twice. " +
        "For one price, use set_supplier_price; for one product's stock, record_stock_movement.",
      inputSchema: z.object({
        kind: z.enum(IMPORT_KINDS, { error: `kind must be one of: ${IMPORT_KINDS.join(", ")}.` }),
        supplier: supplierNameInput.optional().describe("For a price_list only: the supplier's exact name as list_suppliers shows it (case doesn't matter, but a shortened name like \"Acme\" for \"Acme Supply Ltd\" is refused)."),
        csv: z
          .string()
          .min(1, { error: "csv is empty." })
          .max(CSV_LIMITS.maxBytes, { error: `csv can be at most ${CSV_LIMITS.maxBytes} characters. Split it into smaller files.` })
          .describe("The CSV text, header line first. Put values that contain a comma in double quotes."),
        request_id: requestIdInput,
        ...confirmationInput,
      }),
      outputSchema: z.object({
        kind: z.enum(IMPORT_KINDS),
        supplier: z.string().nullable(),
        total_rows: z.number().int(),
        changed_rows: z.number().int().describe("Rows that changed a price or a stock level."),
        unchanged_rows: z.number().int().describe("Rows that matched what was already stored."),
        failed_rows: z.number().int(),
        failures: z.array(z.object({ reason: z.string(), count: z.number().int(), rows: z.string().describe("Row numbers, e.g. 2-4, 9.") })),
        replayed: z.boolean().describe("True if this request_id already imported this file: nothing new was written."),
      }),
      // It replaces prices and stock levels, so hosts should ask too; the same
      // request_id and file twice is one import.
      annotations: OVERWRITES,
    },
    safely("import_csv", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("import price lists and stock counts");
      if (args.kind === "price_list" && !args.supplier) {
        return toolError("A price list is one supplier's prices: pass supplier, the supplier's name as list_suppliers shows it. Nothing was imported.");
      }
      if (args.kind === "stock_count" && args.supplier) return toolError("A stock count isn't for one supplier: leave out supplier. Nothing was imported.");
      const file = readCsv(args.kind, args.csv);
      if (!file.ok) return toolError(`${file.reason} Nothing was imported.`);
      // The rows come from the plan's monthly import rows (step 20). Checked
      // before asking, counted after the user says yes.
      const rows = file.rows.length;
      const fits = await usePlan(ctx, { importRows: rows }, { dryRun: true });
      if (!fits.ok) return planRefusal(ctx, "import_csv", fits.refusal);
      // The seal binds a hash of these exact arguments, CSV included, so a
      // confirmed file can't be swapped for another (src/confirm.ts).
      const share = shareText(fits.planId, "importRows", rows, fits.used.importRows);
      const confirmed = await confirmFirst(ctx, request, {
        tool: "import_csv",
        args,
        summary:
          args.kind === "price_list"
            ? `Import a price list of ${rows} row(s) for the supplier ${quoted(args.supplier)}. Each listed product's price from this supplier is added, or replaced if it has one; orders already made keep their prices. This uses ${share}.`
            : `Import a stock count of ${rows} row(s). Each listed product's stock is set to the counted quantity, and the difference is recorded as a count movement. This uses ${share}.`,
        word: "IMPORT",
        label: "Type IMPORT to import this file",
      });
      if (!confirmed.ok) return confirmed.result;
      const taken = await usePlan(ctx, { importRows: rows });
      if (!taken.ok) return planRefusal(ctx, "import_csv", taken.refusal);
      const undo = () => giveBack(ctx, { importRows: rows }, taken.month);
      const r = await runImport(ctx, { kind: args.kind, supplier: args.supplier, rows: file.rows, requestId: args.request_id }).catch(async (err: unknown) => {
        await undo();
        throw err;
      });
      // Only a new import uses the plan: a refused or repeated one doesn't.
      if (!r.ok || r.replayed) await undo();
      if (!r.ok) return toolError(r.message);
      const { ok: _ok, ...result } = r;
      const what = result.kind === "price_list" ? `Price list for ${quoted(result.supplier)}` : "Stock count";
      const text = [
        `${result.replayed ? "Already imported with this request_id; nothing new was written. " : ""}${what}: ${result.total_rows} row(s), ${result.changed_rows} changed, ${result.unchanged_rows} already up to date, ${result.failed_rows} failed.`,
        ...result.failures.map((f) => `- ${f.count} row(s) failed: ${f.reason} Rows ${f.rows}.`),
        result.failed_rows > 0 ? "To fix the failed rows, send a CSV of only those rows, corrected, with a new request_id." : "",
      ].filter(Boolean);
      return { content: [{ type: "text", text: text.join("\n") }], structuredContent: result };
    }),
  );

  // --- Prompt 6: the weekly reorder review (the Skills extra) ----------------
  // The skills themselves are served by registerSkills (src/skills.ts). These
  // two tools are the playbook's editor and the fallback for clients that
  // don't support Skills over MCP yet.
  server.registerTool(
    "update_company_playbook",
    {
      title: "Set the company's purchasing playbook",
      description: `Set the user's company's purchasing playbook: its weekly purchasing budget, its reorder rules and who approves what. Use when the user wants to set or change the weekly budget, the rules for how much to reorder, or the approvers. Company managers only; staff get a permission error. Stockroom serves it to everyone in the company as the company-playbook skill, used by the weekly reorder review. Pass only what changes; the first time, all three are required. Each rule or approver line is one short line of plain text (no line breaks or backticks): at most ${PLAYBOOK_LIMITS.rulesItems} rules of ${PLAYBOOK_LIMITS.ruleLength} characters and ${PLAYBOOK_LIMITS.approversItems} approver lines of ${PLAYBOOK_LIMITS.approverLength} characters, and a list you pass replaces the current one. The user confirms by typing UPDATE before it is saved: call it with the values they gave, and it asks them. After a change, AI apps may ask each user to approve the updated skill again.`,
      inputSchema: playbookChange.extend(confirmationInput),
      outputSchema: z.object({ playbook: Playbook }),
      // It overwrites the previous playbook; the same values twice leave the
      // same playbook (and the same skill).
      annotations: OVERWRITES,
    },
    safely("update_company_playbook", ctx, async (args, request) => {
      if (ctx.role !== MANAGER) return managersOnly("change the company playbook");
      const { confirmation_token: _token, confirm: _confirm, ...change } = args;
      if (change.weekly_budget === undefined && change.reorder_rules === undefined && change.approvers === undefined) {
        return toolError("Nothing to change: pass at least one of weekly_budget, reorder_rules and approvers.");
      }
      // Counts, not the stored text, so the form can't be filled with
      // injected words (src/untrusted.ts).
      const now = await getPlaybook(ctx);
      const changes = [
        change.weekly_budget !== undefined && `weekly budget ${now ? now.weekly_budget.toFixed(2) : "(not set)"} -> ${change.weekly_budget.toFixed(2)}`,
        change.reorder_rules !== undefined && `replace the ${now?.reorder_rules.length ?? 0} reorder rule(s) with ${change.reorder_rules.length}`,
        change.approvers !== undefined && `replace the ${now?.approvers.length ?? 0} approver line(s) with ${change.approvers.length}`,
      ].filter(Boolean);
      const confirmed = await confirmFirst(ctx, request, {
        tool: "update_company_playbook",
        args,
        summary: `Change the purchasing playbook that everyone in this company gets as a skill: ${changes.join("; ")}. The previous values are overwritten.`,
        word: "UPDATE",
        label: "Type UPDATE to save the playbook",
      });
      if (!confirmed.ok) return confirmed.result;
      const result = await updatePlaybook(ctx, change);
      if (!result.ok) {
        return toolError(`This company has no playbook yet, so the first update must set all three. Missing: ${result.missing.join(", ")}. Ask the user for them.`);
      }
      const p = result.playbook;
      return {
        content: [
          {
            type: "text",
            text: `Company playbook saved: weekly budget ${p.weekly_budget > 0 ? `${p.weekly_budget.toFixed(2)} ${p.currency ?? "(currency not set)"}` : "none"}, ${p.reorder_rules.length} reorder rule(s), ${p.approvers.length} approver line(s). Everyone in the company now gets it as the company-playbook skill; AI apps that already loaded it may ask each user to approve the new version.`,
          },
        ],
        structuredContent: { playbook: p },
      };
    }),
  );

  server.registerTool(
    "get_reorder_review_guide",
    {
      title: "Get the weekly reorder review guide",
      description:
        "Get the steps of Stockroom's weekly reorder review, its write-up template, and the user's company's purchasing playbook (weekly budget, reorder rules, approvers), as text. Use when the user asks for the weekly review, a weekly stock check or what to order this week, and the weekly-reorder-review skill isn't available in this app; if the skill is available, load it instead. Then follow the steps: each one is an ordinary tool call. It reads only.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        procedure: z.string().describe("The weekly-reorder-review SKILL.md."),
        template: z.string().describe("The review's write-up template."),
        playbook: Playbook.nullable().describe("The company's playbook, or null if a manager hasn't set one."),
      }),
      annotations: READ_ONLY,
    },
    safely("get_reorder_review_guide", ctx, async () => {
      const g = await reviewGuideFor(ctx);
      const playbook = g.playbookText ?? "This company has no purchasing playbook yet: there is no weekly budget and no special reorder rules or approvers, so don't invent any. A manager can set one with update_company_playbook.";
      return {
        content: [{ type: "text", text: `${g.procedure}\n\n---\n\nThe review template (references/review-template.md):\n\n${g.template}\n\n---\n\n${playbook}` }],
        structuredContent: { procedure: g.procedure, template: g.template, playbook: g.playbook },
      };
    }),
  );

  // --- Step 20: paying for a plan, outside the chat -------------------------
  // The server creates the Stripe Checkout session for the company in the
  // verified token and records it in Neon; the user pays on Stripe's page.
  // The plan changes only when Stripe's signed webhook says so
  // (src/billing.ts), never because this tool or the user says it was paid.
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's Stockroom Inventory plan",
      description:
        "Start paying for a Stockroom Inventory plan for the user's company, or switch to another plan. Company managers only. " +
        "Returns a secure Stripe link for the user to open in their browser: payment happens on Stripe's page, never in the chat, so never ask the user for card details. " +
        "The plan changes only after Stripe confirms the payment, usually within a minute; until then, don't tell the user the plan has changed. " +
        `Plans: ${PLAN_IDS.join(", ")}; the result links to the page comparing them.`,
      inputSchema: z.object({
        plan: z.enum(PLAN_IDS, { error: `plan must be one of: ${PLAN_IDS.join(", ")}.` }).describe("The plan to pay for: starter, team or business."),
      }),
      outputSchema: z.object({
        kind: z
          .enum(["checkout", "portal", "already", "opened", "not_opened"])
          .describe("checkout: a new subscription; portal: a change to the current one; already: nothing to do; opened / not_opened: the user's answer when their app offered to open the Stripe page (nothing is paid until Stripe confirms)."),
        plan: z.string().describe("The plan asked for."),
        price: z.string().describe("Its price, per company per month."),
        url: z.string().optional().describe("The Stripe page for the user to open. Absent when kind is 'already'."),
        trial_days: z.number().int().optional().describe("Free trial days included, if any."),
        expires_at: z.string().optional().describe("When the Checkout link stops working (ISO 8601, UTC)."),
        plans_page: z.string().describe("The page comparing every plan."),
      }),
      annotations: {
        readOnlyHint: false,
        // Starts a payment page; nothing is charged or changed until the user
        // pays on Stripe and Stripe confirms.
        destructiveHint: false,
        // Each call makes a new Checkout session.
        idempotentHint: false,
        // Talks to Stripe.
        openWorldHint: true,
      },
    },
    safely("upgrade_plan", ctx, async (args, request) => {
      // Only a manager pays for the company. The company's creator is a
      // manager (src/auth.ts: creatorRole), so manager covers "the owner".
      if (ctx.role !== MANAGER) return managersOnly("change the company's plan");
      const { plan } = args;
      const plansPage = plansPageUrl();

      // A retry after the client asked the user to open the Stripe page
      // (src/confirm.ts, URL mode). The answer says only whether the page was
      // opened, never that anything was paid, and no new session is made.
      const answer = await linkAnswer(ctx, request, "upgrade_plan", args);
      if (answer.kind === "refused") return answer.result;
      if (answer.kind === "answered") {
        const asked = PLANS[plan];
        const opened = answer.action === "accept";
        return {
          content: [
            {
              type: "text",
              text: opened
                ? `The user opened Stripe's page for the ${asked.name} plan. Nothing has changed yet: the plan changes only when Stripe confirms the payment, usually within a minute of paying. Don't say it has changed; get_my_plan shows the current plan.`
                : `The user didn't open Stripe's page, so nothing was paid or changed. Don't ask again unless they want to upgrade; the plans are at ${plansPage}.`,
            },
          ],
          structuredContent: { kind: opened ? ("opened" as const) : ("not_opened" as const), plan: asked.id, price: formatPrice(asked), plans_page: plansPage },
        };
      }

      let start;
      try {
        start = await startCheckout(ctx, plan);
      } catch (err) {
        // A setup problem (no key, a live key, prices not created) says
        // what to fix; anything else goes to safely()'s generic answer.
        if (err instanceof BillingNotConfigured) {
          return toolError(`Payments aren't set up on this Stockroom server yet, so nothing was started. Tell the user that whoever runs the server must finish the Stripe setup. (${err.message})`);
        }
        throw err;
      }
      const price = formatPrice(start.plan);
      if (start.kind === "already") {
        return {
          content: [{ type: "text", text: `The company is already on the ${start.plan.name} plan (${price}, status ${start.status}). Nothing to pay.` }],
          structuredContent: { kind: start.kind, plan: start.plan.id, price, plans_page: plansPage },
        };
      }

      // A client that can open links asks the user to open Stripe's page
      // itself: URL mode, never a form, because this is a payment.
      if (clientSupportsUrlElicitation(request.mcpReq)) {
        const trialNote = start.kind === "checkout" && start.trialDays ? ` It starts with a ${start.trialDays}-day free trial.` : "";
        return askToOpenLink(ctx, request, {
          tool: "upgrade_plan",
          args,
          url: start.url,
          message:
            start.kind === "portal"
              ? `Open Stripe's page to switch this company from ${start.from.name} to ${start.plan.name} (${price}). Stripe shows any price difference before you confirm.`
              : `Open Stripe's secure Checkout page to pay for the ${start.plan.name} plan (${price}).${trialNote} Card details go only to Stripe.`,
        });
      }

      // The fallback: the link as plain text, for the user to open.
      if (start.kind === "portal") {
        return {
          content: [
            {
              type: "text",
              text:
                `To switch from ${start.from.name} to ${start.plan.name} (${price}), ask the user to open this Stripe page and confirm the change: ${start.url} ` +
                "Stripe shows any price difference before they confirm. The plan changes once Stripe confirms.",
            },
          ],
          structuredContent: { kind: start.kind, plan: start.plan.id, price, url: start.url, plans_page: plansPage },
        };
      }
      const trial = start.trialDays ? ` It starts with a ${start.trialDays}-day free trial.` : "";
      return {
        content: [
          {
            type: "text",
            text:
              `Ask the user to open this secure Stripe Checkout page to pay for the ${start.plan.name} plan (${price}):${trial} ${start.url} ` +
              `The link works until ${start.expiresAt}. Card details go only to Stripe, never through the chat. The plan changes once Stripe confirms the payment.`,
          },
        ],
        structuredContent: {
          kind: start.kind,
          plan: start.plan.id,
          price,
          url: start.url,
          ...(start.trialDays ? { trial_days: start.trialDays } : {}),
          expires_at: start.expiresAt,
          plans_page: plansPage,
        },
      };
    }),
  );

  // What the company pays for and has used this month. Exempt from the plan
  // check (src/plan-check.ts), so it answers even when the plan has lapsed or
  // a limit is reached. Reads the plan from Neon, not the usage object's
  // copy, and refreshes that copy while it is there.
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show the company's plan and usage",
      description:
        "Show the user's company's Stockroom Inventory plan (Starter, Team or Business), its status, when it renews, and how much of each monthly limit it has used: tool calls and import rows, with the date they reset. " +
        "Use when the user asks about their plan, subscription, billing, limits or usage, or after a tool says a monthly limit was reached or the company has no active plan. " +
        "It reads only and works whatever the plan. To change the plan, a manager uses upgrade_plan; payment happens on Stripe's page, never in the chat. " +
        "In apps that show widgets, the usage appears as a small card with bars, so reply with a one-line summary.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        plan: z
          .object({ id: z.string(), name: z.string(), price: z.string() })
          .nullable()
          .describe("The plan, or null if the company hasn't chosen one."),
        status: z.string().nullable().describe("Stripe's subscription status: trialing, active, past_due, canceled ..., or null with no plan."),
        usable: z.boolean().describe("Whether tools work: true for trialing, active and past_due."),
        renews_on: z.string().nullable().describe("When the current period (or trial) ends, YYYY-MM-DD."),
        month: z.string().describe("The month being counted, YYYY-MM, in UTC."),
        resets_on: z.string().describe("When this month's counts go back to zero, YYYY-MM-DD."),
        meters: z.array(
          z.object({
            meter: z.enum(METERS),
            label: z.string(),
            used: z.number().int(),
            limit: z.number().int().nullable().describe("The month's limit, or null with no usable plan."),
          }),
        ),
        can_upgrade: z.boolean().describe("Whether this user may change the plan (company managers only)."),
        plans_page: z.string().describe("The page comparing every plan, to open in a browser."),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: PLAN_USAGE_URI } },
    },
    safely("get_my_plan", ctx, async () => {
      const current = await refreshPlan(ctx);
      const usage = await companyUsage(ctx).usage();
      const plan = current ? PLANS[current.planId] : null;
      const usable = current !== null && (PLAN_USABLE_STATUSES as readonly string[]).includes(current.status);
      const meters = METERS.map((meter) => ({
        meter,
        label: METER_LABELS[meter],
        used: usage.used[meter],
        limit: plan && usable ? plan.limits[meter] : null,
      }));
      const structured = {
        plan: plan ? { id: plan.id, name: plan.name, price: formatPrice(plan) } : null,
        status: current?.status ?? null,
        usable,
        renews_on: current?.currentPeriodEnd?.slice(0, 10) ?? null,
        month: usage.month,
        resets_on: usage.resetsOn,
        meters,
        can_upgrade: ctx.role === MANAGER,
        plans_page: plansPageUrl(),
      };
      const lines = meters.map((m) => `${m.label}: ${m.used.toLocaleString("en-US")}${m.limit === null ? "" : ` of ${m.limit.toLocaleString("en-US")}`}`).join("; ");
      const head = !plan
        ? "The company has no Stockroom Inventory plan yet, so only get_my_plan, upgrade_plan and list_my_companies work."
        : usable
          ? `The company is on the ${plan.name} plan (${formatPrice(plan)}), status ${current!.status}${structured.renews_on ? `, renewing on ${structured.renews_on}` : ""}.`
          : `The company's ${plan.name} plan is ${current!.status.replace("_", " ")}, so only get_my_plan, upgrade_plan and list_my_companies work.`;
      const next = ctx.role === MANAGER ? "upgrade_plan changes the plan, on Stripe's page." : "Only a company manager can change the plan.";
      return {
        content: [{ type: "text", text: `${head} Used in ${usage.month} (resets on ${usage.resetsOn}): ${lines}. ${next} Plans: ${structured.plans_page}` }],
        structuredContent: structured,
      };
    }),
  );

  // --- Widgets (step 9): the ui:// resources tools point to ---------------
  registerWidgets(server);

  // --- Skills over MCP (the Skills extra): weekly-reorder-review for every
  // company, and the company-playbook skill for the caller's own company only.
  registerSkills(server, ctx);

  return server;
}

// Created once, when the Worker starts. It holds only the factory, never a
// server instance or anything about a request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// The auth server, created on the first request and then reused. Not at
// startup, because Better Auth reads D1 when it starts, and Workers allow I/O
// only inside a request. Like the MCP handler it keeps nothing about a
// request in memory: users, sessions and tokens all live in D1.
let auth: Auth | undefined;
const getAuth = () => (auth ??= createAuth(env));

// The protected resource that access tokens must be issued for (their aud).
const MCP_RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;

// A 403 in the shape MCP clients expect: a JSON-RPC error with a message
// that tells the user what to do. The token is valid, so asking for a new
// one (a 401) wouldn't help.
function forbidden(message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32001, message }, id: null },
    { status: 403 },
  );
}

// The JSON-RPC methods in a request body, for the gate's scope check. The
// body is read from a copy, so the MCP handler still gets the original. A
// body that isn't JSON yields no methods: the MCP handler rejects it.
async function methodsIn(request: Request): Promise<unknown[]> {
  if (request.method !== "POST") return [];
  try {
    const body: unknown = await request.clone().json();
    const messages = Array.isArray(body) ? body : [body];
    return messages.map((m) => (m && typeof m === "object" ? (m as { method?: unknown }).method : undefined));
  } catch {
    return [];
  }
}

// The /mcp gate. requireMcpAuth checks, with jose's jwtVerify:
//   - the signature, against our own JWKS, in-process (no network call);
//   - the issuer (iss) is this Worker's Better Auth, <BETTER_AUTH_URL>/api/auth;
//   - the audience (aud) is MCP_RESOURCE, this server's /mcp and nothing
//     else, so a token Better Auth issued for any other resource, or with no
//     resource at all, is refused (MCP: "MUST NOT accept any tokens that were
//     not explicitly issued for the MCP server");
//   - the expiry (exp): an expired token is refused, with no grace period;
//   - an azp claim (the client it was issued to) is present.
// Any failure is a 401 with WWW-Authenticate: Bearer error="invalid_token",
// error_description, resource_metadata and scope, which tells Claude and
// ChatGPT where to sign in and which scopes to ask for (CONNECT_SCOPES).
// No token at all is the same 401 without the error.
// The token itself goes no further than this function: it is never handed
// to the MCP server, logged, or sent to another service (no passthrough).
// Created on first use, for the same reason as getAuth.
let mcpGate: ((request: Request) => Promise<Response>) | undefined;
const getMcpGate = () =>
  (mcpGate ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      // Scopes first (src/scopes.ts): every request needs stockroom:read, and
      // the extension methods that change something (events/subscribe,
      // tasks/cancel ...) need stockroom:write. Thrown as insufficient_scope,
      // requireMcpAuth answers 403 with a challenge naming the scopes to ask
      // for, so the client can get the user's approval and retry. A tool's
      // own scope is checked by the SDK from TOOL_SCOPES, after this.
      const held = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
      for (const method of [undefined, ...(await methodsIn(request))]) {
        const needed = requiredScopeFor(method);
        if (!held.includes(needed)) {
          throw createInsufficientScopeError(
            scopesToRequest(held, [SCOPE.read, needed]),
            `This needs the ${needed} permission. Ask the user to reconnect and approve it.`,
          );
        }
      }
      // Resolve the tenant context once for this request (src/tenant.ts):
      // the user and company from the verified token, membership and the
      // current role from D1, so removing or demoting someone takes effect
      // on their next call. The only place a company is chosen.
      const resolved = await resolveTenant(env.AUTH_DB, { userId: claims.sub, orgId: claims[ORG_CLAIM] });
      if (!resolved.ok) {
        // The token itself was valid, so the refusal is logged (never the
        // token): a removed member who keeps calling is worth seeing.
        console.log(
          JSON.stringify({
            event: "mcp_refused",
            reason: resolved.reason,
            orgId: typeof claims[ORG_CLAIM] === "string" ? claims[ORG_CLAIM] : null,
            userId: typeof claims.sub === "string" ? claims.sub : null,
          }),
        );
        return forbidden(
          resolved.reason === "no_company"
            ? "This connection has no company. Disconnect the Stockroom connector and connect again."
            : resolved.reason === "not_member"
              ? "You are no longer a member of the company this connection was made for. Disconnect the Stockroom connector and connect again with a company you belong to."
              : "Your company isn't set up on this Stockroom server yet. Tell the user to ask whoever runs the server to finish setting up their company.",
        );
      }
      const ctx = resolved.ctx;
      // Hand the verified identity to the MCP server. It reaches
      // createServer as ctx.authInfo; nothing from the request body can set it.
      return handler.fetch(request, {
        authInfo: {
          // Deliberately empty: nothing past this gate needs the raw token,
          // and code that never holds it can't pass it on to another service
          // (test/scopes.test.ts checks the source for that).
          token: "",
          clientId: typeof claims.azp === "string" ? claims.azp : "",
          // The SDK's per-tool scope check (src/scopes.ts) reads these.
          scopes: held,
          expiresAt: claims.exp,
          resource: new URL(MCP_RESOURCE),
          extra: tenantAuthExtra(ctx),
        },
      });
    },
    // challengeScopes: the scopes a 401 tells the client to ask for.
    { resource: MCP_RESOURCE, challengeScopes: CONNECT_SCOPES },
  ));

// The one Durable Object class: each company's monthly usage counter (step 20,
// billing). Cloudflare finds it by this export.
export { CompanyUsage } from "./company-usage";

// Step 18 (risks 4 and 5): Better Auth's organization plugin serves some 30
// endpoints under /api/auth/organization/ that a signed-in browser could call
// directly: create a company, change a member's role, remove a member,
// invite, delete a company. Those would be a second way to do what our tools
// do, with no scope, no confirmation, no audit row and no limit on how many
// companies one account makes. So only the endpoints our own pages call
// (src/pages.ts) are reachable from outside. Our server code still uses the
// rest through auth.api (sign-up's personal company, invite_member,
// remove_member), which never goes through this router.
const BROWSER_ORGANIZATION_PATHS = new Set([
  "/api/auth/organization/list", // /choose-company
  "/api/auth/organization/set-active", // /choose-company
  "/api/auth/organization/get-invitation", // /accept-invitation
  "/api/auth/organization/accept-invitation", // /accept-invitation
  "/api/auth/organization/reject-invitation", // /accept-invitation
]);

// Wrapped in an object with fetch(): exporting the handler directly would make
// Wrangler treat it as a WorkerEntrypoint class.
export default {
  fetch: (request, env, ctx) => {
    const { pathname } = new URL(request.url);
    // Better Auth's endpoints, plus the discovery documents MCP clients read:
    // /.well-known/oauth-protected-resource (served by the mcp() plugin) and
    // /.well-known/oauth-authorization-server/api/auth (the issuer's metadata).
    if (pathname.startsWith("/api/auth/organization/") && !BROWSER_ORGANIZATION_PATHS.has(pathname)) {
      return Response.json({ code: "NOT_FOUND", message: "Not found." }, { status: 404 });
    }
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }
    // Step 20: Stripe's webhook. No token, because Stripe can't sign in: the
    // signature, checked first thing in src/billing.ts, is the authentication.
    if (pathname === "/stripe/webhook") return handleStripeWebhook(request);
    // The approval page's own calls (src/approval-page.ts). They change data
    // without a token, so that file checks the site, the session and the role.
    if (pathname === "/approve/view" || pathname === "/approve/decide") {
      return handleApproval(request, getAuth(), pathname === "/approve/view" ? "view" : "decide");
    }
    // The sign-in, choose-company, consent and approval pages, and (step 20)
    // /plans and /billing/done.
    const page = renderPage(pathname);
    if (page) return page;
    // Every MCP request needs a valid token, except a browser's CORS
    // preflight (OPTIONS), which can't carry one and runs no MCP method.
    if (pathname === "/mcp" && request.method !== "OPTIONS") {
      return getMcpGate()(request);
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;