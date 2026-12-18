// Every tool's input is bounded (step 18, SECURITY.md risks 1 and 6).
//
// Read from tools/list, the JSON Schema the model and the host actually see,
// so a field can't be loose there and tight only in a comment. Every string
// needs a maximum length, a fixed set of values or a fixed-length format;
// every number a minimum and a maximum; every list a maximum size. A new
// tool, or a new field, fails here until it is bounded.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectNewUser } from "./oauth";

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Schema[];
  oneOf?: Schema[];
  maxLength?: number;
  minLength?: number;
  format?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  maxItems?: number;
  additionalProperties?: boolean | Schema;
};

// Formats whose values have a fixed, short length.
const FIXED_LENGTH_FORMATS = new Set(["uuid", "date"]);

// Every unbounded spot in one schema, as "path: problem".
function loose(schema: Schema, path: string): string[] {
  if (schema.enum !== undefined || schema.const !== undefined) return [];
  for (const options of [schema.anyOf, schema.oneOf]) {
    if (options) return options.flatMap((s, i) => loose(s, `${path}|${i}`));
  }
  const types = ([] as string[]).concat(schema.type ?? []);
  const problems: string[] = [];
  if (types.includes("string") && schema.maxLength === undefined && !FIXED_LENGTH_FORMATS.has(schema.format ?? "")) {
    problems.push(`${path}: string with no maxLength`);
  }
  if (types.includes("number") || types.includes("integer")) {
    if (schema.minimum === undefined && schema.exclusiveMinimum === undefined) problems.push(`${path}: number with no minimum`);
    if (schema.maximum === undefined && schema.exclusiveMaximum === undefined) problems.push(`${path}: number with no maximum`);
  }
  if (types.includes("array")) {
    if (schema.maxItems === undefined) problems.push(`${path}: array with no maxItems`);
    if (schema.items) problems.push(...loose(schema.items, `${path}[]`));
  }
  if (types.includes("object")) {
    for (const [key, value] of Object.entries(schema.properties ?? {})) problems.push(...loose(value, `${path}.${key}`));
    if (typeof schema.additionalProperties === "object") problems.push(...loose(schema.additionalProperties, `${path}.*`));
  }
  return problems;
}

async function listTools(token: string): Promise<{ name: string; inputSchema: Schema }[]> {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return (JSON.parse(json ?? "{}") as { result: { tools: { name: string; inputSchema: Schema }[] } }).result.tools;
}

describe("tool input schemas", () => {
  it("bound every string, number and list of every tool", async () => {
    const { token } = await connectNewUser("Schema Reader");
    const tools = await listTools(token);
    // Every tool, so a broken tools/list can't pass with nothing to check.
    expect(tools.length).toBeGreaterThanOrEqual(25);
    const problems = tools.flatMap((t) => loose(t.inputSchema, t.name));
    expect(problems).toEqual([]);
  });

  it("catches a loose field (the check itself works)", () => {
    expect(loose({ type: "object", properties: { a: { type: "string" }, n: { type: "number", minimum: 0 }, l: { type: "array", items: { type: "string", maxLength: 3 } } } }, "t")).toEqual([
      "t.a: string with no maxLength",
      "t.n: number with no maximum",
      "t.l: array with no maxItems",
    ]);
  });
});
