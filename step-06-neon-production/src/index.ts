import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { type AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { type Auth, createAuth, ORG_CLAIM } from "./auth";
import { COMPARISONS, compareDesigns, comparisonHelp } from "./compare";
import { withDb } from "./db";
import { getMembership, listCompanyMembers } from "./members";
import { renderPage } from "./pages";
import {
  answerQuestion,
  companyHasOrders,
  QUESTIONS,
  questionHelp,
  questionTitle,
} from "./questions";
import { describeSchema, TABLES } from "./schema-info";

// Read-only tools only read, and only from the caller's own company.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

// Said whenever a company has no sales rows, so the model explains why instead
// of reporting zero sales as if they were real.
const NO_SALES_DATA =
  "This company has no sales data yet. Tell the user that whoever runs this Stockroom server can load the demo sales data into their company with `npm run db:seed`.";

// A cell in a result row: what the queries return, made JSON-safe.
const cell = z.union([z.string(), z.number(), z.null(), z.array(z.string())]);
const resultRow = z.record(z.string(), cell);

// "- key: value, key: value" lines: the short text summary next to the
// structured rows.
function formatRows(rows: Record<string, unknown>[]): string {
  return rows
    .map(
      (row) =>
        "- " +
        Object.entries(row)
          .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(" | ") : String(value)}`)
          .join(", "),
    )
    .join("\n");
}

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
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.6.0" });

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

  // --- Sales data on Neon: three read-only tools ----------------------------
  // None of them accepts SQL. The model chooses from fixed options (a table, a
  // named question, a named comparison) and may pass dates and a limit, which
  // reach the database only as query parameters. The company is always
  // caller.orgId from the verified token.

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the company's sales data is organized: the tables (categories, customers, products, orders, order_items), what each one holds, their columns and types, primary keys, foreign keys, unique rules and checks, and how many rows the user's company has in each. Use when the user asks what data exists, how the tables relate, what a key or constraint means, or to explain the database design. Pass table to describe just one. To get actual sales figures, use answer_business_question instead.",
      inputSchema: z.object({
        table: z
          .enum(TABLES, {
            error: `table must be one of: ${TABLES.join(", ")}. Omit it to describe all tables.`,
          })
          .optional()
          .describe("Describe only this table. Omit to describe all five."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            purpose: z.string(),
            rowsInYourCompany: z.number(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(
              z.object({
                columns: z.array(z.string()),
                references: z.string(),
                referencedColumns: z.array(z.string()),
              }),
            ),
            unique: z.array(z.array(z.string())),
            checks: z.array(z.string()),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    safely("describe_schema", async ({ table }) => {
      const tables = await withDb((db) => describeSchema(db, caller.orgId, table));
      const text = tables
        .map((t) => {
          const fks = t.foreignKeys
            .map((f) => `(${f.columns.join(", ")}) -> ${f.references}(${f.referencedColumns.join(", ")})`)
            .join("; ");
          return [
            `${t.table}: ${t.purpose} Your company has ${t.rowsInYourCompany} row(s).`,
            `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}`,
            `  primary key: (${t.primaryKey.join(", ")})`,
            fks ? `  foreign keys: ${fks}` : "  foreign keys: none",
          ].join("\n");
        })
        .join("\n");
      const empty = tables.every((t) => t.rowsInYourCompany === 0) ? `\n\n${NO_SALES_DATA}` : "";
      return {
        content: [
          {
            type: "text",
            text: `${text}\n\nEvery key starts with org_id, the company, so rows can only reference rows of the same company.${empty}`,
          },
        ],
        structuredContent: { tables },
      };
    }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description: `Answer one of ten fixed business questions about the user's company's sales, from its normalized sales tables. Use whenever the user asks about revenue, best or worst sellers, customers, categories, cities, order sizes, price changes, lapsed customers or busy weekdays. Pick the closest question; it can't run anything else, so if none fits, say which questions are available. Optionally limit to a date range (from/to, inclusive) and the number of rows. The questions:\n${questionHelp}`,
      inputSchema: z.object({
        question: z
          .enum(QUESTIONS, {
            error: `question must be one of: ${QUESTIONS.join(", ")}.`,
          })
          .describe("Which question to answer."),
        from: z.iso
          .date({ error: "from must be a date like '2026-01-01'." })
          .optional()
          .describe("Only count orders on or after this date, YYYY-MM-DD. Omit for the start of the data."),
        to: z.iso
          .date({ error: "to must be a date like '2026-06-30'." })
          .optional()
          .describe("Only count orders on or before this date, YYYY-MM-DD. Omit for the end of the data."),
        limit: z
          .number({ error: "limit must be a number from 1 to 25." })
          .int({ error: "limit must be a whole number from 1 to 25." })
          .min(1, { error: "limit must be at least 1." })
          .max(25, { error: "limit can be at most 25." })
          .default(10)
          .describe(
            "How many rows to return for ranked questions (top_*, revenue_by_*, price_changes, lapsed_customers, slow_moving_products), from 1 to 25. Defaults to 10. Ignored by the others.",
          ),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTIONS),
        title: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: z.array(resultRow),
      }),
      annotations: READ_ONLY,
    },
    safely("answer_business_question", async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`from (${from}) is after to (${to}). Swap them, or omit one.`);
      }
      const { rows, hasOrders } = await withDb(async (db) => {
        const rows = await answerQuestion(db, question, { orgId: caller.orgId, from, to, limit });
        return { rows, hasOrders: rows.length > 0 || (await companyHasOrders(db, caller.orgId)) };
      });
      const title = questionTitle(question);
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "end"})` : "";
      const text = !hasOrders
        ? NO_SALES_DATA
        : rows.length === 0
          ? `${title}${period}: no orders match. Try a wider date range.`
          : `${title}${period}:\n${formatRows(rows)}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { question, title, from: from ?? null, to: to ?? null, rows },
      };
    }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare spreadsheet and normalized designs",
      description: `Answer one question twice, once from the original flat sales spreadsheet (staging.flat_sales: the demo company's export, the same sample for everyone) and once from the user's company's normalized tables, then list the differences and the data anomalies (update, insert, delete, 1NF) that explain them. Use when the user asks why the database was normalized, why the spreadsheet gave wrong or inconsistent answers (such as a customer with two cities), or to compare the old and new design. Not for ordinary sales questions: use answer_business_question for those. The comparisons:\n${comparisonHelp}`,
      inputSchema: z.object({
        comparison: z
          .enum(COMPARISONS, {
            error: `comparison must be one of: ${COMPARISONS.join(", ")}.`,
          })
          .describe("Which question to compare."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISONS),
        title: z.string(),
        flat: z.array(resultRow),
        normalized: z.array(resultRow),
        differences: z.array(z.string()),
        anomalies: z.array(z.string()),
      }),
      annotations: READ_ONLY,
    },
    safely("compare_designs", async ({ comparison }) => {
      const { result, hasOrders } = await withDb(async (db) => ({
        result: await compareDesigns(db, caller.orgId, comparison),
        hasOrders: await companyHasOrders(db, caller.orgId),
      }));
      const text = [
        `${result.title}: flat spreadsheet vs your company's normalized tables.`,
        "Differences:",
        ...(result.differences.length > 0 ? result.differences.map((d) => `- ${d}`) : ["- none"]),
        "Anomalies:",
        ...result.anomalies.map((a) => `- ${a}`),
        ...(hasOrders ? [] : ["", `The normalized side is empty. ${NO_SALES_DATA}`]),
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: result };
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
