import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so no tool state or request data can leak between callers.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for a person. Use when the user asks you to greet or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, e.g. 'Ayesha'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, in UTC or in a given IANA timezone. Use when the user asks what time or date it is somewhere.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe(
            "IANA timezone name, e.g. 'Asia/Karachi' or 'America/New_York'. Defaults to 'UTC'.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string().describe("The current instant in ISO 8601, UTC."),
        local: z
          .string()
          .describe("The current date and time in the requested timezone."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone = "UTC" }) => {
      let format: Intl.DateTimeFormat;
      try {
        format = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        // A recoverable error the model can fix by retrying with a valid name.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone '${timezone}'. Use an IANA name such as 'UTC', 'Asia/Karachi' or 'Europe/London'.`,
            },
          ],
        };
      }

      const now = new Date();
      const result = {
        timezone,
        iso: now.toISOString(),
        local: format.format(now),
      };
      return {
        content: [
          { type: "text", text: `It is ${result.local} (${timezone}).` },
        ],
        structuredContent: result,
      };
    },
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
