import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectNewUser } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

// /mcp needs a signed-in user's access token from step 4 on.
let token: string;
beforeAll(async () => {
  ({ token } = await connectNewUser());
});

interface RpcReply<Result> {
  result?: Result;
  error?: { code: number; message: string; data?: unknown };
}

let nextId = 1;

// Sends one JSON-RPC request the way a 2026-07-28 client does: the method
// (and, for named requests, the tool name, prompt name or resource URI) in
// headers, and the protocol version and capabilities in _meta.
async function rpc<Result>(
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
): Promise<RpcReply<Result>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
    Authorization: `Bearer ${token}`,
  };
  if (name !== undefined) headers["Mcp-Name"] = name;
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        ...params,
      },
    }),
  });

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
  return JSON.parse(json) as RpcReply<Result>;
}

const callTool = (name: string, args: Record<string, unknown>) =>
  rpc<{ structuredContent?: Record<string, unknown> }>(
    "tools/call",
    { name, arguments: args },
    name,
  );

const readResource = (uri: string) =>
  rpc<{ contents: { uri: string; mimeType?: string; text?: string }[] }>(
    "resources/read",
    { uri },
    uri,
  );

const getPrompt = (args: Record<string, string>) =>
  rpc<{ messages: { role: string; content: { type: string; text: string } }[] }>(
    "prompts/get",
    { name: "summarize_notes", arguments: args },
    "summarize_notes",
  );

describe("notes as resources", () => {
  it("publishes the note://{id} template", async () => {
    const reply = await rpc<{ resourceTemplates: { uriTemplate: string }[] }>(
      "resources/templates/list",
    );
    expect(reply.result?.resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: "note://{id}" }),
    );
  });

  it("lists, reads and stops listing a note as it is created and deleted", async () => {
    const created = await callTool("create_note", {
      title: "Acme price list",
      body: "Net prices valid until March.",
      category: "customer",
    });
    const id = created.result?.structuredContent?.id as string;
    const uri = `note://${id}`;

    const listed = await rpc<{ resources: { uri: string; name: string }[] }>(
      "resources/list",
    );
    expect(listed.result?.resources).toContainEqual(
      expect.objectContaining({ uri, name: "Acme price list" }),
    );

    const read = await readResource(uri);
    expect(read.result?.contents).toHaveLength(1);
    expect(read.result?.contents[0]).toMatchObject({
      uri,
      mimeType: "text/markdown",
    });
    expect(read.result?.contents[0]?.text).toContain("# Acme price list");
    expect(read.result?.contents[0]?.text).toContain(
      "Net prices valid until March.",
    );

    await callTool("delete_note", { id });
    const after = await rpc<{ resources: { uri: string }[] }>("resources/list");
    expect(after.result?.resources.map((r) => r.uri)).not.toContain(uri);
  });

  // The spec says a missing resource is an error, never empty contents.
  it("returns resource-not-found for a missing or malformed ID", async () => {
    for (const uri of [
      "note://00000000-0000-4000-8000-000000000000",
      "note://not-a-uuid",
    ]) {
      const reply = await readResource(uri);
      expect(reply.result, uri).toBeUndefined();
      expect(reply.error?.code, uri).toBe(-32602);
    }
  });
});

// Opens a subscriptions/listen stream, as a client does to hear about changes
// outside any one request, and returns a reader for its SSE messages.
async function openListenStream() {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "subscriptions/listen",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "subscriptions/listen",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        notifications: { resourcesListChanged: true },
      },
    }),
  });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  // Resolves with the first message whose method matches, or fails after 5 s.
  async function waitFor(
    method: string,
  ): Promise<{ method: string; params?: Record<string, unknown> }> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      for (const line of buffer.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const message = JSON.parse(line.slice(6)) as {
          method?: string;
          params?: Record<string, unknown>;
        };
        if (message.method === method) {
          buffer = buffer.slice(buffer.indexOf(line) + line.length);
          return { method, params: message.params };
        }
      }
      if (Date.now() > deadline) throw new Error(`No ${method} in: ${buffer}`);
      const { value, done } = await reader.read();
      if (done) throw new Error(`Stream ended before ${method}: ${buffer}`);
      buffer += value;
    }
  }
  return { waitFor, close: () => reader.cancel() };
}

describe("list-changed notification", () => {
  it("agrees to send resource list changes on a listen stream", async () => {
    const stream = await openListenStream();
    try {
      // The server confirms which notifications it will send on this stream,
      // which proves it advertises resources.listChanged.
      const ack = await stream.waitFor("notifications/subscriptions/acknowledged");
      expect(ack.params?.notifications).toMatchObject({
        resourcesListChanged: true,
      });
    } finally {
      await stream.close();
    }
  });

  // Delivery itself isn't tested: the listen stream belongs to one request,
  // and Workers won't let a different request (create_note) write to it, so
  // the write fails with "Cannot perform I/O on behalf of a different
  // request". See the comment on notesListChanged() in src/index.ts.
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const reply = await rpc<{
      prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[];
    }>("prompts/list");
    const prompt = reply.result?.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    const tag = prompt?.arguments?.find((a) => a.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required ?? false).toBe(false);
  });

  it("tells the model to use the notes tools, with or without a tag", async () => {
    const all = await getPrompt({});
    const allText = all.result?.messages[0]?.content.text ?? "";
    expect(all.result?.messages[0]?.role).toBe("user");
    expect(allText).toContain("list_notes");
    expect(allText).toContain("all my notes");

    const customer = await getPrompt({ tag: "customer" });
    expect(customer.result?.messages[0]?.content.text).toContain("'customer'");
  });

  it("rejects a tag that isn't a category", async () => {
    const reply = await getPrompt({ tag: "bogus" });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32602);
  });
});
