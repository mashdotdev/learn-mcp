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
import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { z } from "zod";
import { type Auth, createAuth, MANAGER, ORG_CLAIM, ROLES, STAFF } from "./auth";
import { BillingNotConfigured, handleStripeWebhook, startCheckout } from "./billing";
import { inviteMember, listMyCompanies, removeMember } from "./company";
import { askToOpenLink, clientSupportsUrlElicitation, confirmationInput, confirmFirst, linkAnswer } from "./confirm";
import { companyUsage, METERS } from "./company-usage";
import { giveBack, PLAN_EXEMPT_TOOLS, planRefusal, plansPageUrl, refreshPlan, usePlan } from "./plan-check";
import { q as quoted, UNTRUSTED_FIELDS, UNTRUSTED_META_KEY, UNTRUSTED_NOTICE } from "./untrusted";
import { findCompanyMember, listCompanyMembers } from "./members";
import { renderPage } from "./pages";
import { formatPrice, METER_LABELS, PLAN_IDS, PLAN_USABLE_STATUSES, PLANS } from "./plans";
import { CONNECT_SCOPES, requiredScopeFor, SCOPE, scopesToRequest, withToolScopes } from "./scopes";
import { FIRST_SAVE_DEFAULTS, getSettings, type Settings, updateSettings } from "./settings";
import { resolveTenant, type TenantContext, tenantAuthExtra, tenantFrom } from "./tenant";
import { type AuditOutcome, recordToolCall } from "./audit";
import { PLAN_USAGE_URI, registerWidgets } from "./widgets";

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
  return async (...args) => {
    const started = Date.now();
    let counted: string | null = null;
    const finish = (outcome: AuditOutcome, extra: { error?: string; code?: string | null; constraint?: string | null } = {}) => {
      const durationMs = Date.now() - started;
      const line = JSON.stringify({ event: "tool_call", orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, tool, outcome, durationMs, ...extra });
      if (outcome === "failed") console.error(line);
      else console.log(line);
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
  };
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
        "Change the user's company's settings. Company managers only; staff get a permission error. Pass only the settings to change. The first time, currency is required; if not given, every purchase order needs approval (threshold 0) and the default lead time is 7 days. Say so when you confirm. The user confirms the change before it is saved: call it with the values they gave, and it asks them. The change applies to everyone in the company.",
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
      const confirmed = await confirmFirst(ctx, request, {
        tool: "update_company_settings",
        args,
        summary: `Change this company's settings, for everyone in it: ${changes.join("; ")}.`,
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
    // The sign-in, choose-company and consent pages, and (step 20) /plans
    // and /billing/done.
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