# Step 04 notes: OAuth with Better Auth and D1

**Live `/mcp` URL:** <https://learn-mcp-step-04.mashrtx7.workers.dev/mcp>

## How a client signs in

1. Claude or ChatGPT calls `/mcp` without a token and gets a 401 that points to `/.well-known/oauth-protected-resource` (protecting `/mcp` is the next prompt).
2. That document names the authorization server, `https://<host>/api/auth`. Its metadata is at `/.well-known/oauth-authorization-server/api/auth`, because RFC 8414 inserts the issuer's path after `.well-known/...`.
3. The client registers (CIMD or DCR, see below) and sends the user to `/api/auth/oauth2/authorize` with PKCE and `resource=https://<host>/mcp`.
4. Better Auth redirects to our pages:
   - `/sign-in` to sign in or create an account. Sign-up also creates a personal company with the new user as its admin.
   - `/choose-company`, only for users in more than one company.
   - `/consent`, where the user allows or denies the app.
5. The client exchanges the code for an access token. The token is a JWT whose `aud` is `/mcp` and whose `org_id` claim is the company chosen in step 4.

## How `/mcp` checks every request

The gate is in `src/index.ts`:
1. `requireMcpAuth` verifies the bearer token: its signature against our JWKS, checked in-process with no HTTP call, then its issuer, its audience (which must be `<host>/mcp`) and its expiry. With no token or a bad one, it answers 401 with `WWW-Authenticate: Bearer resource_metadata="<host>/.well-known/oauth-protected-resource/mcp"`, and that header is how clients find where to sign in.
2. The user ID comes from the token's `sub`, and the company from its `org_id` claim. Both are verified, and neither ever comes from a tool argument.
3. The role is looked up in D1's `member` table **on every request**. If the user is no longer a member of that company, the answer is 403 with a message saying to reconnect. Removal therefore takes effect on the next call, not when the token expires.
4. The identity `{ userId, orgId, role }` is passed to the MCP handler as `authInfo.extra.caller`. It reaches `createServer(ctx)` as `ctx.authInfo`, and the tools use it from there. Nothing in a request body can set it.

A browser's CORS preflight (`OPTIONS /mcp`) skips the gate, because it can't carry a token and runs no MCP method.

## Per-user notes and the admin tool

- Every Workers KV key starts with the verified company and user: `org:<orgId>:user:<userId>:note:<noteId>`, built only by `prefixFor` in `src/notes.ts`. Lists read only that prefix, and gets and deletes build the key from it. A note ID that belongs to someone else therefore reads as "not found", and nothing is said about whether it exists.
- `list_company_members` is read-only and admin-only. The role is the one read from D1 on this request, so a demoted admin gets `Forbidden (403)` on their very next call. A member gets a recoverable tool error that tells the model to send the user to an admin.
- Step 3's notes, stored under the old `note:<id>` keys, are not visible in step 4. Step 4 should use its own KV namespace anyway.

## Config options in `src/auth.ts`

| Option | Why |
| --- | --- |
| `database: env.AUTH_DB` | Better Auth detects the D1 binding and uses its built-in Kysely adapter. D1 holds auth data only. |
| `baseURL` + `basePath: "/api/auth"` | Together they form the OAuth issuer, `https://<host>/api/auth`. Every token's `iss` must match it. |
| `secret` | Signs session cookies and the signed OAuth query passed between our pages. A Wrangler secret in production, `.dev.vars` locally. |
| `emailAndPassword` | The sign-in method for this step. No outside identity provider is needed. |
| `disabledPaths: ["/token"]` | The JWT plugin's own `/token` gives a signed-in browser a JWT of its session. Access tokens must come only from `/oauth2/token`. |
| `databaseHooks.user.create.after` | Creates "Name's company" on sign-up, so every user belongs to a company. |
| `jwt({ disableSettingJwtHeader: true })` | Access tokens are JWTs, so `/mcp` can verify them with the public keys (`/api/auth/jwks`) without a database lookup. |
| `organization({ creatorRole: "admin" })` | Companies, members and roles. A creator is `admin` instead of the default `owner`, so the roles are just admin and member. |
| `mcp({ resource })` | Binds every token to `https://<host>/mcp` (the `aud` claim) and serves the protected-resource metadata. |
| `loginPage`, `consentPage` | Our pages in `src/pages.ts`. |
| `allowDynamicClientRegistration`, `allowUnauthenticatedClientRegistration` | Turn on open DCR, the fallback. It has to be open, because an app registers before anyone signs in. |
| `postLogin` | After sign-in and before consent, picks the company for this connection. Users with one company skip the page. The choice becomes the consent's `referenceId`. A user who skips the picker without choosing is sent back to it. |
| `customAccessTokenClaims` | Adds `org_id` (the `referenceId`) to the token. It refuses to issue or refresh a token if the user is no longer a member. |
| `cimd({ ... })` | Client ID Metadata Documents, limited to trusted hosts (next section). |

## Client registration: CIMD first, DCR as the fallback

The 2026-07-28 spec prefers **Client ID Metadata Documents (CIMD)**. The app's `client_id` is an HTTPS URL to a JSON file on its own domain, so there is nothing to register or store, and the identity is tied to that domain. **Dynamic Client Registration (DCR)** is deprecated but still allowed, and we keep it as the fallback. Our metadata advertises both: `client_id_metadata_document_supported: true` and a `registration_endpoint`.

Which one each client uses:

- **Claude (claude.ai and Claude Desktop): CIMD.** Claude uses CIMD when the metadata has `client_id_metadata_document_supported: true` and lists `none` in `token_endpoint_auth_methods_supported`, and ours does. Its document is on `claude.ai`. Locally, Claude Code's document (`https://claude.ai/oauth/claude-code-client-metadata`) was fetched and accepted.
- **ChatGPT: CIMD when the fetch works.** ChatGPT prefers CIMD. Because we advertise `authorization_response_iss_parameter_supported: true`, it uses its stable client ID, `https://chatgpt.com/oauth/client.json`. Locally, chatgpt.com's bot protection answered `wrangler dev` with a 403 challenge page. The **deployed** Worker fetches the document fine (checked on 2026-11-30). If it ever fails, choose DCR when adding the connector in ChatGPT; OpenAI's docs say the builder can choose when both are offered.
- **MCP Inspector and other clients: DCR.** Their client IDs aren't on our allowlist, or they don't use CIMD at all.

### Why our CIMD transport doesn't pin IP addresses

Fetching a URL that a caller chooses is a server-side request forgery (SSRF) risk. So Better Auth asks for a transport that resolves DNS once, rejects private addresses and pins the connection to the checked IP. Workers' `fetch` can't pin an IP.

Our deviation is that we only fetch from an exact-hostname allowlist (`chatgpt.com`, `claude.ai`; see `src/cimd-transport.ts`). Pinning defends against an attacker who controls a hostname's DNS and points it at a private address between the check and the fetch (DNS rebinding). With the allowlist the attacker can't choose the hostname, and they don't control those domains' DNS.

The transport still enforces the rest of the contract:
- HTTPS only, with no port or credentials in the URL.
- The host is re-checked inside the transport.
- GET and HEAD only.
- Redirects are never followed.

The plugin also limits each client's `jwks_uri` to the document's own origin. Every other `client_id` URL is refused ("not permitted by the server's fetch policy") and that client uses DCR. The step 8 security review checks this again.

## Bundling note

Better Auth loads some code with a dynamic `import()`, so esbuild initialises Zod lazily. The MCP SDK imports `zod/v4`, and esbuild flattens that re-export file and loses the call that initialises Zod first. The Worker then crashed at startup with "ZodLazy is not a constructor". The `alias` in `wrangler.jsonc` points `zod/v4` at Zod's ESM entry, which has the same API and is initialised correctly.

## Local testing done

I ran the full flow against `wrangler dev`:
1. DCR registration.
2. Authorize with PKCE.
3. Sign-up, which creates the personal company.
4. Consent.
5. A token with `aud=/mcp`, `org_id` set to the personal company, and a refresh token.

A user in two companies got the picker. Skipping it sent them back to it, and the company they chose ended up in the token. CIMD accepted claude.ai's document and refused a non-allowlisted host.

## Security review (2026-12-01)

Each area was checked by probing the local and live servers, not only by reading code.

**Already sound:**

- **Tokens:** the signature (JWKS), issuer, audience (`/mcp`) and expiry are all checked. Fake and tampered tokens get 401. Membership and role are re-checked in D1 on every call.
- **Session JWTs:** the JWT plugin's session-token endpoint is off.
- **Redirect URIs:** they must match exactly. An unregistered or extended URI is refused, and loopback `http` is allowed only for native clients.
- **PKCE:** it is required, and a request without it is sent back with `pkce is required for public clients`.
- **CSRF:** a cross-site sign-up gets 403 `INVALID_ORIGIN`.
- **CORS:** `/mcp` uses bearer tokens, not cookies. It sends `Access-Control-Allow-Origin: *` but refuses browser requests whose `Origin` isn't this host. The token endpoint sends no CORS headers, which is fine because Claude and ChatGPT call it server-side.
- **Secrets:** `BETTER_AUTH_SECRET` is a Wrangler secret, and `.dev.vars` is gitignored. Committed files hold only placeholders and a test-only value. Cookies are `__Secure-` on HTTPS.
- **CIMD:** only exact allowlisted hosts are fetched, and the transport re-checks the host, refuses redirects and allows only GET and HEAD.

**Fixed:**

1. **No rate limiting in production.** Better Auth enables it only when `NODE_ENV=production`, which Workers don't set, and it stores counts in per-isolate memory by default. It is now enabled and stored in D1 (migration `0002`), with registration capped at 10 per minute per IP. The client IP is read from `cf-connecting-ip`, because the default `x-forwarded-for` can be spoofed. Checked live: the 6th bad sign-in gets 429, and a spoofed `x-forwarded-for` doesn't reset the count.
2. **Consent phishing through open DCR.** Anyone can register an app called "Claude". The consent page now says whether the app's identity was checked (CIMD domain) or is unverified (self-registered), and shows the site the user will be sent back to.
3. **Invitation hijacking.** Emails aren't verified at sign-up, so `requireEmailVerificationOnInvitation` is now on. Invitations can't be accepted until email verification is added.
4. **Unused grant type.** `grantTypes` is limited to `authorization_code` and `refresh_token`. Open registration already refused `client_credentials`, and this removes it from the token endpoint.

**Open (accepted for this step):**

- A JWT access token stays valid until it expires (1 hour), but the per-request membership check limits what a removed user can do.
- Sign-up is open to anyone, which is a product decision.
- DCR stays open, because the spec requires registration before sign-in. It is now rate-limited and flagged on the consent page.

## Project defence

- Video: _(link)_

## Reflection

**What I learned:** I learned how OAuth authentication works in MCP, from the initial 401 response and metadata discovery to client registration, PKCE and JWT issuance. I also learned the difference between authentication and authorization, why roles should be verified against D1 on every request, and how to implement organization-based data isolation and admin-only tools.

**What was hard, and how I got past it:**

- **ZodLazy error:** fixed the startup crash using a `zod/v4` alias in `wrangler.jsonc`.
- **CIMD bot protection:** my local server couldn't fetch ChatGPT's client metadata document, because chatgpt.com's bot protection blocked it, which made local OAuth testing difficult. The deployed Worker fetched it fine.
- **Security fixes:** implemented D1-based rate limiting, unverified-app warnings and email verification requirements for invitations.

These challenges taught me to look beyond functionality and consider real-world security.

**What I will learn next on my own:** I want to explore Single Sign-On (SSO) as a capstone extra. I'll focus on SAML, OpenID Connect and integrating enterprise identity providers like Microsoft Entra ID and Okta. My goal is to understand how enterprise applications manage authentication across multiple organizations securely.
