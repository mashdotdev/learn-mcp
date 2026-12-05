// Step 10: the skills, checked the way a host that supports the Skills over
// MCP extension sees them. A host reads the server's capabilities, lists the
// skills, gets one, asks the user to approve it, then reads each file with
// resources/read and checks its size and sha256 digest against the entry.
import { beforeAll, describe, expect, it } from "vitest";
import { MONTHLY_SALES_REVIEW_URI, SKILL_URI_ROOT } from "../src/skills";
import { callMethod } from "./mcp";
import { connectNewUser } from "./oauth";

const EXTENSION = "io.modelcontextprotocol/skills";
const TEMPLATE_URI = `${SKILL_URI_ROOT}monthly-sales-review/references/review-template.md`;

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: { uri: string; digest: string; size: number }[] | "dynamic";
}

let token: string;
beforeAll(async () => {
  token = (await connectNewUser()).token;
});

async function sha256(text: string): Promise<{ digest: string; size: number }> {
  const bytes = new TextEncoder().encode(text);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return { digest: `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`, size: bytes.byteLength };
}

async function readFile(uri: string) {
  return callMethod<{ contents: { uri: string; mimeType?: string; text?: string }[]; cacheScope?: string }>(
    token,
    "resources/read",
    { uri },
    uri,
  );
}

describe("skills over MCP", () => {
  it("declares the extension, with resources, in server/discover", async () => {
    const { result, error } = await callMethod<{ capabilities: Record<string, Record<string, unknown>> }>(
      token,
      "server/discover",
    );
    expect(error).toBeUndefined();
    expect(result?.capabilities.extensions?.[EXTENSION]).toEqual({});
    expect(result?.capabilities.resources).toBeDefined();
  });

  it("lists the shared monthly-sales-review skill, privately cached", async () => {
    const { result } = await callMethod<{ skills: SkillEntry[]; cacheScope: string; ttlMs: number }>(
      token,
      "skills/list",
    );
    expect(result?.cacheScope).toBe("private");
    expect(result?.ttlMs).toBe(60_000);
    const skill = result?.skills.find((s) => s.uri === MONTHLY_SALES_REVIEW_URI);
    expect(skill?.frontmatter.name).toBe("monthly-sales-review");
    expect(skill?.frontmatter.description).toMatch(/monthly sales review/i);
    // The manifest lists every file, SKILL.md included.
    expect(skill?.resources).not.toBe("dynamic");
    expect((skill?.resources as { uri: string }[]).map((r) => r.uri).sort()).toEqual(
      [MONTHLY_SALES_REVIEW_URI, TEMPLATE_URI].sort(),
    );
  });

  it("gets the same entry with skills/get", async () => {
    const listed = await callMethod<{ skills: SkillEntry[] }>(token, "skills/list");
    const { result } = await callMethod<{ skill: SkillEntry; cacheScope: string }>(token, "skills/get", {
      uri: MONTHLY_SALES_REVIEW_URI,
    });
    expect(result?.cacheScope).toBe("private");
    expect(result?.skill).toEqual(listed.result?.skills.find((s) => s.uri === MONTHLY_SALES_REVIEW_URI));
  });

  it("serves every file exactly as its digest and size say, as a host verifies before loading", async () => {
    const { result } = await callMethod<{ skill: SkillEntry }>(token, "skills/get", { uri: MONTHLY_SALES_REVIEW_URI });
    const files = result?.skill.resources as { uri: string; digest: string; size: number }[];
    expect(files.length).toBe(2);
    for (const file of files) {
      const read = await readFile(file.uri);
      expect(read.error, file.uri).toBeUndefined();
      const content = read.result?.contents[0];
      expect(content?.mimeType).toBe("text/markdown");
      expect(await sha256(content?.text ?? "")).toEqual({ digest: file.digest, size: file.size });
    }
  });

  it("serves SKILL.md with frontmatter matching the entry, and points to the template it uses", async () => {
    const text = (await readFile(MONTHLY_SALES_REVIEW_URI)).result?.contents[0]?.text ?? "";
    expect(text).toMatch(/^---\r?\nname: monthly-sales-review\r?\n/);
    expect(text).toContain("](references/review-template.md)");
    // It names the tools it orchestrates, so they must exist.
    const tools = await callMethod<{ tools: { name: string }[] }>(token, "tools/list");
    const names = tools.result?.tools.map((t) => t.name) ?? [];
    for (const tool of ["get_company_settings", "get_sales_summary", "list_orders", "search_sales_policy"]) {
      expect(text).toContain(`\`${tool}\``);
      expect(names).toContain(tool);
    }
  });

  it("answers an unknown skill with the spec's -32602, and an unknown file as not found", async () => {
    const get = await callMethod(token, "skills/get", { uri: `${SKILL_URI_ROOT}no-such-skill/SKILL.md` });
    expect(get.error?.code).toBe(-32602);
    const read = await readFile(`${SKILL_URI_ROOT}monthly-sales-review/secrets.md`);
    expect(read.result).toBeUndefined();
    expect(read.error).toBeDefined();
  });

  it("lists SKILL.md in resources/list, for clients without the extension", async () => {
    const { result } = await callMethod<{ resources: { uri: string; mimeType?: string }[] }>(token, "resources/list");
    expect(result?.resources).toContainEqual(
      expect.objectContaining({ uri: MONTHLY_SALES_REVIEW_URI, mimeType: "text/markdown" }),
    );
  });

  it("refuses skills without a token, like every other MCP call", async () => {
    const { exports } = await import("cloudflare:workers");
    const response = await exports.default.fetch("http://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "skills/list", params: {} }),
    });
    expect(response.status).toBe(401);
  });
});
