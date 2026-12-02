import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { type AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { type Auth, createAuth, ORG_CLAIM } from "./auth";
import { getMembership, listCompanyMembers } from "./members";
import { renderPage } from "./pages";

// A recoverable error: isError tells the client the call failed, and the text
// tells the model what went wrong and what to try next.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Wraps a tool handler so an unexpected failure (a database that can't be
// reached, a query that breaks) becomes a safe, recoverable error instead of a thrown one. The
// SDK would otherwise send the raw exception message to the model, which it
// can't act on and which may expose internal details. The real error goes to
// the Worker's logs, named by tool, so you can still debug it.
function safely<Args extends unknown[], Result>(
  tool: string,
  handler: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | ReturnType<typeof toolError>> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (err) {
      console.error(`${tool} failed`, err);
      return toolError(
        `${tool} failed because of a temporary server problem, not a problem with your input. Try once more, and if it fails again, tell the user the Stockroom data service is unavailable.`,
      );
    }
  };
}

// Who is making this request, as checked by the /mcp gate at the bottom of
// this file: the user and company come from the verified access token, and
// the role from the membership table, looked up on this very request. Tools
// read it from here, never from their arguments.
export interface Caller {
  userId: string;
  orgId: string;
  role: string;
}

// Reads the caller the /mcp gate attached to this request. Every request to
// /mcp passes the gate, so a missing caller is a bug: fail closed.
function callerFrom(authInfo: AuthInfo | undefined): Caller {
  const caller = authInfo?.extra?.caller as Caller | undefined;
  if (!caller) throw new Error("No verified caller on this request.");
  return caller;
}

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so nothing about one caller is kept for the next.
function createServer({ authInfo }: { authInfo?: AuthInfo }): McpServer {
  // The signed-in user, their chosen company and current role. Tool handlers
  // below close over it.
  const caller = callerFrom(authInfo);
  const server = new McpServer({ name: "learn-mcp-step-05", version: "0.5.0" });

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company with their name, email, role (admin or member) and when they joined. Only company admins may use it; for anyone else it returns a permission error. Use when an admin asks who is in their company or who has which role.",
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    safely("list_company_members", async () => {
      // The role was read from the membership table on this request, so a
      // demoted admin loses this tool on their very next call.
      if (caller.role !== "admin") {
        return toolError(
          `Forbidden (403): only company admins can list members, and your role is '${caller.role}'. Tell the user to ask an admin of their company.`,
        );
      }
      const members = await listCompanyMembers(env.AUTH_DB, caller.orgId);
      const lines = members.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
      return {
        content: [
          {
            type: "text",
            text: `${members.length} member(s):\n${lines.join("\n")}`,
          },
        ],
        structuredContent: { members },
      };
    }),
  );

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

// The /mcp gate. requireMcpAuth checks the bearer token's signature (against
// our JWKS, in-process), issuer, audience (it must be MCP_RESOURCE) and
// expiry. With no token, or a bad one, it answers 401 with
// WWW-Authenticate: Bearer resource_metadata="<host>/.well-known/oauth-protected-resource",
// which is how Claude and ChatGPT find out where to sign in.
// Created on first use, for the same reason as getAuth.
let mcpGate: ((request: Request) => Promise<Response>) | undefined;
const getMcpGate = () =>
  (mcpGate ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      const userId = claims.sub;
      const orgId = claims[ORG_CLAIM];
      if (typeof userId !== "string" || typeof orgId !== "string") {
        return forbidden(
          "This connection has no company. Disconnect the Stockroom connector and connect again.",
        );
      }
      // Re-check membership and read the role on every request, so removing
      // or demoting someone takes effect on their next call, not when their
      // token expires.
      const membership = await getMembership(env.AUTH_DB, userId, orgId);
      if (!membership) {
        return forbidden(
          "You are no longer a member of the company this connection was made for. Disconnect the Stockroom connector and connect again with a company you belong to.",
        );
      }
      const caller: Caller = { userId, orgId, role: membership.role };
      // Hand the verified identity to the MCP server. It reaches
      // createServer as ctx.authInfo; nothing from the request body can set it.
      return handler.fetch(request, {
        authInfo: {
          token: request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "",
          clientId: typeof claims.azp === "string" ? claims.azp : "",
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(MCP_RESOURCE),
          extra: { caller },
        },
      });
    },
    { resource: MCP_RESOURCE },
  ));

// Wrapped in an object with fetch(): exporting the handler directly would make
// Wrangler treat it as a WorkerEntrypoint class.
export default {
  fetch: (request, env, ctx) => {
    const { pathname } = new URL(request.url);
    // Better Auth's endpoints, plus the discovery documents MCP clients read:
    // /.well-known/oauth-protected-resource (served by the mcp() plugin) and
    // /.well-known/oauth-authorization-server/api/auth (the issuer's metadata).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }
    // The sign-in, choose-company and consent pages.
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
