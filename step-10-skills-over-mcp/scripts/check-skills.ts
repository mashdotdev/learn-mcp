// Checks a deployed server's skills the way a Skills-aware host would, for
// clients (and MCP Inspector versions) that don't support the extension yet:
//
//   $env:MCP_TOKEN = "<access token>"   (PowerShell; bash: export MCP_TOKEN=...)
//   node scripts/check-skills.ts https://learn-mcp-step-10.<you>.workers.dev/mcp
//
// The token is one user's access token (for example from the MCP Inspector's
// OAuth flow), so the result is that user's company's view. Run it once per
// company and compare. It never writes anything, and never prints the token.
//
// What it does:
// 1. server/discover: is the io.modelcontextprotocol/skills extension declared?
// 2. skills/list: the skills this caller sees, with cacheScope and ttlMs.
// 3. skills/get for each: the same entry as the list.
// 4. resources/read for every file: its sha256 and size match the manifest,
//    which is what a host checks before it trusts (and approves) a skill.
// 5. Prints the company-playbook's quoted data block, if there is one, so
//    two companies' outputs can be compared side by side.
import { createHash } from "node:crypto";

const PROTOCOL_VERSION = "2026-07-28";

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: { uri: string; digest: string; size: number }[] | "dynamic";
}

const url = process.argv[2];
const token = process.env.MCP_TOKEN;
if (!url || !token) {
  console.error("Usage: set MCP_TOKEN to an access token, then: node scripts/check-skills.ts <server /mcp URL>");
  process.exit(2);
}

let nextId = 1;
async function call<T>(method: string, params: Record<string, unknown> = {}, name?: string): Promise<T> {
  const response = await fetch(url!, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  if (response.status === 401) throw new Error("401: the token is missing, expired or for another server. Get a new one.");
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  const reply = JSON.parse(json ?? "{}") as { result?: T; error?: { code: number; message: string } };
  if (reply.error) throw new Error(`${method} failed: ${reply.error.code} ${reply.error.message}`);
  return reply.result as T;
}

const ok = (pass: boolean) => (pass ? "OK  " : "FAIL");
let failures = 0;
const check = (pass: boolean, what: string) => {
  if (!pass) failures++;
  console.log(`${ok(pass)} ${what}`);
};

process.on("uncaughtException", (err) => {
  console.error(err.message);
  process.exit(1);
});

const discover = await call<{ capabilities?: { extensions?: Record<string, unknown> } }>("server/discover");
check(discover.capabilities?.extensions?.["io.modelcontextprotocol/skills"] !== undefined, "server/discover declares io.modelcontextprotocol/skills");

const list = await call<{ skills: SkillEntry[]; cacheScope?: string; ttlMs?: number }>("skills/list");
check(list.cacheScope === "private", `skills/list cacheScope is private (got ${list.cacheScope}, ttlMs ${list.ttlMs})`);
console.log(`     skills: ${list.skills.map((s) => s.frontmatter.name).join(", ") || "(none)"}`);

for (const skill of list.skills) {
  console.log(`\n${skill.frontmatter.name}  ${skill.uri}`);
  const got = await call<SkillEntry & { cacheScope?: string }>("skills/get", { uri: skill.uri });
  check(JSON.stringify(got.resources) === JSON.stringify(skill.resources), "skills/get gives the same manifest as skills/list");
  check(got.cacheScope === "private", "skills/get cacheScope is private");
  if (skill.resources === "dynamic") {
    check(false, "manifest is fixed, not dynamic (hosts may refuse a dynamic skill)");
    continue;
  }
  for (const file of skill.resources) {
    const read = await call<{ contents: { text?: string }[] }>("resources/read", { uri: file.uri }, file.uri);
    const text = read.contents[0]?.text ?? "";
    const bytes = Buffer.from(text, "utf8");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    check(digest === file.digest && bytes.length === file.size, `${file.uri.split("/").slice(-2).join("/")}  ${file.digest.slice(0, 19)}...  ${file.size} bytes`);
    if (skill.frontmatter.name === "company-playbook") {
      const block = text.split("```text\n")[1]?.split("\n```")[0];
      console.log(`     company data:\n${(block ?? "(no data block!)").replace(/^/gm, "       ")}`);
    }
  }
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
