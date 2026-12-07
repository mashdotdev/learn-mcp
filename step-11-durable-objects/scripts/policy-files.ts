// Reads one policy set from policies/<set>/ (one document per .md file),
// for npm run embed and npm run eval:retrieval, so both see the same
// documents, titles and slugs.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { titleOf } from "../src/passages.ts";

const POLICIES = join(import.meta.dirname, "..", "policies");
export const POLICY_SET = /^[a-z0-9-]{1,40}$/;

export function readPolicySet(set: string): { slug: string; title: string; text: string }[] {
  if (!POLICY_SET.test(set)) throw new Error(`"${set}" isn't a policy set name (a folder in policies/).`);
  const dir = join(POLICIES, set);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    throw new Error(`No policy set "${set}" (looked in policies/${set}/).`);
  }
  if (files.length === 0) throw new Error(`policies/${set}/ has no .md documents.`);
  return files.map((file) => {
    const slug = file.replace(/\.md$/, "");
    const text = readFileSync(join(dir, file), "utf8");
    return { slug, title: titleOf(text) ?? slug, text };
  });
}
