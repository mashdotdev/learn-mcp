import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  type AuthInfo,
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { type Auth, createAuth, ORG_CLAIM } from "./auth";
import { getMembership, listCompanyMembers } from "./members";
import { renderPage } from "./pages";
import {
  CATEGORIES,
  createNote,
  deleteNote,
  getNote,
  listNotes,
} from "./notes";

// Shared schema pieces, so every tool describes a note the same way. Thestep-03-resources-and-prompts/src/index.ts
// `error` texts replace Zod's defaults ("Invalid UUID") with messages that say
// how to fix the call, because the model reads them and retries.
const noteId = z
  .uuid({
    error:
      "id must be a note ID (a UUID) from list_notes or create_note. Call list_notes to find it.",
  })
  .describe("The note's ID, as returned by list_notes or create_note.");
const category = z
  .enum(CATEGORIES, {
    error: `category must be one of: ${CATEGORIES.join(", ")}. Use 'general' if none fits.`,
  })
  .describe(
    "What the note is about: 'customer', 'order', 'product', 'supplier', or 'general' for anything else.",
  );
const noteSummary = z.object({
  id: z.string(),
  title: z.string(),
  category,
  createdAt: z.string().describe("When the note was created, ISO 8601 in UTC."),
});
const fullNote = noteSummary.extend({ body: z.string() });

// A recoverable error: isError tells the client the call failed, and the text
// tells the model what went wrong and what to try next.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function notFound(id: string) {
  return toolError(
    `No note with ID ${id}. It may have been deleted. Call list_notes to see the IDs of existing notes.`,
  );
}

// Wraps a tool handler so an unexpected failure (KV unavailable, a corrupt
// stored note) becomes a safe, recoverable error instead of a thrown one. The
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
        `${tool} failed because of a temporary server problem, not a problem with your input. Try once more, and if it fails again, tell the user the notes service is unavailable.`,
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
  const server = new McpServer({ name: "learn-mcp-step-04", version: "0.3.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved notes, newest first, showing each note's ID, title, category and creation time but not its body. Use when the user asks what notes exist, or when you need a note's ID before reading or deleting it. Pass category and/or since to list only matching notes instead of filtering the results yourself. To read a note's full text, call get_note with its ID.",
      inputSchema: z.object({
        limit: z
          .number({ error: "limit must be a number from 1 to 50." })
          .int({ error: "limit must be a whole number from 1 to 50." })
          .min(1, { error: "limit must be at least 1." })
          .max(50, {
            error:
              "limit can be at most 50. To see more, use nextCursor from the result to get the next page.",
          })
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .min(1)
          .max(1024, {
            error:
              "cursor is too long. Pass the nextCursor from a previous list_notes result unchanged, or omit it.",
          })
          .optional()
          .describe(
            "The nextCursor from a previous list_notes result, to get the next page. Omit for the first page. Keep the same category and since when you pass it.",
          ),
        category: category
          .optional()
          .describe(
            "Only list notes in this category: 'customer', 'order', 'product', 'supplier' or 'general'. Omit for every category.",
          ),
        since: z.iso
          .datetime({
            offset: true,
            error:
              "since must be an ISO 8601 date and time, e.g. '2026-11-22T00:00:00Z'.",
          })
          .optional()
          .describe(
            "Only list notes created at or after this time, ISO 8601, e.g. '2026-11-22T00:00:00Z' for notes from 22 November on. Omit for all dates.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummary),
        nextCursor: z
          .string()
          .nullable()
          .describe(
            "Pass this as cursor to get more notes. Null when there are no more.",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    safely("list_notes", async ({ limit, cursor, category, since }) => {
      const result = await listNotes(env.NOTES, caller, {
        limit,
        cursor,
        category,
        since,
      });
      const lines = result.notes.map(
        (n) => `- ${n.title} [${n.category}] (id: ${n.id})`,
      );
      // An empty result doesn't always mean there are no notes at all, so say
      // which case it is rather than let the model tell the user so.
      const filtered = category !== undefined || since !== undefined;
      const empty = result.nextCursor
        ? "No matching notes in the notes checked so far, but more remain: call list_notes again with nextCursor and the same filters."
        : filtered
          ? "No notes match these filters."
          : cursor
            ? "No more notes after this cursor. If that seems wrong, call list_notes without a cursor to start from the first page."
            : "There are no notes yet.";
      const text =
        result.notes.length === 0
          ? empty
          : `${result.notes.length} note(s):\n${lines.join("\n")}` +
            (result.nextCursor
              ? "\nMore notes exist: call list_notes again with nextCursor."
              : "");
      return { content: [{ type: "text", text }], structuredContent: result };
    }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Return one note in full, including its body. Use when the user wants to read or ask about a specific note and you know its ID. If you only know the title, call list_notes first to find the ID.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: fullNote,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    safely("get_note", async ({ id }) => {
      const note = await getNote(env.NOTES, caller, id);
      if (!note) return notFound(id);
      return {
        content: [
          {
            type: "text",
            text: `${note.title} [${note.category}]\n\n${note.body}`,
          },
        ],
        structuredContent: note,
      };
    }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title, body and category, and return its ID. Use when the user asks you to write down, save or remember something, such as a customer request or a supplier detail. Each call creates a separate note, so do not call it again to change an existing note.",
      inputSchema: z.object({
        title: z
          .string({
            error: "title is required: a short text title for the note.",
          })
          .trim()
          .min(1, {
            error: "title can't be empty. Give the note a short title.",
          })
          .max(120, {
            error:
              "title can be at most 120 characters. Shorten it and put the details in the body.",
          })
          .describe(
            "A short title that identifies the note, e.g. 'Acme wants net-30 terms'.",
          ),
        body: z
          .string({ error: "body is required: the note's full text." })
          .trim()
          .min(1, { error: "body can't be empty. Put the note's text in it." })
          .max(5000, {
            error:
              "body can be at most 5,000 characters. Shorten it, or split it into several notes.",
          })
          .describe("The note's full text, up to 5,000 characters."),
        category: category.default("general"),
      }),
      outputSchema: fullNote,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    safely("create_note", async (input) => {
      const note = await createNote(env.NOTES, caller, input);
      notesListChanged();
      return {
        content: [
          {
            type: "text",
            text: `Created note "${note.title}" (id: ${note.id}).`,
          },
        ],
        structuredContent: note,
      };
    }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. This cannot be undone. Use only when the user clearly asks to delete or remove a specific note. If you only know the title, call list_notes first to find the ID.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        deleted: z.literal(true),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    safely("delete_note", async ({ id }) => {
      // Read first, so a wrong ID gets a clear error instead of a silent no-op.
      const note = await getNote(env.NOTES, caller, id);
      if (!note) return notFound(id);
      await deleteNote(env.NOTES, caller, id);
      notesListChanged();
      return {
        content: [
          { type: "text", text: `Deleted note "${note.title}" (id: ${id}).` },
        ],
        structuredContent: { id, title: note.title, deleted: true as const },
      };
    }),
  );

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

  // --- Resources: each note at note://{id} ---------------------------------
  // A resource is read, not called, and the app or user (not the model)
  // chooses which ones to attach. The same notes stay reachable through the
  // tools above, for clients that don't show resources yet.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list. Built from KV metadata only, so no bodies are read.
      // The SDK hands this callback no cursor, so it returns the first 100
      // notes; list_notes pages through the rest.
      list: async () => {
        const { notes } = await readNotesOrFail(() =>
          listNotes(env.NOTES, caller, { limit: 100 }),
        );
        return {
          resources: notes.map((n) => ({
            uri: noteUri(n.id),
            name: n.title,
            title: n.title,
            description: `${n.category} note, created ${n.createdAt}`,
            mimeType: "text/markdown",
            annotations: {
              audience: ["user", "assistant"],
              lastModified: n.createdAt,
            },
          })),
        };
      },
    }),
    {
      title: "Stockroom note",
      description:
        "One saved note: its title, category, creation time and full text.",
      mimeType: "text/markdown",
    },
    // resources/read. The URI comes from the client, so check the ID before
    // using it. A missing note is an error (-32602), never empty contents.
    async (uri, { id }) => {
      const parsed = noteId.safeParse(Array.isArray(id) ? id[0] : id);
      if (!parsed.success) throw new ResourceNotFoundError(uri.href);
      const note = await readNotesOrFail(() =>
        getNote(env.NOTES, caller, parsed.data),
      );
      if (!note) throw new ResourceNotFoundError(uri.href);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: `# ${note.title}\n\nCategory: ${note.category}\nCreated: ${note.createdAt}\n\n${note.body}`,
          },
        ],
      };
    },
  );

  // --- Prompt: summarize_notes ---------------------------------------------
  // A prompt is picked by the user (often from a slash menu). It only builds
  // messages: it reads nothing and changes nothing, and the model does the
  // work with the tools and resources.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize this week's saved notes, optionally only one category, with action items.",
      argsSchema: z.object({
        // Notes have a category rather than free-form tags, so the tag is one
        // of the categories. Prompt arguments travel as strings, which an
        // enum of strings fits.
        tag: z
          .enum(CATEGORIES)
          .optional()
          .describe(
            `Only summarize notes in this category: ${CATEGORIES.join(", ")}. Leave empty for all notes.`,
          ),
      }),
    },
    ({ tag }) => {
      const scope = tag ? `notes in the '${tag}' category` : "all my notes";
      return {
        description: `Summarize ${scope} from the last 7 days`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Summarize ${scope} from the last 7 days.`,
                "",
                tag
                  ? `1. Call list_notes with category '${tag}' and since set to 7 days before now (ISO 8601), so the server does the filtering.`
                  : "1. Call list_notes with since set to 7 days before now (ISO 8601), so the server does the filtering.",
                "2. Keep calling it with nextCursor and the same filters until nextCursor is null.",
                "3. Read each kept note's full text, from an attached note:// resource if I attached it, otherwise with get_note.",
                "4. Write a short summary grouped by category, then a list of action items (who or what needs a follow-up).",
                "5. End with the titles of the notes you used.",
                "",
                "If no notes match, say so plainly instead of guessing.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}

const noteUri = (id: string) => `note://${id}`;

// Resource callbacks return no isError result the way tools do: a failure is
// a JSON-RPC error. So log the real cause and throw a plain, safe message,
// which keeps KV internals out of the reply.
async function readNotesOrFail<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    console.error("note resource failed", err);
    throw new Error(
      "The notes service is temporarily unavailable. Try again shortly.",
    );
  }
}

// Tells clients the resource list changed after a note is created or deleted.
// The notifier publishes on an in-memory event bus inside this one Worker
// isolate, and only clients holding an open subscriptions/listen stream on
// this handler are listening. Even then, Workers won't let one request
// (this create_note) write to a stream another request opened, so on
// Cloudflare the write fails and is logged instead of delivered. That is
// fine for this step: the notification is only a hint to re-run
// resources/list, and KV always has the truth. Reliable delivery needs one
// place that holds every stream, such as a Durable Object (step 11).
function notesListChanged() {
  handler.notify.resourcesChanged();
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
