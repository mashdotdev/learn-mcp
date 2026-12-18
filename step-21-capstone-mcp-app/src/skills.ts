// SKILLS OVER MCP (the Skills extra, NOTES.md section 6; step 10, book
// lessons 20.11 and 20.12).
//
// The server provides skills (packaged know-how) next to its tools, through
// the Skills over MCP extension (io.modelcontextprotocol/skills). The SDK
// ships the extension (@modelcontextprotocol/server/ext/skills), so this file
// writes no protocol handlers. SkillsExtension.attach(server):
//   - declares the extension in the server's capabilities (server/discover);
//   - answers skills/list (paginated) and skills/get (an unknown URI is the
//     spec's -32602 "No skill is served at ...");
//   - registers a skill://{+path} resource template, so the files are read
//     with the ordinary resources/read;
//   - drops any entry that breaks the spec's rules (name must match the last
//     path segment, frontmatter must match SKILL.md, digests well formed);
//   - adds ttlMs and cacheScope to every result.
// skillEntry() builds an entry from a skill's files: the frontmatter, and a
// sha256 digest and size for every file, which the client checks each read
// against and binds the user's approval to.
//
// Two skills:
//   - weekly-reorder-review, the same for every company: the procedure a
//     manager follows every week (src/skills/weekly-reorder-review/).
//   - company-playbook, built per company from its row in Neon
//     (src/playbook.ts): its weekly budget, reorder rules and approvers.
//
// What the SDK can't decide, and this file does:
//   - WHICH skills each caller may see. The source below is built per request
//     from the tenant context (src/tenant.ts), so the company-playbook skill
//     is listed, got and read only for the caller's own company. No skill URI
//     carries a company ID: the company comes from the token.
//   - THE CACHE SCOPE. "private": a skill list that depends on the caller must
//     never be kept by a shared cache and handed to another company. There is
//     one cache hint per extension, so the shared skill is private too, which
//     costs nothing.
//   - WHAT IS SERVED BYTE FOR BYTE. A source's read() is passed straight
//     through, so it must return exactly the text its entry's digests were
//     computed from, or the client rejects the file.
//
// Clients that don't support the extension yet get the same text from the
// read-only tool get_reorder_review_guide (src/index.ts), built from
// reviewGuideFor() below, so the review works everywhere.
//
// Skills live in src/skills/<name>/, versioned in git next to the tools they
// use, and are bundled into the Worker as text (the Text rule in
// wrangler.jsonc). Changing a file changes its digest, and the client then
// asks the user to approve the skill again: the spec has no version field.
import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import reviewSkillMd from "./skills/weekly-reorder-review/SKILL.md";
import reviewTemplateMd from "./skills/weekly-reorder-review/references/review-template.md";
import { getPlaybook, type Playbook, renderPlaybook } from "./playbook";
import type { TenantContext } from "./tenant";

// Every skill this server serves starts with skill://stockroom/.
const PREFIX = "stockroom";
export const SKILL_URI_ROOT = `skill://${PREFIX}/`;

// How long a client may treat a list or a file as current before asking
// again. Short, so an edited playbook reaches clients within a minute.
export const SKILLS_CACHE_HINT = { cacheScope: "private", ttlMs: 60_000 } as const;

// A skill whose files are the same for every caller, bundled into the Worker.
interface StaticSkill {
  // The path under the prefix; its last segment is the skill's name.
  path: string;
  // Relative path in the skill folder -> the file's text.
  files: Record<string, string>;
}

const REVIEW_FILES = {
  "SKILL.md": reviewSkillMd,
  "references/review-template.md": reviewTemplateMd,
};

// The skills every company gets. Add one entry per folder in src/skills/.
const SHARED_SKILLS: StaticSkill[] = [{ path: `${PREFIX}/weekly-reorder-review`, files: REVIEW_FILES }];

export const WEEKLY_REORDER_REVIEW_URI = `${SKILL_URI_ROOT}weekly-reorder-review/SKILL.md`;
export const REVIEW_TEMPLATE_URI = `${SKILL_URI_ROOT}weekly-reorder-review/references/review-template.md`;
export const COMPANY_PLAYBOOK_URI = `${SKILL_URI_ROOT}company-playbook/SKILL.md`;

// A built skill: its entry (what skills/list and skills/get return) and its
// files by full URI (what resources/read returns).
interface BuiltSkill {
  entry: Skill;
  files: Map<string, string>;
}

async function build(path: string, files: Record<string, string>): Promise<BuiltSkill> {
  const entry = await skillEntry(path, files);
  const byUri = new Map(Object.entries(files).map(([file, text]) => [`skill://${path}/${file}`, text]));
  return { entry, files: byUri };
}

// The shared skills, built once per Worker isolate on first use. Safe to
// keep: they come from the bundle, hold nothing about a request, and are the
// same for every caller (book lesson 17.4 forbids keeping request data, not
// constants).
let shared: Promise<BuiltSkill[]> | undefined;
const sharedSkills = () => (shared ??= Promise.all(SHARED_SKILLS.map((s) => build(s.path, s.files))));

// The skills this caller may use: the shared ones, plus the company-playbook
// skill built from their own company's row in Neon, if a manager has set one.
// The company is ctx.orgId, from the verified token, never from the URI: the
// playbook's URI is the same for every company, and what it holds depends on
// who asks. Built on every call, so a change reaches the next request.
async function skillsFor(ctx: TenantContext): Promise<BuiltSkill[]> {
  const [shared, playbook] = await Promise.all([sharedSkills(), getPlaybook(ctx)]);
  if (!playbook) return shared;
  return [...shared, await build(`${PREFIX}/company-playbook`, { "SKILL.md": renderPlaybook(playbook) })];
}

// The skill source for one request. Every method asks skillsFor(ctx), so
// list, get and read always agree on what this caller may see.
function sourceFor(ctx: TenantContext): SkillSource {
  // One log line per skill request, like the tool_call lines, so `wrangler
  // tail` shows when a client lists, checks or actually loads a skill (a
  // read of its SKILL.md). Never the skill's text: only which file and who.
  const log = (method: string, extra: Record<string, unknown>) =>
    console.log(JSON.stringify({ event: "skill_request", method, orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, ...extra }));
  return {
    async list() {
      const skills = await skillsFor(ctx);
      log("skills/list", { skills: skills.map((s) => s.entry.frontmatter.name) });
      return { skills: skills.map((s) => s.entry) };
    },
    async get(uri) {
      const skills = await skillsFor(ctx);
      const entry = skills.find((s) => s.entry.uri === uri)?.entry;
      log("skills/get", { uri, found: entry !== undefined });
      return entry;
    },
    async read(uri) {
      for (const skill of await skillsFor(ctx)) {
        const text = skill.files.get(uri);
        if (text !== undefined) {
          log("resources/read", { uri, found: true });
          return { text, mimeType: "text/markdown" };
        }
      }
      log("resources/read", { uri, found: false });
      return undefined;
    },
    // Lists each SKILL.md in resources/list too, so a client without the
    // extension can still find and read the skills as plain resources.
    async listResources() {
      const skills = await skillsFor(ctx);
      return skills.map((s) => ({
        uri: s.entry.uri,
        name: s.entry.frontmatter.name,
        description: s.entry.frontmatter.description,
        mimeType: "text/markdown",
      }));
    },
  };
}

// Serves this caller's skills on a server built for their request. Called by
// createServer (src/index.ts) before the server connects.
export function registerSkills(server: McpServer, ctx: TenantContext): void {
  new SkillsExtension({ source: sourceFor(ctx), cacheHint: SKILLS_CACHE_HINT }).attach(server);
}

// The fallback for clients without the extension (get_reorder_review_guide):
// the same files the skills serve, byte for byte, plus this company's
// playbook if it has one. Built from the same functions, so the two can't
// drift apart.
export async function reviewGuideFor(ctx: TenantContext): Promise<{ procedure: string; template: string; playbook: Playbook | null; playbookText: string | null }> {
  const playbook = await getPlaybook(ctx);
  return { procedure: REVIEW_FILES["SKILL.md"], template: REVIEW_FILES["references/review-template.md"], playbook, playbookText: playbook ? renderPlaybook(playbook) : null };
}
