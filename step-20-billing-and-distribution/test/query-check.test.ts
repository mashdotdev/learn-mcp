// THE QUERY CHECK (book lessons 19.9 and 19.12)
//
// Reads the server's own code (src/*.ts) and fails if a query could run
// without the company: outside forTenant, or without naming the company in
// its SQL. Row-level security already hides other companies' rows from such
// a query, so the data matrix can't see the mistake: nothing leaks, yet. This
// check catches it anyway, because the policy is the second guard, not the
// only one, and code that forgets the company is a bug waiting for the day a
// policy is wrong.
//
// It runs on the source as text (passed in by vitest.config.ts), so it needs
// no database.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const SOURCES = Object.entries(env.SOURCE_FILES);
// SQL keywords are written in capitals in this project, which is how SQL is
// told apart from prose such as a tool description saying "from customers".
const BUSINESS_TABLE_USE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:categories|customers|products|orders|order_items|company_settings|company_playbook|policy_documents|policy_passages|imports|import_rows|reports|event_outbox|company_plans|checkout_sessions|stripe_events)\b/;
// The company as a query parameter: `org_id = $1`, `p.org_id = $2::text`...
const COMPANY_PARAMETER = /\borg_id\s*=\s*\$\d/;
// INSERT ... VALUES names org_id as a column instead.
const INSERT_WITH_COMPANY = /INSERT\s+INTO\s+\w+\s*\(\s*org_id\b[^)]*\)\s*VALUES\s*\(\s*\$\d/i;

// Drops comments, so prose that mentions "FROM orders" isn't mistaken for SQL.
function withoutComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

// Every string literal: `templates` and "double-quoted" strings, where the
// SQL lives.
function stringLiterals(code: string): string[] {
  return withoutComments(code).match(/`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"/g) ?? [];
}

describe("query check", () => {
  it("has the server's source to read", () => {
    expect(SOURCES.map(([file]) => file)).toContain("db.ts");
    expect(SOURCES.length).toBeGreaterThan(5);
  });

  it("connects to Postgres in exactly one place, src/db.ts", () => {
    for (const [file, code] of SOURCES) {
      if (file === "db.ts") continue;
      const body = withoutComments(code);
      expect(body, `${file} imports pg`).not.toMatch(/from\s+["']pg["']/);
      expect(body, `${file} opens its own connection`).not.toMatch(/new\s+Client\s*\(/);
      expect(body, `${file} uses withDb, which sets no company`).not.toMatch(/\bwithDb\b/);
      // Only forTenant (and the Db type) may come from db.ts. Step 20 adds
      // forSharedRecords (forTenant aimed at the shared database, for the
      // billing tables) and forLookup (the Stripe webhook's one lookup as a
      // service identity), both in db.ts, both with their own transaction.
      for (const [, names] of body.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']\.\/db["']/g)) {
        const imported = names!.split(",").map((n) => n.replace(/\btype\b/, "").trim()).filter(Boolean);
        for (const name of imported) {
          expect(["forTenant", "forSharedRecords", "forLookup", "Db", "TenantContext"], `${file} imports ${name} from ./db`).toContain(name);
        }
      }
    }
    const db = withoutComments(env.SOURCE_FILES["db.ts"]!);
    // withDb exists only as forTenant's private helper.
    expect(db).not.toMatch(/export\s+(?:async\s+)?function\s+withDb/);
  });

  it("sets the company only in forTenant, as a parameter, for one transaction", () => {
    for (const [file, code] of SOURCES) {
      const calls = withoutComments(code).match(/set_config\('app\.tenant_id'[^)]*\)/g) ?? [];
      if (file === "db.ts") {
        expect(calls).toEqual(["set_config('app.tenant_id', $1, true)"]);
      } else {
        expect(calls, `${file} sets the company itself`).toEqual([]);
      }
    }
  });

  it("names the company in every query that touches a business table", () => {
    // Step 20: the Stripe webhook's two lookups (LOOKUPS in src/billing.ts)
    // are the exception, by design: they find which company a Checkout
    // session or a subscription belongs to, so there is no company to name
    // yet. They run only through forLookup, as the stockroom_billing role,
    // which sees at most the one row with that ID (migration 0020).
    const LOOKUPS = [
      '"SELECT org_id FROM checkout_sessions WHERE session_id = $1"',
      '"SELECT org_id FROM company_plans WHERE stripe_subscription_id = $1"',
    ];
    const offenders: string[] = [];
    for (const [file, code] of SOURCES) {
      for (const literal of stringLiterals(code)) {
        if (!BUSINESS_TABLE_USE.test(literal)) continue;
        if (file === "billing.ts" && LOOKUPS.includes(literal)) continue;
        if (COMPANY_PARAMETER.test(literal) || INSERT_WITH_COMPANY.test(literal)) continue;
        offenders.push(`${file}: ${literal.replace(/\s+/g, " ").slice(0, 120)}`);
      }
    }
    expect(offenders, "queries with no org_id = $n").toEqual([]);
  });

  // Step 7: the tenant router is the only code that knows where a company's
  // data lives. Tools pass their tenant context to forTenant and never look at
  // the tier or the database binding, so a tool can't treat an enterprise
  // company differently by mistake, and adding an enterprise database needs no
  // tool change.
  it("keeps the tier and the database binding out of tool code", () => {
    const ROUTING = ["db.ts", "tenant.ts", "members.ts"];
    for (const [file, code] of SOURCES) {
      if (ROUTING.includes(file)) continue;
      const body = withoutComments(code);
      expect(body, `${file} reads the tier`).not.toMatch(/\.tier\b|\btier\s*[:=]/);
      expect(body, `${file} reads the database binding`).not.toMatch(/\bdbBinding\b|\bdb_binding\b|HYPERDRIVE/);
    }
  });

  // Step 8: one way to embed. Every vector the server makes goes through
  // src/embed.ts, which checks it has 1,024 numbers and records its model, so
  // no tool can store or compare a vector from another model by mistake.
  it("embeds only through src/embed.ts", () => {
    for (const [file, code] of SOURCES) {
      if (file === "embed.ts") continue;
      expect(withoutComments(code), `${file} uses the AI binding`).not.toMatch(/\benv\.AI\b|\.AI\.run\b/);
    }
  });

  it("never reads the owner's connection string", () => {
    for (const [file, code] of SOURCES) {
      expect(withoutComments(code), file).not.toMatch(/DATABASE_URL/);
    }
  });
});
