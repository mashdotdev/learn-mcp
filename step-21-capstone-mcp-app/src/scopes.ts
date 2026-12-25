// OAuth scopes (step 18): what a connection, not a person, may do.
//
// Two separate checks guard every tool, and both must pass (book lesson 18.7):
//   1. The token's SCOPES: what the user allowed this app to do when they
//      connected it. Checked here, before any handler runs, from the verified
//      token alone. A missing scope is a 403 insufficient_scope with a
//      WWW-Authenticate challenge, which tells the client to ask the user for
//      more access (step-up) and try again.
//   2. The user's ROLE in the company: what the person may do. Checked by
//      the tool itself, from the membership row read on this request
//      (src/tenant.ts), so a demotion takes effect on the next call. A missing
//      role is a tool error, because asking for more scopes can't fix it.
// A scope never grants a role: a staff member's token with stockroom:admin
// still can't remove anyone. And a role never widens a token: a manager's
// read-only connection can't write.
//
// The three scopes are nested by what they risk, not by what they include:
//   stockroom:read   every read: stock, suppliers, purchase orders, members,
//                    settings, the plan
//   stockroom:write  changes any staff member may make (stock movements,
//                    purchase orders, deliveries)
//   stockroom:admin  the manager tools: approvals and cancellations, the
//                    catalog (products, suppliers, prices), CSV imports,
//                    members, settings, the playbook and the plan
// Every request needs stockroom:read (checked at the /mcp gate). A write or
// admin tool needs only its own scope on top, so the table below is the
// whole policy in one place.
import { type McpServer, requireScopes, type ScopeChallenge, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

export const SCOPE = {
  read: "stockroom:read",
  write: "stockroom:write",
  admin: "stockroom:admin",
} as const;
export type Scope = (typeof SCOPE)[keyof typeof SCOPE];

// Every scope the authorization server knows: Better Auth's OIDC ones (who
// you are, and offline_access for a refresh token) plus ours.
export const OAUTH_SCOPES = ["openid", "profile", "email", "offline_access", SCOPE.read, SCOPE.write, SCOPE.admin];

// What a client asks for when it first connects: the 401 challenge names
// these, and the discovery documents list them. Admin is included. It used
// to be left out (scope minimisation, with admin asked for by a step-up on
// the first manager tool), but the step 21 eval pass found that ChatGPT
// can't complete that step-up, so no manager could approve, cancel or
// change anything there. A scope never grants a role: a staff member's
// token with stockroom:admin is still refused by the role check in every
// manager tool, and the step-up path still works for a token without admin.
// offline_access keeps the connection alive past the one-hour access token.
export const CONNECT_SCOPES = ["offline_access", SCOPE.read, SCOPE.write, SCOPE.admin];

// The scope each tool needs. tools/call is refused before the handler runs
// if the token lacks it. A tool missing from this table can't be registered
// (scopeFor throws), and test/scopes.test.ts checks the table against
// tools/list, so a new tool can't ship without a scope.
export const TOOL_SCOPES: Readonly<Record<string, Scope>> = {
  // Reads, open to staff and managers (NOTES.md section 3).
  list_my_companies: SCOPE.read,
  list_company_members: SCOPE.read,
  get_company_settings: SCOPE.read,
  get_my_plan: SCOPE.read,
  list_stock: SCOPE.read,
  get_product: SCOPE.read,
  list_suppliers: SCOPE.read,
  list_purchase_orders: SCOPE.read,
  get_purchase_order: SCOPE.read,
  get_inventory_dashboard: SCOPE.read,
  open_reorder_form: SCOPE.read,
  get_reorder_review_guide: SCOPE.read,
  // The everyday writes anyone in the company may make.
  record_stock_movement: SCOPE.write,
  create_purchase_order: SCOPE.write,
  receive_delivery: SCOPE.write,
  // Manager tools. Each also checks the manager ROLE itself.
  update_company_settings: SCOPE.admin,
  invite_member: SCOPE.admin,
  remove_member: SCOPE.admin,
  approve_purchase_order: SCOPE.admin,
  cancel_purchase_order: SCOPE.admin,
  add_product: SCOPE.admin,
  update_product: SCOPE.admin,
  add_supplier: SCOPE.admin,
  update_supplier: SCOPE.admin,
  set_supplier_price: SCOPE.admin,
  import_csv: SCOPE.admin,
  update_company_playbook: SCOPE.admin,
  // Starts a payment for the whole company.
  upgrade_plan: SCOPE.admin,
};

// The extension methods that change something. The SDK's per-tool check
// covers tools/call, resources/read and prompts/get only, so these are
// checked at the /mcp gate (requiredScopeFor below). Every other method
// needs stockroom:read. None yet: Stockroom Inventory uses no Tasks or
// Events (NOTES.md section 7), so the table is empty until a method that
// changes something is added.
export const METHOD_SCOPES: Readonly<Record<string, Scope>> = {};

// The scopes a client should ask for next: everything the token already
// holds plus what is missing. The spec asks clients to add a challenge's
// scopes to the ones they have, but one that replaces them instead would
// lose stockroom:read and fail on the next call, so the challenge names the
// whole set itself.
export function scopesToRequest(held: readonly string[], missing: readonly string[]): [string, ...string[]] {
  const all = [...new Set([...held, ...missing])];
  return all as [string, ...string[]];
}

// The SDK's per-tool check for one scope. requireScopes(scope) answers
// "does the verified token's scope claim include this exact scope?" and, if
// not, returns a challenge naming it; the SDK then replies 403 with
// WWW-Authenticate: Bearer error="insufficient_scope", scope="...",
// resource_metadata="..." before the tool runs. We keep its check and widen
// only the scopes it asks for (see scopesToRequest).
function needs(scope: Scope): ScopeChallengeHandler {
  const check = requireScopes(scope);
  return async (context): Promise<ScopeChallenge | undefined> => {
    const challenge = await check(context);
    if (!challenge) return undefined;
    return {
      scopes: scopesToRequest(context.authInfo?.scopes ?? [], challenge.scopes),
      errorDescription: `This needs the ${scope} permission. Ask the user to approve it when the app asks, then try again.`,
    };
  };
}

// The scopeChallenge for a tool, from the table. Throws for a tool the table
// doesn't list, so forgetting one fails the first test run, not production.
export function scopeFor(tool: string): ScopeChallengeHandler {
  const scope = TOOL_SCOPES[tool];
  if (!scope) throw new Error(`No OAuth scope is set for tool ${tool}: add it to TOOL_SCOPES in src/scopes.ts.`);
  return needs(scope);
}

// Gives every tool registered on this server the scopeChallenge from
// TOOL_SCOPES, so the table is the only place a tool's scope is set. It wraps
// registerTool once, which also covers the widget tools: ext-apps'
// registerAppTool calls server.registerTool with the same config. Anything a
// tool's own config says about scopeChallenge is replaced by the table's.
export function withToolScopes<S extends Pick<McpServer, "registerTool">>(server: S): S {
  // The casts: registerTool has two overloads (a zod object or a raw shape)
  // that TypeScript can't forward through one wrapper. Every argument passes
  // through unchanged except scopeChallenge.
  const register = server.registerTool.bind(server) as (name: string, config: object, cb: unknown) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: object, cb: unknown) =>
    register(name, { ...config, scopeChallenge: scopeFor(name) }, cb);
  return server;
}

// The scope a JSON-RPC request needs at the /mcp gate: the method's own
// (METHOD_SCOPES) or stockroom:read. tools/call needs only stockroom:read
// here; the tool's own scope is checked by the SDK, from TOOL_SCOPES.
export function requiredScopeFor(method: unknown): Scope {
  return (typeof method === "string" && METHOD_SCOPES[method]) || SCOPE.read;
}

// Plain-English names for the consent page (src/pages.ts).
export const SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  openid: "Know who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected without signing in again",
  [SCOPE.read]: "Read your company's stock, suppliers and purchase orders",
  [SCOPE.write]: "Record stock movements, purchase orders and deliveries for you",
  [SCOPE.admin]: "Use manager tools (members, settings, plan, approvals, imports) if you are a company manager",
};
