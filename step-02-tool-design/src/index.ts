import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  CATEGORIES,
  createNote,
  deleteNote,
  getNote,
  listNotes,
} from "./notes";

// Shared schema pieces, so every tool describes a note the same way. The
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

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so nothing about one caller is kept for the next.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.2.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved notes, newest first, showing each note's ID, title, category and creation time but not its body. Use when the user asks what notes exist, or when you need a note's ID before reading or deleting it. To read a note's full text, call get_note with its ID.",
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
            "The nextCursor from a previous list_notes result, to get the next page. Omit for the first page.",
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
    safely("list_notes", async ({ limit, cursor }) => {
      const result = await listNotes(env.NOTES, { limit, cursor });
      const lines = result.notes.map(
        (n) => `- ${n.title} [${n.category}] (id: ${n.id})`,
      );
      // An empty page after a cursor doesn't mean there are no notes at all,
      // so say which case it is rather than let the model tell the user so.
      const empty = cursor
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
      const note = await getNote(env.NOTES, id);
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
      const note = await createNote(env.NOTES, input);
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
      const note = await getNote(env.NOTES, id);
      if (!note) return notFound(id);
      await deleteNote(env.NOTES, id);
      return {
        content: [
          { type: "text", text: `Deleted note "${note.title}" (id: ${id}).` },
        ],
        structuredContent: { id, title: note.title, deleted: true as const },
      };
    }),
  );

  return server;
}

// Created once, when the Worker starts. It holds only the factory, never a
// server instance or anything about a request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Wrapped in an object with fetch(): exporting the handler directly would make
// Wrangler treat it as a WorkerEntrypoint class.
export default {
  fetch: (request, env, ctx) => handler(request, env, ctx),
} satisfies ExportedHandler<Env>;
