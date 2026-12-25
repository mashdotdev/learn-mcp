// Test helper: gets a real access token the way Claude or ChatGPT does,
// through the Worker's own OAuth endpoints. It registers a client (DCR), signs
// a new user up, consents, and exchanges the code (with PKCE) for a token. No
// shortcuts, so the tests exercise the same path as a real connection.
import { env, exports } from "cloudflare:workers";
import { createAuth, ORG_CLAIM } from "../src/auth";
import { companyUsage } from "../src/company-usage";
import type { PlanId } from "../src/plans";
import { callTool, type ToolReply } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Matches BETTER_AUTH_URL in vitest.config.ts. Requests must come from this
// origin, because Better Auth rejects cross-site POSTs.
export const BASE = "http://localhost:8787";
const REDIRECT_URI = "http://127.0.0.1:9999/callback";

export interface Connection {
  token: string;
  userId: string;
  orgId: string;
  dbBinding: string;
  email: string;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

let ipCounter = 0;

// A tiny browser: keeps cookies between requests and reads JSON replies. Each
// browser gets its own client IP (the header Cloudflare sets in production),
// because the auth endpoints are rate-limited per IP and the tests sign up
// many users in a few seconds.
export function browser(ip = `198.51.100.${++ipCounter % 250}`) {
  const cookies = new Map<string, string>();
  return async function call(
    path: string,
    init: {
      method?: string;
      json?: unknown;
      form?: Record<string, string>;
      // Return error replies instead of throwing, for tests that expect one.
      allowError?: boolean;
      // The site the request comes from, for tests that play another one.
      origin?: string;
    } = {},
  ) {
    const headers: Record<string, string> = {
      origin: init.origin ?? BASE,
      "cf-connecting-ip": ip,
      cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    const res = await exports.default.fetch(BASE + path, {
      method: init.method ?? (body ? "POST" : "GET"),
      headers,
      body,
      redirect: "manual",
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    // any: replies from different endpoints have different shapes, and this
    // test helper reads just the field it needs from each.
    let data: any = undefined;
    try {
      data = JSON.parse(text);
    } catch {}
    if (!res.ok && res.status !== 302 && !init.allowError) {
      throw new Error(`${path} -> ${res.status}: ${text.slice(0, 300)}`);
    }
    return { status: res.status, data, location: res.headers.get("location") };
  };
}

const queryOf = (url: string) => new URL(url, BASE).search.slice(1);

let userCount = 0;

// Every scope a client can hold (src/scopes.ts), as a client that has stepped
// up to the manager tools holds them. Most tests connect this way, so they test the tools
// rather than the scope checks; test/scopes.test.ts passes fewer.
export const ALL_SCOPES = "openid offline_access stockroom:read stockroom:write stockroom:admin";

// Signs up a brand-new user (which also creates their company, with them as
// its manager) and connects a client, returning the access token and who it
// is for.
//
// Every tool call checks the company's plan, so the new company is given
// one, as if Stripe's webhook had recorded it: Business, whose limits no
// test reaches by accident. Pass { plan: null } for a company with no plan,
// or another plan to test its limits.
export async function connectNewUser(
  name = "Test User",
  scope = ALL_SCOPES,
  { plan = "business", status = "active" }: { plan?: PlanId | null; status?: string } = {},
): Promise<Connection> {
  const call = browser();
  const reg = await call("/api/auth/oauth2/register", {
    json: {
      application_type: "native",
      client_name: "Test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  });
  const clientId: string = reg.data.client_id;

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const authorize = await call(
    "/api/auth/oauth2/authorize?" +
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        scope,
        state: "test",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${BASE}/mcp`,
      }),
  );
  const signInUrl: string = authorize.location ?? authorize.data.url;

  const email = `user${++userCount}-${crypto.randomUUID()}@example.com`;
  const signUp = await call("/api/auth/sign-up/email", {
    json: { name, email, password: "correct-horse-battery", oauth_query: queryOf(signInUrl) },
  });
  const consent = await call("/api/auth/oauth2/consent", {
    json: { accept: true, oauth_query: queryOf(signUp.data.url) },
  });
  const code = new URL(consent.data.url).searchParams.get("code");
  if (!code) throw new Error(`No code in ${consent.data.url}`);

  const token = await call("/api/auth/oauth2/token", {
    form: {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    },
  });
  const claims = JSON.parse(atob(token.data.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  if (plan) await givePlan(claims.org_id, plan, status);
  // Every new company starts on the shared tier (its D1 tenants row).
  return { token: token.data.access_token, userId: claims.sub, orgId: claims.org_id, email, dbBinding: "HYPERDRIVE" };
}

// Records a plan for a company in Neon, as the Stripe webhook would, and
// gives the company's usage object the same copy, so its first call doesn't
// spend a Neon round trip reading it back.
//
// Without DATABASE_URL (CI, a fresh clone) only the usage object gets the plan:
// the check reads it first, so tests that need no other business data still run.
export async function givePlan(orgId: string, plan: PlanId, status = "active") {
  if (env.DATABASE_URL) {
    await withOwnerDb((db) =>
      db.query(
        `INSERT INTO company_plans (org_id, plan_id, status) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = EXCLUDED.status, updated_at = now()`,
        [orgId, plan, status],
      ),
    );
  }
  await companyUsage({ orgId }).setPlan(plan, status);
}

// Changes a member's role (manager or staff) directly in D1, as a manager
// screen would.
export async function setRole(c: Connection, role: string) {
  await env.AUTH_DB.prepare(
    `update "member" set "role" = ? where "userId" = ? and "organizationId" = ?`,
  )
    .bind(role, c.userId, c.orgId)
    .run();
}

// Adds `who` to `company` in D1, as accepting an invitation would, and
// returns a connection for them in that company: the token they would get by
// connecting and choosing it, signed with the server's own key. This is how a
// test gets a manager and a staff member in ONE company.
export async function joinCompany(who: Connection, company: Connection, role: "manager" | "staff" = "staff"): Promise<Connection> {
  await env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), company.orgId, who.userId, role, new Date().toISOString())
    .run();
  const claims = JSON.parse(atob(who.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  const { token } = await createAuth(env).api.signJWT({ body: { payload: { ...claims, [ORG_CLAIM]: company.orgId } } });
  return { ...who, token, orgId: company.orgId, dbBinding: company.dbBinding };
}

// Removes a member from their company directly in D1.
export async function removeMember(c: Connection) {
  await env.AUTH_DB.prepare(
    `delete from "member" where "userId" = ? and "organizationId" = ?`,
  )
    .bind(c.userId, c.orgId)
    .run();
}

// A browser signed in as this user, as a manager's own browser is when they
// open an approval link.
export async function signedInBrowser(c: Pick<Connection, "email">) {
  const call = browser();
  await call("/api/auth/sign-in/email", { json: { email: c.email, password: "correct-horse-battery" } });
  return call;
}

// The sealed request inside the approval link a tool returned.
export function approvalLinkIn(reply: ToolReply): string {
  const url = reply.result?.structuredContent?.approve_url;
  if (typeof url !== "string") throw new Error(`No approval link in ${JSON.stringify(reply)}`);
  return new URL(url).searchParams.get("request")!;
}

// Calls a tool whose decision belongs on the approval page, then plays the
// manager who opens its link, signs in and presses the button. Returns the
// page's reply; read the result with the get_ tool, as the chat would.
export async function decideOnPage(
  c: Connection,
  tool: "approve_purchase_order" | "update_company_settings",
  args: Record<string, unknown>,
  decision: "approve" | "reject" = args.decision === "reject" ? "reject" : "approve",
) {
  const link = approvalLinkIn(await callTool(c.token, tool, args));
  const call = await signedInBrowser(c);
  return call("/approve/decide", { json: { link, decision, note: args.note } });
}
