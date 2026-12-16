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
  // so a wrong hint is a real bug, not a cosmetic one. The KV notes tools are
  // gone in step 5, replaced by read-only tools over the sales data on Neon;
  // step 6 adds list_orders and get_sales_summary (read-only) and
  // create_order, the first tool that writes. Step 8 adds
  // search_sales_policy and find_products, both read-only, and
  // add_policy_document, an admin-only write.
  it("lists only the expected tools, with the right hints", async () => {
    const tools = new Map((await listTools()).map((t) => [t.name, t]));
    expect([...tools.keys()].sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_details",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
    const WRITES = ["create_order", "update_company_settings", "update_company_playbook", "invite_member", "remove_member", "add_policy_document", "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "generate_sales_report", "approve_report", "upgrade_plan"];
    for (const [name, tool] of tools) {
      if (WRITES.includes(name)) continue;
      expect(tool.annotations, name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
    // Writes (so hosts ask first), only adds (nothing is destroyed), and a
    // second call makes a second order (not idempotent).
    expect(tools.get("create_order")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    // Step 20: starts a Stripe page (open world); nothing is charged or
    // destroyed until the user pays on Stripe; each call is a new session.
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
    });
    // Adds an invitation, or returns the open one again.
    expect(tools.get("invite_member")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    // Replaces a document's previous rules; the same text twice gives the
    // same rules.
    expect(tools.get("add_policy_document")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    // Step 10: overwrites the company playbook; the same values twice change
    // nothing more (and leave the skill's digest the same).
    expect(tools.get("update_company_playbook")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    // Step 11. Adding twice adds twice; clearing can't be undone, but twice is
    // the same as once; submitting records a real order.
    expect(tools.get("add_to_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tools.get("clear_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(tools.get("submit_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    // Step 12: the same file twice is one import. Step 18: destructive,
    // because imported orders (and their prices) can't be removed by any tool.
    expect(tools.get("bulk_import_orders")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    // Step 13: only adds a report, and a later call can add another.
    expect(tools.get("start_sales_report")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    // Step 14: the same report as a task, so the same hints.
    expect(tools.get("generate_sales_report")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    // Publishes: approving twice publishes once.
    expect(tools.get("approve_report")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // Takes someone's access away.
    expect(tools.get("remove_member")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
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

  // Step 10: procedures that span several tools live in the
  // monthly-sales-review skill, but a client that never loads a skill sees
  // only the descriptions. So the rules that hold on every call stay there,
  // and no description depends on the shared skill to make sense.
  it("keeps the every-call rules in the descriptions, not only in a skill", async () => {
    const tools = new Map((await listTools()).map((t) => [t.name, t.description ?? ""]));
    // Results carry bare amounts, so each tool that returns money says where
    // the currency comes from.
    for (const name of ["list_orders", "get_sales_summary", "answer_business_question", "create_order", "submit_draft", "open_order_form", "find_products", "bulk_import_orders", "get_report_status"]) {
      expect(tools.get(name), name).toMatch(/company's currency.*get_company_settings.*don't assume one/);
    }
    // Months with no orders are left out of the trend, not zero-filled.
    expect(tools.get("get_sales_summary")).toMatch(/a month with no orders has no row/);
    // Confirmation before writes that change data people rely on.
    for (const name of ["create_order", "update_company_settings", "update_company_playbook", "invite_member", "remove_member", "add_policy_document", "clear_draft", "submit_draft", "bulk_import_orders", "approve_report"]) {
      expect(tools.get(name), name).toMatch(/[Cc]onfirm/);
    }
    for (const [name, description] of tools) {
      expect(description, name).not.toMatch(/monthly-sales-review/);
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

  // Except generate_sales_report (step 14): to a client with MCP tasks it
  // returns a task, which has no structured content, and the SDK refuses a
  // result without it from a tool that declares an output schema.
  it("gives every tool an output schema, except the one that returns a task", async () => {
    for (const tool of await listTools()) {
      if (tool.name === "generate_sales_report") expect(tool.outputSchema, tool.name).toBeUndefined();
      else expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });
});

describe("tool results", () => {
  it("returns a short text summary next to the structured content", async () => {
    // connectNewUser creates the company, so this user is its admin.
    const reply = await callTool("list_company_members", {});
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.content[0]?.text).toMatch(/^1 member\(s\):/);
    expect(reply.result.structuredContent?.members).toHaveLength(1);
  });
});
