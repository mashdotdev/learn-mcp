// ⚠️ A DELIBERATELY BAD tool, kept only for comparison (see NOTES.md).
//
// It does the same job as create_note in index.ts, but with every design
// mistake from the tool-design guide. index.ts never imports this file, so it
// is not part of the deployed server and no client ever sees it.
//
// To watch a model struggle with it, temporarily add
//   registerBadCreateNote(server);
// inside createServer() in index.ts, deploy, try it, then remove the line.

import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadCreateNote(server: McpServer): void {
  server.registerTool(
    // Mistake 1: a vague name. "save" what? It could be a file, a setting, a
    // draft order. Nothing ties it to notes.
    "save",
    {
      // Mistake 2: no title and no description. The model only has the name
      // and the schema to guess when this tool applies.

      // Mistake 3: a loose schema. One free-text "data" field with no limits,
      // no description and no required structure, plus an optional "type"
      // that accepts any string instead of an enum.
      inputSchema: z.object({
        data: z.string(),
        type: z.string().optional(),
      }),
      // Mistake 4: no annotations, so hosts must assume it might be
      // destructive and talk to the outside world.
    },
    async ({ data, type }) => {
      const id = crypto.randomUUID();
      await env.NOTES.put(`bad:${id}`, JSON.stringify({ data, type }));
      // Mistake 5: a bare "ok" with no ID and no structured content, so the
      // model can't read, show or delete what it just saved.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
