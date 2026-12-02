import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectNewUser } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

// /mcp needs a signed-in user's access token from step 4 on.
let token: string;
let userKeyPrefix: string;
beforeAll(async () => {
  const connection = await connectNewUser();
  token = connection.token;
  userKeyPrefix = `org:${connection.orgId}:user:${connection.userId}:note:`;
});

interface ToolReply {
  result: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
}

let nextId = 1;

// Sends one tools/call the way a 2026-07-28 client does: the method and tool
// name in headers, and the protocol version and capabilities in _meta.
async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolReply> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        name,
        arguments: args,
      },
    }),
  });
  expect(response.status).toBe(200);

  // The handler may answer as plain JSON or as a one-event SSE stream.
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
  if (json === undefined)
    throw new Error(`No JSON-RPC message in response: ${text}`);
  return JSON.parse(json) as ToolReply;
}

interface ListedTool {
  name: string;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

// Asks the server for its tool list, as a client does before showing tools.
async function listTools(): Promise<ListedTool[]> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
  if (json === undefined)
    throw new Error(`No JSON-RPC message in response: ${text}`);
  return (JSON.parse(json) as { result: { tools: ListedTool[] } }).result.tools;
}

describe("tool metadata", () => {
  // Hosts use these hints to decide what to auto-approve and what to confirm,
  // so a wrong hint is a real bug, not a cosmetic one.
  it("marks the read tools read-only and delete_note destructive", async () => {
    const tools = new Map((await listTools()).map((t) => [t.name, t]));
    expect([...tools.keys()].sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
    for (const name of ["list_notes", "get_note", "list_company_members"]) {
      expect(tools.get(name)?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
    expect(tools.get("create_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(tools.get("delete_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it("gives every tool an output schema", async () => {
    for (const tool of await listTools()) {
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });
});

// Every failure must come back as a tool result with isError and a message
// that tells the model how to recover, never as a thrown or protocol error.
describe("recoverable errors", () => {
  async function expectToolError(
    name: string,
    args: Record<string, unknown>,
    hint: string,
  ) {
    const reply = await callTool(name, args);
    expect(reply.result.isError, name).toBe(true);
    expect(reply.result.content[0]?.text).toContain(hint);
  }

  it("points to list_notes when a note doesn't exist", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    await expectToolError("get_note", { id }, "Call list_notes");
    await expectToolError("delete_note", { id }, "Call list_notes");
  });

  it("explains how to fix a malformed or missing ID", async () => {
    await expectToolError("get_note", { id: "abc" }, "Call list_notes to find it");
    await expectToolError("delete_note", {}, "id must be a note ID");
  });

  it("explains how to fix a bad create_note call", async () => {
    await expectToolError(
      "create_note",
      { title: "x".repeat(121), body: "y" },
      "put the details in the body",
    );
    await expectToolError("create_note", { title: "x", body: "  " }, "body can't be empty");
    await expectToolError("create_note", { body: "y" }, "title is required");
    await expectToolError(
      "create_note",
      { title: "x", body: "y", category: "misc" },
      "Use 'general' if none fits",
    );
  });

  it("explains the list_notes page size limit", async () => {
    await expectToolError("list_notes", { limit: 500 }, "nextCursor");
  });

  it("doesn't claim there are no notes when a cursor page is empty", async () => {
    const reply = await callTool("list_notes", { cursor: "stale-cursor" });
    expect(reply.result.content[0]?.text).not.toContain("no notes yet");
    expect(reply.result.content[0]?.text).toContain("without a cursor");
  });

  it("hides internal failures behind a safe, actionable message", async () => {
    // A note whose stored JSON is corrupt makes the KV read throw.
    const id = "00000000-0000-4000-8000-000000000001";
    await env.NOTES.put(`${userKeyPrefix}${id}`, "{not json");
    const reply = await callTool("get_note", { id });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("temporary server problem");
    expect(reply.result.content[0]?.text).not.toContain("JSON");
  });
});

describe("notes tools", () => {
  it("returns a short text summary next to the structured content", async () => {
    const created = await callTool("create_note", {
      title: "Summary check",
      body: "Body.",
    });
    expect(created.result.structuredContent).toMatchObject({
      title: "Summary check",
    });
    expect(created.result.content[0]?.text).toBe(
      `Created note "Summary check" (id: ${created.result.structuredContent?.id as string}).`,
    );
  });

  it("creates, lists, reads and deletes a note through KV", async () => {
    const created = await callTool("create_note", {
      title: "Acme wants net-30 terms",
      body: "Asked on the Tuesday call. Follow up with finance.",
      category: "customer",
    });
    const id = created.result.structuredContent?.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const listed = await callTool("list_notes", {});
    expect(listed.result.structuredContent?.notes).toContainEqual(
      expect.objectContaining({
        id,
        title: "Acme wants net-30 terms",
        category: "customer",
      }),
    );

    const read = await callTool("get_note", { id });
    expect(read.result.structuredContent?.body).toBe(
      "Asked on the Tuesday call. Follow up with finance.",
    );

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.structuredContent).toMatchObject({
      id,
      deleted: true,
    });

    // Once deleted, a read is a recoverable error that points to list_notes.
    const gone = await callTool("get_note", { id });
    expect(gone.result.isError).toBe(true);
    expect(gone.result.content[0]?.text).toContain("list_notes");
  });

  it("defaults the category to general", async () => {
    const created = await callTool("create_note", {
      title: "Reminder",
      body: "Check stock.",
    });
    expect(created.result.structuredContent?.category).toBe("general");
  });

  it("rejects a category outside the enum", async () => {
    const reply = await callTool("create_note", {
      title: "x",
      body: "y",
      category: "misc",
    });
    expect(reply.result.isError).toBe(true);
  });

  it("filters list_notes by category on the server", async () => {
    const supplier = await callTool("create_note", {
      title: "Supplier filter check",
      body: "Lead time is now 3 weeks.",
      category: "supplier",
    });
    const order = await callTool("create_note", {
      title: "Order filter check",
      body: "Order 1042 shipped.",
      category: "order",
    });
    const listed = await callTool("list_notes", {
      category: "supplier",
      limit: 50,
    });
    const notes = listed.result.structuredContent?.notes as {
      id: string;
      category: string;
    }[];
    expect(notes.map((n) => n.id)).toContain(supplier.result.structuredContent?.id);
    expect(notes.map((n) => n.id)).not.toContain(order.result.structuredContent?.id);
    expect(notes.every((n) => n.category === "supplier")).toBe(true);
  });

  it("filters list_notes by creation time", async () => {
    await callTool("create_note", { title: "Since check", body: "Now." });
    const past = await callTool("list_notes", {
      since: "2000-01-01T00:00:00Z",
    });
    expect(
      (past.result.structuredContent?.notes as unknown[]).length,
    ).toBeGreaterThan(0);

    const future = await callTool("list_notes", {
      since: "2999-01-01T00:00:00Z",
    });
    expect(future.result.structuredContent?.notes).toEqual([]);
    expect(future.result.content[0]?.text).toBe("No notes match these filters.");
  });

  it("explains how to fix a bad since date", async () => {
    const reply = await callTool("list_notes", { since: "last week" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toContain("ISO 8601");
  });

  it("pages through a filtered list without skipping or repeating notes", async () => {
    const created: string[] = [];
    for (let i = 0; i < 3; i++) {
      const product = await callTool("create_note", {
        title: `Product page check ${i}`,
        body: "Filtered paging.",
        category: "product",
      });
      created.push(product.result.structuredContent?.id as string);
      await callTool("create_note", {
        title: `Noise ${i}`,
        body: "Not a product note.",
        category: "general",
      });
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await callTool("list_notes", {
        category: "product",
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      const notes = page.result.structuredContent?.notes as { id: string }[];
      expect(notes.length).toBeLessThanOrEqual(1);
      seen.push(...notes.map((n) => n.id));
      cursor = (page.result.structuredContent?.nextCursor as string | null) ?? undefined;
    } while (cursor);

    expect(new Set(seen).size).toBe(seen.length);
    for (const id of created) expect(seen).toContain(id);
  });

  it("keeps 20 concurrent creates separate", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);
    const replies = await Promise.all(
      titles.map((title) =>
        callTool("create_note", { title, body: "Concurrent test." }),
      ),
    );
    replies.forEach((reply, i) => {
      expect(reply.result.structuredContent?.title).toBe(titles[i]);
    });
    expect(
      new Set(replies.map((r) => r.result.structuredContent?.id)).size,
    ).toBe(20);
  });
});
