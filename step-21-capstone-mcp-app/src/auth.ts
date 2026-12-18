// Better Auth: the OAuth authorization server that Claude and ChatGPT sign in
// through, running inside this Worker with its data in D1.
//
// This file exports a factory instead of an instance, and doesn't import
// cloudflare:workers, so the Better Auth CLI can load it in Node to generate
// the D1 schema (see auth.schema.ts). src/index.ts creates the instance once.
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, defaultStatements, memberAc } from "better-auth/plugins/organization/access";
import { createAccessControl } from "better-auth/plugins/access";
import { isTrustedClientUrl, workersCimdTransport } from "./cimd-transport";
import { createTenantRow, getMembership, listMemberships } from "./members";
import { CONNECT_SCOPES, OAUTH_SCOPES } from "./scopes";

export interface AuthEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  // Step 18, only while rotating (SECURITY.md "Secrets and how to rotate
  // them"): "2:<newest>,1:<older>". Optional, so it isn't in the generated Env.
  BETTER_AUTH_SECRETS?: string;
}

// "2:abc,1:def" -> [{ version: 2, value: "abc" }, ...], newest first, the
// format Better Auth's own BETTER_AUTH_SECRETS uses. A malformed entry throws
// at startup rather than run with the wrong keys.
export function parseSecrets(list: string): { version: number; value: string }[] {
  return list.split(",").map((entry) => {
    const at = entry.indexOf(":");
    const version = Number(entry.slice(0, at));
    const value = entry.slice(at + 1).trim();
    if (at < 1 || !Number.isInteger(version) || version < 0 || value.length < 32) {
      throw new Error("BETTER_AUTH_SECRETS must be '<version>:<secret of 32+ characters>', comma-separated, newest first.");
    }
    return { version, value };
  });
}

// The access-token claim that carries the company the user chose when they
// connected. /mcp reads it, and never takes a company from tool input.
export const ORG_CLAIM = "org_id";

// Stockroom Inventory's two roles (NOTES.md section 1). A company's creator is
// its manager. Managers approve purchase orders and manage products,
// suppliers, people, settings and the plan; staff see stock, record movements,
// create purchase orders and receive deliveries. The tools check ctx.role
// against these names; the table of who may do what is in NOTES.md.
export const MANAGER = "manager";
export const STAFF = "staff";
export const ROLES = [STAFF, MANAGER] as const;
export type Role = (typeof ROLES)[number];

// Better Auth's own permissions for the two roles, for its organization
// endpoints (invitations and the like). Custom role names need an access
// controller: a manager gets what Better Auth's built-in admin role gets,
// staff what its member role gets. Our tools don't rely on these: they check
// the role themselves.
const ac = createAccessControl(defaultStatements);
const roles = {
  [MANAGER]: ac.newRole(adminAc.statements),
  [STAFF]: ac.newRole(memberAc.statements),
};

export function createAuth(env: AuthEnv) {
  const auth = betterAuth({
    // D1 is detected from the binding and used through Better Auth's built-in
    // Kysely adapter. Auth data only: business data never goes here.
    database: env.AUTH_DB,
    // The Worker's public URL. With basePath it forms the OAuth issuer,
    // http(s)://<host>/api/auth, which every token's iss claim must match.
    baseURL: env.BETTER_AUTH_URL,
    // Signs session cookies and the signed OAuth query passed between pages,
    // and encrypts the JWT signing keys stored in D1.
    secret: env.BETTER_AUTH_SECRET,
    // Step 18, rotation: with BETTER_AUTH_SECRETS set, its first key signs
    // and encrypts from now on, every listed key still decrypts, and
    // BETTER_AUTH_SECRET is kept only to read what was encrypted before
    // versioning (the signing keys in D1). Nobody is signed out.
    ...(env.BETTER_AUTH_SECRETS ? { secrets: parseSecrets(env.BETTER_AUTH_SECRETS) } : {}),
    // Better Auth's own endpoints (sign-in, /oauth2/authorize, /oauth2/token,
    // /oauth2/register, /jwks ...) all live under /api/auth.
    basePath: "/api/auth",
    // Users sign up and sign in with an email and password on our /sign-in
    // page. No outside identity provider is needed for this step.
    emailAndPassword: { enabled: true },
    // The JWT plugin's own /token endpoint hands a signed-in browser a JWT of
    // its session. Access tokens for /mcp come only from /oauth2/token, so we
    // switch it off, as Better Auth's OAuth provider guide does.
    disabledPaths: ["/token"],
    // Limits how fast one IP address can call the auth endpoints, which slows
    // password guessing and floods of client registrations. Better Auth turns
    // this on only when NODE_ENV is "production", which Workers don't set, so
    // we enable it ourselves. The counters live in D1: in memory, each Worker
    // isolate would keep its own count and an attacker could spread out.
    // Better Auth's defaults apply on top, e.g. 3 sign-in attempts per 10 s.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        // Registration is open to anyone, so cap it per IP.
        "/oauth2/register": { window: 60, max: 10 },
      },
    },
    advanced: {
      ipAddress: {
        // Cloudflare sets cf-connecting-ip to the real client address and
        // overwrites any value a client sends. The default, x-forwarded-for,
        // can be set by the caller, so it would let them dodge the limits.
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On sign-up, create a personal
          // company with the new user as its manager. It runs as a system
          // action (userId, no session), because nobody is signed in yet.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
    },
    plugins: [
      // Signs access tokens as JWTs, so /mcp can check them against the public
      // keys without a database lookup. disableSettingJwtHeader stops it
      // adding a session JWT to every get-session response, which we don't use.
      jwt({ disableSettingJwtHeader: true }),
      // Companies (tenants), their members and roles. A company's creator is
      // its manager rather than Better Auth's default "owner", so the only
      // roles are manager and staff.
      // requireEmailVerificationOnInvitation: sign-up doesn't verify email
      // addresses yet, so without it anyone could sign up with someone
      // else's address and accept the invitation meant for them.
      organization({
        ac,
        roles,
        creatorRole: MANAGER,
        requireEmailVerificationOnInvitation: true,
        organizationHooks: {
          // Every new company starts on the shared tier (TENANCY.md). Its
          // tenants row is what the /mcp gate routes by; a company without
          // one is refused rather than sent anywhere by default. Moving a
          // company to its own database is a deliberate operator step.
          afterCreateOrganization: async ({ organization: org }) => {
            await createTenantRow(env.AUTH_DB, org.id);
          },
        },
      }),
      // Better Auth's OAuth 2.1 provider, configured for MCP. It also serves
      // the protected-resource metadata clients read after a 401.
      mcp({
        // The protected resource. Tokens are bound to it (their aud claim),
        // so a token issued for another server is rejected here.
        resource: `${env.BETTER_AUTH_URL}/mcp`,
        // Step 18: the scopes a token can carry (src/scopes.ts). Without our
        // own, every token had only the OIDC defaults and /mcp couldn't tell
        // a read-only connection from a full one.
        scopes: OAUTH_SCOPES,
        // Better Auth stores a self-registered client's scopes as the most it
        // may ever ask for, so a client registered with fewer could never
        // step up to stockroom:admin later. They are all allowed here; what
        // a token actually gets is what the client asks for and the user
        // approves on the consent page.
        clientRegistrationDefaultScopes: OAUTH_SCOPES,
        // What the discovery documents list: read and write, not admin.
        // Clients ask for admin only when an admin tool challenges for it
        // (MCP's scope-minimisation guidance: don't advertise everything).
        advertisedMetadata: { scopes_supported: ["openid", ...CONNECT_SCOPES] },
        // Our pages (src/pages.ts). Better Auth redirects to them with a
        // signed copy of the authorization request in the query string.
        loginPage: "/sign-in",
        consentPage: "/consent",
        // Only a person signing in through an AI app gets tokens: no
        // client_credentials grant, which would issue a token with no user
        // (open registration already refuses it; this removes it entirely).
        grantTypes: ["authorization_code", "refresh_token"],
        // Dynamic Client Registration, the fallback for clients that don't
        // use a metadata document (the MCP Inspector, Claude Code, others).
        // It must be open, because an AI app registers before anyone signs in.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // After sign-in and before consent: choose which company this
        // connection acts for. Users with one company skip the page.
        postLogin: {
          page: "/choose-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await listMemberships(env.AUTH_DB, user.id);
            if (memberships.length <= 1) return false;
            // Coming back from the page: continue only if the company they
            // picked (set as the session's active company) is really theirs.
            // The page can be skipped by hand, so this check is what counts.
            const picked = session.activeOrganizationId as string | undefined;
            return !(
              isContinuation &&
              memberships.some((m) => m.organizationId === picked)
            );
          },
          // Consent is stored per company, and this value becomes the
          // token's referenceId, which customAccessTokenClaims reads below.
          consentReferenceId: async ({ user, session }) => {
            const memberships = await listMemberships(env.AUTH_DB, user.id);
            if (memberships.length === 1) return memberships[0].organizationId;
            const picked = session.activeOrganizationId as string | undefined;
            if (memberships.some((m) => m.organizationId === picked)) {
              return picked;
            }
            throw new APIError("FORBIDDEN", {
              message: "Choose a company you belong to before connecting.",
            });
          },
        },
        // Put the chosen company in the access token. Runs when a token is
        // issued or refreshed, so a user who has left the company gets no
        // new token. /mcp still re-checks membership on every request.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (
            !user ||
            !referenceId ||
            !(await getMembership(env.AUTH_DB, user.id, referenceId))
          ) {
            throw new APIError("FORBIDDEN", {
              message: "You are not a member of the company for this connection.",
            });
          }
          return { [ORG_CLAIM]: referenceId };
        },
      }),
      // Client ID Metadata Documents, the spec's preferred registration,
      // limited to trusted hosts (see cimd-transport.ts). The MCP profile
      // requires client_name and redirect_uris in each document.
      cimd({
        fetchClientMetadataResource: workersCimdTransport,
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: (clientIdUrl) =>
          isTrustedClientUrl(clientIdUrl),
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
