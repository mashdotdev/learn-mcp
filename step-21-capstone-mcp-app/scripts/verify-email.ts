// Marks one account's email address as verified, so its owner can accept an
// invitation sent to that address (see TENANCY.md, "Invitations").
//
//   npm run auth:verify-email -- sam@example.com            local D1 (wrangler dev)
//   npm run auth:verify-email -- sam@example.com --remote   the staging D1
//   npm run auth:verify-email -- sam@example.com --remote --env production
//                                                           the production D1
//
// Why this exists: this server sends no email, so it can't verify an address
// itself, and Better Auth only lets a verified address accept an invitation
// (otherwise anyone could sign up as someone else's address and take the
// invitation meant for them). Until the server sends verification emails or
// staff sign in through their company's own identity provider (SSO), a person
// who runs the server verifies the address by hand.
//
// RUN IT ONLY AFTER CHECKING, OUTSIDE STOCKROOM, THAT THE PERSON REALLY OWNS
// THE ADDRESS (for example, they replied from it). This script is the proof of
// ownership the server can't do; running it on someone's word alone undoes
// the protection.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { scriptTarget } from "./tenant-databases.ts";

const ROOT = join(import.meta.dirname, "..");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

const email = process.argv.slice(2).find((a) => !a.startsWith("--"))?.trim().toLowerCase();
const target = process.argv.includes("--remote") ? "--remote" : "--local";

// wrangler d1 execute takes no query parameters, so the address is checked
// against a strict shape (no quotes, spaces or semicolons can get through)
// before it is put into the SQL.
if (!email || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) || email.length > 254) {
  console.error("Pass one plain email address, e.g. npm run auth:verify-email -- sam@example.com [--remote]");
  process.exit(1);
}

const out = execFileSync(
  process.execPath,
  [
    WRANGLER,
    "d1",
    "execute",
    ...scriptTarget(target).d1Args,
    "--json",
    "--command",
    `update "user" set "emailVerified" = 1, "updatedAt" = datetime('now') where lower("email") = '${email}'`,
  ],
  { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const changes = (JSON.parse(out) as { meta?: { changes?: number } }[])[0]?.meta?.changes ?? 0;
console.log(
  changes > 0
    ? `Verified ${email} (${scriptTarget(target).name} D1). They can now accept invitations sent to it.`
    : `No account uses ${email} (${scriptTarget(target).name} D1). They must create one first, on the invitation page.`,
);
