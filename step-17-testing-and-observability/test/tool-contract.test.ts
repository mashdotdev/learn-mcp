// THE TOOL CONTRACT (step 17): what the model and the host actually see.
//
// tools/list is the server's interface to the model: every name, description,
// annotation and schema in it is a prompt. A change to any of them can make
// the model stop choosing a tool even though the code is still right, which
// no code test notices. So the whole list is kept in a committed snapshot
// (test/__snapshots__/tool-contract.test.ts.snap):
//   - a change you meant: run `npx vitest run test/tool-contract.test.ts -u`,
//     review the snapshot diff in GitHub Desktop, and re-run the evals
//     (evals/), because the model may now choose differently;
//   - a change you didn't mean: this test fails and the diff shows it.
// In CI (CI=true) Vitest never writes a snapshot, so a missing or stale one
// fails the build instead of being quietly accepted.
import { describe, expect, it } from "vitest";
import { TOOL_SCOPES, SCOPE } from "../src/scopes";
import { callMethod } from "./mcp";
import { connectNewUser } from "./oauth";

interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

async function listTools(): Promise<ListedTool[]> {
  const { token } = await connectNewUser("Contract Reader");
  const reply = await callMethod<{ tools: ListedTool[] }>(token, "tools/list");
  expect(reply.error).toBeUndefined();
  return reply.result!.tools;
}

// Every property name anywhere in a JSON Schema, with its path.
function propertyPaths(schema: unknown, path = ""): string[] {
  if (!schema || typeof schema !== "object") return [];
  const s = schema as Record<string, unknown>;
  const here = Object.keys((s.properties as Record<string, unknown>) ?? {}).map((k) => `${path}.${k}`);
  const nested = [
    ...Object.entries((s.properties as Record<string, unknown>) ?? {}).flatMap(([k, v]) => propertyPaths(v, `${path}.${k}`)),
    ...propertyPaths(s.items, `${path}[]`),
    ...((s.anyOf as unknown[]) ?? []).flatMap((v) => propertyPaths(v, path)),
    ...((s.oneOf as unknown[]) ?? []).flatMap((v) => propertyPaths(v, path)),
  ];
  return [...here, ...nested];
}

describe("the tool contract (tools/list)", () => {
  it("matches the committed snapshot: names, descriptions, annotations, schemas and widgets", async () => {
    const tools = await listTools();
    // Sorted by name, so registering tools in another order isn't a change.
    const contract = [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        annotations: t.annotations,
        inputSchema: t.inputSchema,
        hasOutputSchema: t.outputSchema !== undefined,
        widget: t._meta?.ui ?? null,
        scope: TOOL_SCOPES[t.name],
      }));
    expect(contract).toMatchSnapshot();
  });

  it("never lets a tool take the company or the user as input", async () => {
    // The company and the user come only from the verified token (AGENTS.md,
    // Multi-tenancy). A field like this would invite the model to choose them.
    const tenantish = /\.(org|org_?id|organi[sz]ation(_?id)?|company(_?id)?|tenant(_?id)?|user(_?id)?|member_?id)$/i;
    const offenders = (await listTools()).flatMap((t) => propertyPaths(t.inputSchema, t.name).filter((p) => tenantish.test(p)));
    expect(offenders).toEqual([]);
  });

  it("states every hint, and never calls a tool read-only that needs more than the read scope", async () => {
    const problems: string[] = [];
    for (const t of await listTools()) {
      const a = t.annotations ?? {};
      if (typeof a.readOnlyHint !== "boolean") problems.push(`${t.name}: readOnlyHint not set`);
      if (typeof a.openWorldHint !== "boolean") problems.push(`${t.name}: openWorldHint not set`);
      if (a.readOnlyHint === false && typeof a.destructiveHint !== "boolean") problems.push(`${t.name}: a write tool must say whether it is destructive`);
      // A read-scope tool that writes would let a read-only token change data.
      if (TOOL_SCOPES[t.name] === SCOPE.read && a.readOnlyHint !== true) problems.push(`${t.name}: read scope but not readOnlyHint`);
      // A tool that writes must be behind write or admin.
      if (a.readOnlyHint === false && TOOL_SCOPES[t.name] === SCOPE.read) problems.push(`${t.name}: writes with only the read scope`);
      if (!t.description || t.description.length < 60) problems.push(`${t.name}: description too short to choose by`);
    }
    expect(problems).toEqual([]);
  });

  it("checks itself: finds a company field however deeply it is nested", () => {
    const schema = { type: "object", properties: { filter: { type: "object", properties: { orgId: { type: "string" } } }, lines: { type: "array", items: { type: "object", properties: { user_id: {} } } } } };
    expect(propertyPaths(schema, "t")).toEqual(expect.arrayContaining(["t.filter.orgId", "t.lines[].user_id"]));
  });
});
