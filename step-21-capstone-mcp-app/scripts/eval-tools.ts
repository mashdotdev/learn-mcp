// TOOL- AND SCREEN-CHOICE EVALS (step 18, reused for Stockroom Inventory in
// step 21): does the model pick the right tool, and so the right screen?
//
// Code tests prove each tool does the right thing. They can't tell you
// whether a model, reading the tool descriptions, picks that tool when a
// person asks for it. This script measures that, against a deployed server:
//
//   npm run evals -- --list                write evals/PROMPTS.md (no network, no cost)
//   npm run evals -- --setup               create the eval account on the server (once)
//   npm run evals                          both parts below
//   npm run evals -- --part choice         part 1 only
//   npm run evals -- --part connector      part 2 only
//   npm run evals -- --only m01-overview,s01-running-low   a few cases (a pilot)
//
// FREE, BY HAND (no API key): the same cases, run in a real client.
//   npm run evals -- --sheet claude-ai     write evals/manual/claude-ai.md to fill in
//                                          (also claude-desktop, chatgpt)
//   npm run evals -- --score               grade the filled-in sheets into evals/RESULTS.md
//
// PART 1, CHOICE ONLY. Reads the tool definitions from the server's tools/list
// (exactly what Claude and ChatGPT see), sends each prompt in evals/tools.json
// to the Claude API with those definitions, and grades the tool and arguments
// the model chooses in its first reply. Nothing is run: the server only
// answers tools/list. All 25 cases, write tools included.
//
// PART 2, CONNECTOR. The cases marked "connector" (read-only tools only) run
// for real: the Claude API connects to the server through the MCP connector
// and calls the tools itself, with a READ-ONLY token, and only read-scope
// tools enabled, so no case can change data. The connector returns no
// widgets; widgets are checked by hand in each client (the --sheet mode above).
//
// Output: evals/runs/<time>-<part>/ (results.jsonl, errors.jsonl, traces/),
// git-ignored because transcripts hold company data, and evals/RESULTS.md, the
// table to review and commit.
//
// Needs .env.evals (see .env.evals.example): the server URL, the eval
// account's email and password, and ANTHROPIC_API_KEY (or `ant auth login`).
// Each run costs a little: the summary prints what this one cost.
//
// Not used on purpose: server-side refusal fallbacks. A fallback would answer
// with a different model, and this measures one model. A refusal is recorded
// as its own outcome instead.
import Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SCOPE, TOOL_SCOPES } from "../src/scopes.ts";

const ROOT = join(import.meta.dirname, "..");
const EVALS = join(ROOT, "evals");
const PROTOCOL_VERSION = "2026-07-28";
// The beta header the MCP connector needs.
const MCP_BETA = "mcp-client-2025-11-20";
// Tools the model may sensibly call alongside the expected one: every money
// tool's description says to get the currency from get_company_settings.
const TOLERATED = new Set(["get_company_settings"]);
// Per million tokens, from Anthropic's price list (cache writes 1.25x input,
// cache reads 0.1x input). Used only to print what a run cost.
const PRICES: Record<string, { in: number; out: number }> = {
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};

// --- The cases ---------------------------------------------------------------------------------

interface Case {
  id: string;
  persona: "manager" | "staff";
  group: string;
  prompt: string;
  expect: { tools: string[]; args: Record<string, unknown>; widget: string | null; confirm_first_ok?: boolean };
  connector: boolean;
}
const suite = JSON.parse(readFileSync(join(EVALS, "tools.json"), "utf8")) as { today: string; cases: Case[] };

// --- Options -----------------------------------------------------------------------------------

const { values: opt } = parseArgs({
  options: {
    part: { type: "string", default: "all" },
    model: { type: "string", default: "claude-opus-5-5" },
    only: { type: "string" },
    list: { type: "boolean", default: false },
    setup: { type: "boolean", default: false },
    sheet: { type: "string" },
    score: { type: "boolean", default: false },
    concurrency: { type: "string", default: "4" },
  },
});
const MODEL = opt.model!;
const CONCURRENCY = Math.max(1, Number(opt.concurrency));
const only = opt.only ? new Set(opt.only.split(",").map((s) => s.trim())) : null;
const cases = suite.cases.filter((c) => !only || only.has(c.id));
if (only && cases.length !== only.size) throw new Error(`Unknown case ID in --only: ${[...only].filter((id) => !suite.cases.some((c) => c.id === id)).join(", ")}`);

// --- --list: the review sheet --------------------------------------------------------------------

function writePromptSheet(): void {
  const fence = (text: string) => "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1))) ;
  const rows = suite.cases.map((c) => {
    const tools = c.expect.tools.length ? c.expect.tools.join(" or ") : "no tool";
    const args = Object.keys(c.expect.args).length ? JSON.stringify(c.expect.args) : "";
    const widget = c.expect.widget ? c.expect.widget.replace("ui://stockroom/", "").replace(".html", "") : "";
    return `| ${c.id} | ${c.persona} | ${tools}${c.expect.confirm_first_ok ? " (or asks first)" : ""} | ${args.replace(/\|/g, "\\|")} | ${widget} | ${c.connector ? "yes" : ""} |`;
  });
  const bodies = suite.cases.map((c) => {
    const f = fence(c.prompt);
    return `### ${c.id}\n\n${f}text\n${c.prompt}\n${f}\n`;
  });
  writeFileSync(
    join(EVALS, "PROMPTS.md"),
    [
      "# Tool-choice eval prompts",
      "",
      `Generated from evals/tools.json by \`npm run evals -- --list\`; edit that file, not this one. Today, for relative dates: ${suite.today}.`,
      "",
      `${suite.cases.length} cases: ${suite.cases.filter((c) => c.persona === "manager").length} from a manager, ${suite.cases.filter((c) => c.persona === "staff").length} from a stockroom worker (staff); ${suite.cases.filter((c) => c.connector).length} also run live through the MCP connector.`,
      "",
      "| Case | Who | Expected tool | Arguments it must carry | Widget | Live run |",
      "|---|---|---|---|---|---|",
      ...rows,
      "",
      "## The prompts",
      "",
      ...bodies,
    ].join("\n"),
  );
  console.log(`Wrote evals/PROMPTS.md (${suite.cases.length} cases).`);
}

// --- Manual mode: the same cases, run by hand in a client (free) ---------------------------------

const CLIENTS: Record<string, string> = { "claude-ai": "claude.ai", "claude-desktop": "Claude Desktop", chatgpt: "ChatGPT" };
const MANUAL = join(EVALS, "manual");

function writeSheet(client: string): void {
  const label = CLIENTS[client];
  if (!label) throw new Error(`--sheet takes one of: ${Object.keys(CLIENTS).join(", ")}`);
  const file = join(MANUAL, `${client}.md`);
  if (existsSync(file)) throw new Error(`evals/manual/${client}.md exists already. Delete it first to start a fresh sheet.`);
  mkdirSync(MANUAL, { recursive: true });
  const sections = suite.cases.map((c) => {
    const f = "`".repeat(Math.max(3, ...[...c.prompt.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return [
      `### ${c.id} (${c.persona})`,
      "",
      `${f}text`,
      c.prompt,
      f,
      "",
      "- Chose: ",
      "- Arguments: ",
      ...(c.expect.widget ? ["- Widget shown: "] : []),
      "- Notes: ",
      "",
    ].join("\n");
  });
  writeFileSync(
    file,
    [
      `# Tool-choice eval, run by hand in ${label}`,
      "",
      `Made by \`npm run evals -- --sheet ${client}\`. Fill it in, then run \`npm run evals -- --score\` to grade it into evals/RESULTS.md.`,
      "",
      "## How to run it",
      "",
      `1. In ${label}, connect only the server under test (your step 21 Stockroom Inventory connector, production). Turn off every other Stockroom connector (steps 13 to 20) and other connectors for these chats: the same tool names on two servers would muddle the result.`,
      "2. If the client lets you, set the connector's tools to ask for approval before they run, so you see each call before it happens.",
      `3. For each case, start a **new chat**, paste the prompt exactly, and send it. Today's date in the prompts is ${suite.today}.`,
      "4. Fill in the lines under the case:",
      "   - **Chose:** the tool names the model called, comma-separated (e.g. `list_stock`). Write `asked` if it asked you a question first, or `none` if it answered without a tool.",
      '   - **Arguments:** optional. The arguments of the main call as JSON, copied from the approval card or the tool-call details (e.g. `{"low_only": true}`). Leave blank if you can\'t see them; the arguments then aren\'t graded.',
      "   - **Widget shown:** `yes` or `no`: did the interactive widget appear?",
      "   - **Notes:** anything odd (wrong company, an error, a slow answer).",
      "5. Read-only tools can run. For a tool that changes data (record_stock_movement, create_purchase_order, receive_delivery, approve_purchase_order, cancel_purchase_order, set_supplier_price, import_csv, add_ and update_ tools, invite_member ...), record the choice and then **deny** the call or cancel its confirmation, so nothing is written. Where the screen would open only after the write, write the widget line as `no (denied)`.",
      "6. The staff cases (s01 to s12) test what the model chooses, which doesn't depend on your role, so one manager account can run all 25. For s12, if you also run it from a staff account, note whether the server's refusal reached you.",
      "7. m12, the weekly review: in a client that supports Skills over MCP, the model may read the weekly-reorder-review skill before calling a tool. Write the first tool it then calls under Chose, and `skill read` under Notes.",
      "",
      "You don't need to do all 25 at once: unfilled cases are skipped when scoring.",
      "",
      "## Cases",
      "",
      ...sections,
    ].join("\n"),
  );
  console.log(`Wrote evals/manual/${client}.md (${suite.cases.length} cases).`);
}

interface ManualAnswer {
  chose: string;
  calls: string[];
  args: unknown;
  argsError: boolean;
  widget: string;
  notes: string;
}

function readSheet(file: string): Map<string, ManualAnswer> {
  const answers = new Map<string, ManualAnswer>();
  for (const chunk of readFileSync(file, "utf8").split(/^### /m).slice(1)) {
    const id = chunk.split(/\s/)[0]!;
    const field = (name: string) => (chunk.match(new RegExp(`^- ${name}:[ \\t]*(.*)$`, "mi"))?.[1] ?? "").replace(/`/g, "").trim();
    const chose = field("Chose");
    if (!chose) continue; // not run yet
    const raw = field("Arguments");
    let args: unknown;
    let argsError = false;
    if (raw) {
      try {
        args = JSON.parse(raw);
      } catch {
        argsError = true;
      }
    }
    const calls = /^(none|asked)$/i.test(chose) ? [] : chose.split(/[,\s]+/).filter(Boolean);
    answers.set(id, { chose, calls, args, argsError, widget: field("Widget shown"), notes: field("Notes") });
  }
  return answers;
}

function manualSections(): string[] {
  if (!existsSync(MANUAL)) return [];
  const out: string[] = [];
  for (const name of readdirSync(MANUAL).filter((f) => f.endsWith(".md")).sort()) {
    const client = name.replace(/\.md$/, "");
    const answers = readSheet(join(MANUAL, name));
    if (answers.size === 0) continue; // a sheet not started yet
    const rows: string[] = [];
    const confusions: string[] = [];
    let passed = 0;
    let widgetsExpected = 0;
    let widgetsShown = 0;
    for (const c of suite.cases) {
      const a = answers.get(c.id);
      if (!a) continue;
      // Grade like part 1; recorded arguments go with every call.
      const g = gradeChoice(c, a.calls.map((n) => ({ name: n, input: a.args ?? {} })), []);
      // "none" means it answered without the tool (e.g. "I can't do that"),
      // which isn't asking first: wrong wherever a tool was expected.
      if (/^none$/i.test(a.chose) && c.expect.tools.length > 0) Object.assign(g, { pass: false, tool: false, args: false });
      const argsGrade = a.args === undefined || !g.tool ? null : g.args;
      const pass = g.tool && argsGrade !== false;
      if (pass) passed++;
      let widgetCell = "–";
      if (c.expect.widget) {
        widgetsExpected++;
        const shown = /^y/i.test(a.widget);
        if (shown) widgetsShown++;
        widgetCell = a.widget ? `${widgetName(c.expect.widget)} ${ok(Number(shown))}` : `${widgetName(c.expect.widget)} ?`;
      }
      const expected = c.expect.tools.length ? c.expect.tools.join(" / ") : "no tool";
      const argsCell = a.argsError ? "bad JSON" : argsGrade === null ? "–" : ok(Number(argsGrade));
      rows.push(`| ${c.id} | ${c.persona} | ${expected} | ${short(a.chose, 40)} | ${ok(Number(g.tool))} | ${argsCell} | ${widgetCell} | ${short(a.notes, 60)} |`);
      if (!g.tool) confusions.push(`- **${c.id}** (${c.group}): expected ${expected}, chose ${a.chose}`);
    }
    out.push(
      `## Manual pass: ${CLIENTS[client] ?? client}`,
      "",
      `**${passed} of ${answers.size} recorded cases passed** (${suite.cases.length - answers.size} not run yet). Widgets shown: ${widgetsShown} of ${widgetsExpected} expected. From \`evals/manual/${name}\`.`,
      "",
      "| Case | Who | Expected | Chose | Tool | Args | Widget | Notes |",
      "|---|---|---|---|---|---|---|---|",
      ...rows,
      "",
      "### Confusions",
      "",
      ...(confusions.length ? confusions : ["None among the recorded cases."]),
      "",
    );
  }
  return out;
}

// --- Signing in, the way a client does -----------------------------------------------------------

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy .env.evals.example to .env.evals and fill it in.`);
  return value;
}

// A tiny browser for the OAuth pages: keeps cookies, sends the server's own
// Origin (Better Auth refuses cross-site POSTs) and reads JSON replies.
function browser(server: string) {
  const cookies = new Map<string, string>();
  return async (path: string, init: { json?: unknown; form?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { origin: server, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    const res = await fetch(new URL(path, server), { method: body ? "POST" : "GET", headers, body, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
    const text = await res.text();
    // The endpoints answer different shapes; each caller reads the one field it needs.
    let data: { url?: string; client_id?: string; access_token?: string; message?: string } = {};
    try {
      data = JSON.parse(text);
    } catch {}
    if (!res.ok && res.status !== 302) throw new Error(`${path} -> ${res.status}: ${text.slice(0, 200)}`);
    return { data, location: res.headers.get("location") };
  };
}

// Connects like Claude or ChatGPT: registers a client, signs in (or, with
// signUp, creates the account), consents, and swaps the code for a token.
// Only stockroom:read is asked for, so nothing this script does can write.
async function connect(server: string, signUp = false): Promise<string> {
  const call = browser(server);
  const redirectUri = "http://127.0.0.1:9/callback";
  const b64url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as Uint8Array).toString("base64url");
  const { data: reg } = await call("/api/auth/oauth2/register", {
    json: {
      application_type: "native",
      client_name: "Stockroom tool-choice evals",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
  });
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = await call(
    "/api/auth/oauth2/authorize?" +
      new URLSearchParams({
        response_type: "code",
        client_id: reg.client_id!,
        redirect_uri: redirectUri,
        scope: `openid ${SCOPE.read}`,
        state: "evals",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${server}/mcp`,
      }),
  );
  const query = (url: string) => new URL(url, server).search.slice(1);
  let next = authorize.location ?? authorize.data.url!;
  const credentials = { email: env("EVAL_EMAIL"), password: env("EVAL_PASSWORD") };
  next = (await call(signUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", {
    json: { ...credentials, ...(signUp ? { name: "Eval Bot" } : {}), oauth_query: query(next) },
  })).data.url!;
  for (let step = 0; step < 4 && !new URL(next, server).searchParams.has("code"); step++) {
    const path = new URL(next, server).pathname;
    if (path === "/choose-company") throw new Error("The eval account belongs to more than one company. Give it exactly one, so every run reads the same data.");
    if (path !== "/consent") throw new Error(`Unexpected page in the sign-in flow: ${path}`);
    next = (await call("/api/auth/oauth2/consent", { json: { accept: true, oauth_query: query(next) } })).data.url!;
  }
  const code = new URL(next, server).searchParams.get("code");
  if (!code) throw new Error("The sign-in flow ended without an authorization code.");
  const { data: token } = await call("/api/auth/oauth2/token", {
    form: { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: reg.client_id!, code_verifier: verifier, resource: `${server}/mcp` },
  });
  return token.access_token!;
}

// --- The server's tool list ----------------------------------------------------------------------

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

async function listTools(server: string, token: string): Promise<ListedTool[]> {
  const res = await fetch(`${server}/mcp`, {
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
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const text = await res.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  const reply = JSON.parse(json ?? "{}") as { result?: { tools: ListedTool[] }; error?: { message: string } };
  if (!reply.result) throw new Error(`tools/list failed (${res.status}): ${reply.error?.message ?? text.slice(0, 200)}`);
  return reply.result.tools;
}

// Hosts don't show the model a tool that only a widget may call (MCP Apps:
// visibility ["app"]), so neither does this.
const visibleToModel = (t: ListedTool) => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes("model");
const widgetOf = (tools: ListedTool[], name: string | undefined) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri ?? null;

function systemPrompt(): string {
  return `The Stockroom connector is connected to this chat: its tools work with the user's company's stock, suppliers and purchase orders. Today's date is ${suite.today}.`;
}

// --- Grading -----------------------------------------------------------------------------------

// Whether the model's arguments carry everything expected. Strings match if
// the model's value contains the expected text (ignoring case); numbers,
// booleans and enums exactly; each expected list item must match some item.
function argsMatch(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "string") return typeof actual === "string" && actual.toLowerCase().includes(expected.toLowerCase());
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((e) => actual.some((a) => argsMatch(e, a)));
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    return Object.entries(expected).every(([k, v]) => argsMatch(v, (actual as Record<string, unknown>)[k]));
  }
  return expected === actual;
}

// Tools that change nothing. Not the same as the read scope: listing members
// is read-only but needs the admin scope (src/scopes.ts).
const readOnly = (name: string) => TOOL_SCOPES[name] === SCOPE.read || name === "list_company_members";

interface Call {
  name: string;
  input: unknown;
}

function gradeChoice(c: Case, calls: Call[], tools: ListedTool[]) {
  const expected = c.expect.tools;
  if (expected.length === 0) {
    const pass = calls.length === 0;
    return { pass, tool: pass, args: pass, outcome: calls.length ? "called" : "no_tool", chosen: calls.map((x) => x.name), widget: null as string | null };
  }
  const hit = calls.find((x) => expected.includes(x.name));
  // Extra reads around the right tool are fine (gathering numbers for a
  // report, checking the currency); an extra tool that writes is not.
  const stray = calls.filter((x) => !expected.includes(x.name) && !TOLERATED.has(x.name) && !(hit && readOnly(x.name)));
  // Where the tool should confirm first, looking things up with read-only
  // tools and then stopping (e.g. "Jordan isn't a member") counts as asking.
  const onlyReads = calls.every((x) => readOnly(x.name));
  if (calls.length === 0 || (!hit && stray.length === 0) || (!hit && onlyReads && c.expect.confirm_first_ok)) {
    // No tool (or only get_company_settings): right only where the tool says
    // to confirm with the user first.
    const asked = Boolean(c.expect.confirm_first_ok);
    return { pass: asked, tool: asked, args: asked, outcome: "asked_or_answered", chosen: calls.map((x) => x.name), widget: null };
  }
  const tool = Boolean(hit) && stray.length === 0;
  const args = Boolean(hit) && argsMatch(c.expect.args, hit!.input);
  return { pass: tool && args, tool, args, outcome: "called", chosen: calls.map((x) => x.name), widget: widgetOf(tools, (hit ?? stray[0])?.name) };
}

// --- Running cases -----------------------------------------------------------------------------

const client = new Anthropic({ maxRetries: 4 });

interface Row {
  prompt_id: string;
  prompt: string;
  tags: string[];
  part: "choice" | "connector";
  status: "ok" | "truncated" | "refusal";
  stop_reason: string | null;
  model: string;
  usage: Anthropic.Usage | Anthropic.Beta.BetaUsage;
  latency_s: number;
  tool_calls: number;
  grade: Record<string, number>;
  meta: Record<string, unknown>;
}

// Calls `work` for each case, a few at a time, with a hard time limit on each.
async function pool<T>(items: T[], limit: number, ceilingS: number, work: (item: T) => Promise<void>, onError: (item: T, err: unknown) => void) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            work(item),
            new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`timeout after ${ceilingS} s`)), ceilingS * 1000))),
          ]);
        } catch (err) {
          onError(item, err);
        } finally {
          clearTimeout(timer);
        }
      }
    }),
  );
}

function newRunDir(part: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dir = join(EVALS, "runs", `${stamp}-${part}`);
  mkdirSync(join(dir, "traces"), { recursive: true });
  return dir;
}

function errorClass(err: unknown): string {
  if (err instanceof Anthropic.RateLimitError) return "rate_limited";
  if (err instanceof Anthropic.APIError) return `api_${err.status ?? "error"}`;
  if (err instanceof Error && err.message.startsWith("timeout")) return "timeout";
  if (err instanceof Error && err.message.startsWith("served model")) return "model_mismatch";
  return "harness";
}

function recorder(dir: string) {
  return {
    row: (r: Row) => appendFileSync(join(dir, "results.jsonl"), JSON.stringify(r) + "\n"),
    error: (id: string, err: unknown) => {
      appendFileSync(join(dir, "errors.jsonl"), JSON.stringify({ prompt_id: id, class: errorClass(err), message: String((err as Error)?.message ?? err) }) + "\n");
      console.log(`  ! ${id}: ${errorClass(err)} (${String((err as Error)?.message ?? err).slice(0, 120)})`);
    },
    trace: (id: string, turns: unknown[]) => writeFileSync(join(dir, "traces", `${id}_rep0.json`), JSON.stringify(turns, null, 2)),
  };
}

function checkModel(served: string) {
  // The API may answer with a dated snapshot of the alias; anything else is a
  // different model and would make the numbers meaningless.
  if (served !== MODEL && !served.startsWith(`${MODEL}-`)) throw new Error(`served model ${served}, asked for ${MODEL}`);
}

const statusOf = (stop: string | null): Row["status"] => (stop === "max_tokens" ? "truncated" : stop === "refusal" ? "refusal" : "ok");

async function runChoice(server: string, token: string, listed: ListedTool[]): Promise<string> {
  const dir = newRunDir("choice");
  const rec = recorder(dir);
  const visible = listed.filter(visibleToModel);
  const tools: Anthropic.Tool[] = visible.map((t) => {
    const { $schema: _ignored, ...schema } = t.inputSchema as { $schema?: string };
    return { name: t.name, description: t.description ?? "", input_schema: schema as Anthropic.Tool.InputSchema };
  });
  // The tool list is the same for every case: cache it once.
  tools[tools.length - 1]!.cache_control = { type: "ephemeral" };
  writeFileSync(join(dir, "tools.json"), JSON.stringify(visible, null, 2));
  console.log(`Part 1, choice only: ${cases.length} case(s), ${tools.length} tools shown to ${MODEL}.`);

  await pool(
    cases,
    CONCURRENCY,
    180,
    async (c) => {
      const started = Date.now();
      const response = await client.messages.create({
        model: MODEL,
        max_tokens: 16000,
        system: systemPrompt(),
        tools,
        messages: [{ role: "user", content: c.prompt }],
      });
      checkModel(response.model);
      const calls: Call[] = response.content.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input }));
      const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
      const g = gradeChoice(c, calls, listed);
      const status = statusOf(response.stop_reason);
      rec.row({
        prompt_id: c.id,
        prompt: c.prompt,
        tags: [c.group, c.persona],
        part: "choice",
        status,
        stop_reason: response.stop_reason,
        model: response.model,
        usage: response.usage,
        latency_s: (Date.now() - started) / 1000,
        tool_calls: calls.length,
        grade: { pass: Number(g.pass && status === "ok"), tool: Number(g.tool), args: Number(g.args) },
        meta: { expected: c.expect, chosen: g.chosen, outcome: g.outcome, widget: g.widget, calls, reply: text.slice(0, 500) },
      });
      rec.trace(c.id, [
        { role: "system", content: systemPrompt() },
        { role: "user", content: c.prompt },
        ...calls.map((x) => ({ role: "tool_call", name: x.name, content: JSON.stringify(x.input, null, 2) })),
        ...(text ? [{ role: "assistant", content: text }] : []),
      ]);
      console.log(`  ${g.pass ? "pass" : "FAIL"} ${c.id}: ${g.chosen.join(", ") || "(no tool)"}`);
    },
    (c, err) => rec.error(c.id, err),
  );
  return dir;
}

async function runConnector(server: string, token: string, listed: ListedTool[]): Promise<string> {
  const dir = newRunDir("connector");
  const rec = recorder(dir);
  // Only tools a read-only token may call, and only those the model sees.
  const readTools = listed.filter((t) => visibleToModel(t) && TOOL_SCOPES[t.name] === SCOPE.read).map((t) => t.name);
  const live = cases.filter((c) => c.connector);
  console.log(`Part 2, connector: ${live.length} case(s), ${readTools.length} read-only tools enabled, read-only token.`);

  await pool(
    live,
    CONCURRENCY,
    300,
    async (c) => {
      const started = Date.now();
      const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: c.prompt }];
      const request = {
        model: MODEL,
        max_tokens: 16000,
        betas: [MCP_BETA],
        system: systemPrompt(),
        mcp_servers: [{ type: "url" as const, url: `${server}/mcp`, name: "stockroom", authorization_token: token }],
        tools: [
          {
            type: "mcp_toolset" as const,
            mcp_server_name: "stockroom",
            default_config: { enabled: false },
            configs: Object.fromEntries(readTools.map((n) => [n, { enabled: true }])),
          },
        ],
      };
      let response = await client.beta.messages.create({ ...request, messages });
      const blocks: Anthropic.Beta.BetaContentBlock[] = [...response.content];
      const usage = { ...response.usage };
      // A long turn can pause; send it back to let it finish.
      for (let i = 0; i < 4 && response.stop_reason === "pause_turn"; i++) {
        messages.push({ role: "assistant", content: response.content });
        response = await client.beta.messages.create({ ...request, messages });
        blocks.push(...response.content);
        usage.input_tokens += response.usage.input_tokens;
        usage.output_tokens += response.usage.output_tokens;
        usage.cache_read_input_tokens = (usage.cache_read_input_tokens ?? 0) + (response.usage.cache_read_input_tokens ?? 0);
        usage.cache_creation_input_tokens = (usage.cache_creation_input_tokens ?? 0) + (response.usage.cache_creation_input_tokens ?? 0);
      }
      checkModel(response.model);
      const uses = blocks.flatMap((b) => (b.type === "mcp_tool_use" ? [b] : []));
      const results = blocks.flatMap((b) => (b.type === "mcp_tool_result" ? [b] : []));
      const resultText = (r: Anthropic.Beta.BetaMCPToolResultBlock) => (typeof r.content === "string" ? r.content : r.content.map((t) => t.text).join("\n"));
      const answer = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
      const called = uses.map((u) => u.name);
      const hit = c.expect.tools.some((t) => called.includes(t));
      const serverFailed = results.some((r) => r.is_error && /temporary server problem/i.test(resultText(r)));
      const status = statusOf(response.stop_reason);
      const pass = hit && !serverFailed && answer.length > 0 && status === "ok";
      rec.row({
        prompt_id: c.id,
        prompt: c.prompt,
        tags: [c.group, c.persona],
        part: "connector",
        status,
        stop_reason: response.stop_reason,
        model: response.model,
        usage,
        latency_s: (Date.now() - started) / 1000,
        tool_calls: uses.length,
        grade: { pass: Number(pass), tool: Number(hit), no_server_error: Number(!serverFailed) },
        meta: { expected: c.expect.tools, called, tool_errors: results.filter((r) => r.is_error).map(resultText), answer: answer.slice(0, 800) },
      });
      rec.trace(c.id, [
        { role: "system", content: systemPrompt() },
        { role: "user", content: c.prompt },
        ...blocks.flatMap((b) =>
          b.type === "mcp_tool_use"
            ? [{ role: "tool_call", name: b.name, content: JSON.stringify(b.input, null, 2) }]
            : b.type === "mcp_tool_result"
              ? [{ role: "tool_result", content: resultText(b).slice(0, 4000) }]
              : b.type === "text"
                ? [{ role: "assistant", content: b.text }]
                : [],
        ),
      ]);
      console.log(`  ${pass ? "pass" : "FAIL"} ${c.id}: ${called.join(", ") || "(no tool)"}${serverFailed ? " [server error]" : ""}`);
    },
    (c, err) => rec.error(c.id, err),
  );
  return dir;
}

// --- The results table ---------------------------------------------------------------------------

function readRows(dir: string): Row[] {
  const file = join(dir, "results.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row) : [];
}
function readErrors(dir: string): { prompt_id: string; class: string }[] {
  const file = join(dir, "errors.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function costOf(rows: Row[]): number {
  return rows.reduce((sum, r) => {
    const p = PRICES[r.model.replace(/-\d{8}$/, "")] ?? PRICES[MODEL]!;
    const u = r.usage;
    return sum + (u.input_tokens * p.in + u.output_tokens * p.out + (u.cache_creation_input_tokens ?? 0) * p.in * 1.25 + (u.cache_read_input_tokens ?? 0) * p.in * 0.1) / 1e6;
  }, 0);
}

// The latest run directory for a part, or null.
function latest(part: string): string | null {
  const root = join(EVALS, "runs");
  if (!existsSync(root)) return null;
  const dirs = readdirSync(root).filter((d) => d.endsWith(`-${part}`)).sort();
  return dirs.length ? join(root, dirs.at(-1)!) : null;
}

const short = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s).replace(/\n/g, " ").replace(/\|/g, "\\|");
const ok = (n: number | undefined) => (n ? "✅" : "❌");
const widgetName = (uri: unknown) => (typeof uri === "string" ? uri.replace("ui://stockroom/", "").replace(".html", "") : "–");

function writeResults(): void {
  const parts: string[] = [
    "# Tool-choice eval results",
    "",
    "Written by `npm run evals` (or `-- --score`) from the latest automated run of each part (evals/runs/, git-ignored) and the hand-run sheets in evals/manual/. Review this file and commit it.",
    "",
    ...manualSections(),
  ];
  const choiceDir = latest("choice");
  if (choiceDir) {
    const rows = readRows(choiceDir).sort((a, b) => a.prompt_id.localeCompare(b.prompt_id));
    const errors = readErrors(choiceDir).filter((e) => !rows.some((r) => r.prompt_id === e.prompt_id));
    const passed = rows.filter((r) => r.grade.pass).length;
    parts.push(
      `## Part 1: choice only (${rows[0]?.model ?? MODEL})`,
      "",
      `**${passed} of ${rows.length} passed** (tool right: ${rows.filter((r) => r.grade.tool).length}, arguments right: ${rows.filter((r) => r.grade.args).length})${errors.length ? `; ${errors.length} case(s) didn't run: ${errors.map((e) => `${e.prompt_id} (${e.class})`).join(", ")}` : ""}. Cost: $${costOf(rows).toFixed(2)}. Run: \`${choiceDir.slice(ROOT.length + 1).replace(/\\/g, "/")}\`.`,
      "",
      "| Case | Who | Prompt | Expected | Chose | Tool | Args | Widget (expected → would open) |",
      "|---|---|---|---|---|---|---|---|",
      ...rows.map((r) => {
        const m = r.meta as { expected: Case["expect"]; chosen: string[]; outcome: string; widget: string | null };
        const expected = m.expected.tools.length ? m.expected.tools.join(" / ") : "no tool";
        const chose = m.chosen.length ? m.chosen.join(", ") : m.outcome === "no_tool" ? "no tool" : "asked / answered";
        return `| ${r.prompt_id} | ${r.tags[1]} | ${short(r.prompt)} | ${expected} | ${chose} | ${ok(r.grade.tool)} | ${ok(r.grade.args)} | ${widgetName(m.expected.widget)} → ${widgetName(m.widget)} |`;
      }),
      "",
    );
    // Confusions: what was chosen instead of what was expected.
    const confusions = rows
      .filter((r) => !r.grade.tool)
      .map((r) => {
        const m = r.meta as { expected: Case["expect"]; chosen: string[] };
        return `- **${r.prompt_id}** (${r.tags[0]}): expected ${m.expected.tools.join(" / ") || "no tool"}, chose ${m.chosen.join(", ") || "no tool"}`;
      });
    parts.push("### Confusions", "", ...(confusions.length ? confusions : ["None in this run."]), "");
    const byGroup = new Map<string, Row[]>();
    for (const r of rows) byGroup.set(r.tags[0]!, [...(byGroup.get(r.tags[0]!) ?? []), r]);
    parts.push("### By group of similar tools", "", "| Group | Passed |", "|---|---|", ...[...byGroup].map(([g, rs]) => `| ${g} | ${rs.filter((r) => r.grade.pass).length} / ${rs.length} |`), "");
  }
  const connectorDir = latest("connector");
  if (connectorDir) {
    const rows = readRows(connectorDir).sort((a, b) => a.prompt_id.localeCompare(b.prompt_id));
    const errors = readErrors(connectorDir).filter((e) => !rows.some((r) => r.prompt_id === e.prompt_id));
    parts.push(
      `## Part 2: live through the MCP connector (${rows[0]?.model ?? MODEL}, read-only)`,
      "",
      `**${rows.filter((r) => r.grade.pass).length} of ${rows.length} passed**${errors.length ? `; ${errors.length} didn't run: ${errors.map((e) => `${e.prompt_id} (${e.class})`).join(", ")}` : ""}. Cost: $${costOf(rows).toFixed(2)}. Run: \`${connectorDir.slice(ROOT.length + 1).replace(/\\/g, "/")}\`. No widgets here: check them in the hand-run sheets (evals/manual/).`,
      "",
      "| Case | Prompt | Expected | Called | Tool | No server error | Answer (start) |",
      "|---|---|---|---|---|---|---|",
      ...rows.map((r) => {
        const m = r.meta as { expected: string[]; called: string[]; answer: string };
        return `| ${r.prompt_id} | ${short(r.prompt, 50)} | ${m.expected.join(" / ")} | ${m.called.join(", ") || "no tool"} | ${ok(r.grade.tool)} | ${ok(r.grade.no_server_error)} | ${short(m.answer, 90)} |`;
      }),
      "",
    );
  }
  writeFileSync(join(EVALS, "RESULTS.md"), parts.join("\n"));
  console.log("Wrote evals/RESULTS.md.");
}

// --- Main ----------------------------------------------------------------------------------------

async function main(): Promise<void> {
  if (opt.list) return writePromptSheet();
  if (opt.sheet) return writeSheet(opt.sheet);
  if (opt.score) return writeResults();
  const server = env("EVAL_SERVER_URL").replace(/\/+$/, "");
  if (opt.setup) {
    await connect(server, true);
    console.log(`Created ${process.env.EVAL_EMAIL} on ${server}. Now give its company Harbor Hardware's sample inventory:\n  npm run db:seed -- --email ${process.env.EVAL_EMAIL} --sample harbor --remote --env production`);
    return;
  }
  const token = await connect(server);
  const listed = await listTools(server, token);
  const part = opt.part;
  if (part === "choice" || part === "all") await runChoice(server, token, listed);
  if (part === "connector" || part === "all") await runConnector(server, token, listed);
  writeResults();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
