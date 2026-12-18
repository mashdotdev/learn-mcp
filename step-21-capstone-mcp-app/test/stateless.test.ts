import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectNewUser } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

// /mcp needs a signed-in user's access token from step 4 on.
let token: string;
beforeAll(async () => {
  const connection = await connectNewUser();
  token = connection.token;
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
  description?: string;
  inputSchema?: { properties?: Record<string, unknown> };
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
  // so a wrong hint is a real bug, not a cosmetic one. Each tool a later
  // prompt adds gets its row here.
  it("lists only the expected tools, with the right hints", async () => {
    const tools = new Map((await listTools()).map((t) => [t.name, t]));
    expect([...tools.keys()].sort()).toEqual([
      "add_product",
      "add_supplier",
      "approve_purchase_order",
      "cancel_purchase_order",
      "create_purchase_order",
      "get_company_settings",
      "get_inventory_dashboard",
      "get_my_plan",
      "get_product",
      "get_purchase_order",
      "get_reorder_review_guide",
      "import_csv",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_purchase_orders",
      "list_stock",
      "list_suppliers",
      "open_reorder_form",
      "receive_delivery",
      "record_stock_movement",
      "remove_member",
      "set_supplier_price",
      "update_company_playbook",
      "update_company_settings",
      "update_product",
      "update_supplier",
      "upgrade_plan",
    ]);
    // The everyday writes: they add rows and never remove or overwrite
    // anything, and a repeated request_id returns the first result.
    const ADDS = ["record_stock_movement", "create_purchase_order", "receive_delivery", "add_product", "add_supplier"];
    // They replace what was there, or close an order for good.
    const OVERWRITES = [
      "approve_purchase_order",
      "cancel_purchase_order",
      "update_product",
      "update_supplier",
      "set_supplier_price",
      // Prompt 6: replaces prices or stock levels; replaces the playbook.
      "import_csv",
      "update_company_playbook",
    ];
    for (const name of ADDS) {
      expect(tools.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
    for (const name of OVERWRITES) {
      expect(tools.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    }
    const WRITES = ["update_company_settings", "invite_member", "remove_member", "upgrade_plan", ...ADDS, ...OVERWRITES];
    for (const [name, tool] of tools) {
      if (WRITES.includes(name)) continue;
      expect(tool.annotations, name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
    // Starts a Stripe page (open world); nothing is charged or destroyed
    // until the user pays on Stripe; each call is a new session.
    expect(tools.get("upgrade_plan")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    // Overwrites the previous settings; the same values twice change nothing more.
    expect(tools.get("update_company_settings")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    // Adds an invitation, or returns the open one again.
    expect(tools.get("invite_member")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    // Takes someone's access away.
    expect(tools.get("remove_member")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("never takes SQL, or a company or user ID, as input", async () => {
    for (const tool of await listTools()) {
      const inputs = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["sql", "query", "orgId", "org_id", "userId", "companyId"]) {
        expect(inputs, tool.name).not.toContain(forbidden);
      }
    }
  });

  // A client that never loads a skill sees only the descriptions, so the
  // rules that hold on every call stay there.
  it("keeps the every-call rules in the descriptions", async () => {
    const tools = new Map((await listTools()).map((t) => [t.name, t.description ?? ""]));
    // Confirmation before writes that change what people rely on.
    const CONFIRMED = [
      "update_company_settings",
      "invite_member",
      "remove_member",
      "approve_purchase_order",
      "cancel_purchase_order",
      "update_product",
      "update_supplier",
      "set_supplier_price",
      "import_csv",
      "update_company_playbook",
    ];
    for (const name of CONFIRMED) {
      expect(tools.get(name), name).toMatch(/[Cc]onfirm|type UPDATE/);
    }
    // Manager-only tools say so, so the model doesn't offer them to staff.
    // The everyday writes say anyone may use them, so the model doesn't
    // send staff to a manager for a sale or a delivery.
    for (const name of ["record_stock_movement", "create_purchase_order", "receive_delivery"]) {
      expect(tools.get(name), name).toMatch(/Anyone in the company may/);
      expect(tools.get(name), name).toMatch(/request_id/);
    }
    for (const name of [...CONFIRMED, "upgrade_plan", "add_product", "add_supplier"]) {
      expect(tools.get(name), name).toMatch(/[Mm]anagers only/);
    }
  });

  // ChatGPT's connector compiles schema patterns with Python's re, which
  // rejects JavaScript-only syntax such as \p{...} property escapes ("bad
  // escape \p"), and then refuses the whole connection ("We couldn't confirm
  // the connection"). Claude accepts them, so only this test catches it.
  it("uses only regex patterns that Python can compile too", async () => {
    const patterns: [string, string][] = [];
    const walk = (tool: string, node: unknown): void => {
      if (Array.isArray(node)) return node.forEach((n) => walk(tool, n));
      if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "pattern" && typeof value === "string") patterns.push([tool, value]);
          else walk(tool, value);
        }
      }
    };
    for (const tool of await listTools()) {
      walk(tool.name, tool.inputSchema);
      walk(tool.name, tool.outputSchema);
    }
    expect(patterns.length).toBeGreaterThan(0);
    for (const [tool, pattern] of patterns) {
      // \p and \P (property escapes) and \k<name> or (?<name>) (named groups
      // in JavaScript's spelling) don't compile in Python.
      expect(pattern, tool).not.toMatch(/\\[pPk]|\(\?<[A-Za-z]/);
    }
  });

  // The output schema tells the host and the model the shape of the
  // structured content, and the SDK checks every result against it.
  it("gives every tool an output schema", async () => {
    for (const tool of await listTools()) {
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });
});

describe("tool results", () => {
  it("returns a short text summary next to the structured content", async () => {
    // connectNewUser creates the company, so this user is its manager.
    const reply = await callTool("list_company_members", {});
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.content[0]?.text).toMatch(/^1 member\(s\):/);
    expect(reply.result.structuredContent?.members).toHaveLength(1);
  });
});
