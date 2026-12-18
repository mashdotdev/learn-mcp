// Finding a company in the auth database (D1), for the scripts that write a
// company's data as the database owner (npm run db:seed).
//
// The company lives in D1, so you sign up first:
// - --local reads `wrangler dev`'s local D1; the owner string (the staging
//   branch) comes from .dev.vars.
// - --remote reads a deployed Worker's D1 and that environment's owner
//   string: staging (.dev.vars) by default, production (.dev.vars.prod) with
//   --env production. See scriptTarget in tenant-databases.ts.
// The company must have a D1 tenants row, the same check the /mcp gate makes,
// so the script never writes data for a company the server won't serve.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { scriptTarget, TENANT_DATABASES } from "./tenant-databases.ts";

// Strict, because these values end up in a D1 command (wrangler d1 execute
// takes no query parameters). Anything else is refused before it gets there.
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type Where = "--remote" | "--local";

export interface Company {
  id: string;
  name: string;
  role?: string;
}

export function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

// --remote or --local, exactly one.
export function whereFromArgs(): Where {
  const remote = process.argv.includes("--remote");
  const local = process.argv.includes("--local");
  if (remote === local) {
    throw new Error("Say which auth database your account is in: --remote (deployed) or --local (wrangler dev).");
  }
  return remote ? "--remote" : "--local";
}

// Runs one SELECT on the auth database through Wrangler. Called as
// `node wrangler.js`, not `npx`, so no shell parses the SQL.
function queryD1<T>(sql: string, where: Where): T[] {
  const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
  const out = execFileSync(process.execPath, [wrangler, "d1", "execute", ...scriptTarget(where).d1Args, "--json", "--command", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(out) as { results: T[] }[];
  return parsed[0]?.results ?? [];
}

// The company named by --org <id>, or the one --email <address> belongs to.
// With several, lists them and asks for --org.
export function findCompany(where: Where): Company {
  const org = argValue("--org");
  const email = argValue("--email")?.toLowerCase();
  let company: Company;
  if (org) {
    if (!ORG_ID.test(org)) throw new Error(`"${org}" doesn't look like an organization ID.`);
    const found = queryD1<Company>(`SELECT id, name FROM organization WHERE id = '${org}'`, where);
    if (!found[0]) throw new Error(`No company with ID ${org} in the ${where.slice(2)} auth database.`);
    company = found[0];
  } else {
    if (!email || !EMAIL.test(email)) throw new Error("Pass --email <the email you signed up with>, or --org <organization ID>.");
    const companies = queryD1<Company>(
      `SELECT o.id, o.name, m.role FROM member m
         JOIN organization o ON o.id = m.organizationId
         JOIN "user" u ON u.id = m.userId
       WHERE lower(u.email) = '${email}'`,
      where,
    );
    if (companies.length === 0) {
      throw new Error(`${email} belongs to no company in the ${where.slice(2)} auth database. Sign up first, or check --remote / --local.`);
    }
    if (companies.length > 1) {
      const list = companies.map((c) => `  --org ${c.id}   ${c.name} (${c.role})`).join("\n");
      throw new Error(`${email} belongs to several companies. Run again with one of:\n${list}`);
    }
    company = companies[0]!;
  }
  // company.id passed ORG_ID's check, or came from D1 itself.
  const tenant = queryD1<{ db_binding: string }>(`SELECT db_binding FROM tenants WHERE org_id = '${company.id}'`, where);
  if (!tenant[0]) throw new Error(`"${company.name}" isn't set up on this server yet (no D1 tenants row). Sign in through the connector once first.`);
  return company;
}

// The owner's connection string for the environment (never printed: only
// its host is).
export function ownerDatabase(where: Where): { url: string; host: string } {
  const { varsFile } = scriptTarget(where);
  const vars = varsFile ? (existsSync(varsFile) ? parseEnv(readFileSync(varsFile, "utf8")) : {}) : process.env;
  const variable = TENANT_DATABASES[0]!.ownerUrlVar;
  const url = vars[variable];
  if (!url) throw new Error(`${variable} is not set in ${varsFile ?? ".dev.vars"}.`);
  return { url, host: new URL(url).host };
}
