// npm run embed: loads one company's sales policies, one passage per rule,
// with their embeddings, and fills in the embeddings of product descriptions.
//
//   npm run embed -- --policies harbor    --email you@example.com --local
//   npm run embed -- --policies northline --org <organizationId>  --remote
//   ... add --embedder test to load test vectors without calling Workers AI
//
// --policies names a folder in policies/ (one document per .md file). The
// company is found as in db:seed (scripts/company-lookup.ts), and its data is
// written to the database its D1 tenants row names, so an enterprise
// company's policies land in its own Neon project.
//
// What it does, all in one transaction (a failure leaves everything as it was):
// 1. Splits each document into passages, one per numbered rule
//    (src/passages.ts), and embeds them all with bge-m3 (scripts/workers-ai.ts).
// 2. For each document: creates it, or bumps its version if the company has
//    it already, then replaces its passages with the new ones. A rule removed
//    from the file disappears; nothing old is left to be cited.
// 3. Embeds every product description that has no embedding, or one from a
//    different model, for this company and the demo company (whose vectors
//    db:seed copies to new companies).
//
// It connects as the owner, which bypasses row-level security, so EVERY
// statement names the company explicitly (org_id = $1). Embedding comes
// first, before the transaction opens, so no transaction waits on the network.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { DEMO_ORG } from "../src/demo-data.ts";
import { toVectorLiteral } from "../src/embeddings.ts";
import { splitIntoPassages, titleOf } from "../src/passages.ts";
import { argValue, companyDatabase, findCompany, whereFromArgs } from "./company-lookup.ts";
import { embedderFromArgs, embedTexts, modelOf } from "./workers-ai.ts";

const POLICIES = join(import.meta.dirname, "..", "policies");
const SET = /^[a-z0-9-]{1,40}$/;

interface Document {
  slug: string;
  title: string;
  passages: { line: number; content: string; embedding: number[] }[];
}

function readPolicySet(set: string): { slug: string; title: string; text: string }[] {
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

async function main(): Promise<void> {
  const set = argValue("--policies");
  if (!set || !SET.test(set)) throw new Error("Pass --policies <set>, a folder in policies/ (harbor or northline).");
  const embedder = embedderFromArgs();
  const model = modelOf(embedder);
  const where = whereFromArgs();
  const company = findCompany(where);
  if (company.id === DEMO_ORG) throw new Error("The demo company has no policies of its own; pick your company.");
  const { target, url, host } = companyDatabase(company, where);

  // 1. Split and embed, before touching the database.
  const sources = readPolicySet(set);
  const split = sources.map((s) => {
    try {
      return { ...s, rules: splitIntoPassages(s.text) };
    } catch (err) {
      throw new Error(`policies/${set}/${s.slug}.md: ${(err as Error).message}`);
    }
  });
  const texts = split.flatMap((d) => d.rules.map((r) => r.content));
  console.log(`Embedding ${texts.length} rules from ${split.length} documents in policies/${set}/ with ${model}...`);
  const vectors = await embedTexts(texts, embedder);
  let next = 0;
  const documents: Document[] = split.map((d) => ({
    slug: d.slug,
    title: d.title,
    passages: d.rules.map((r) => ({ ...r, embedding: vectors[next++]! })),
  }));

  console.log(`Loading them into "${company.name}" (${company.id}, ${target.tier}: ${target.binding}) on ${host}`);
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    // Products needing an embedding, read before the transaction so the
    // embedding call (network) happens outside it.
    const orgs = [company.id, DEMO_ORG];
    const { rows: products } = await client.query<{ org_id: string; product_id: number; description: string }>(
      `SELECT org_id, product_id, description FROM products
       WHERE org_id = ANY($1::text[]) AND description IS NOT NULL
         AND (description_embedding IS NULL OR description_embedding_model IS DISTINCT FROM $2)`,
      [orgs, model],
    );
    const productVectors = await embedTexts(products.map((p) => p.description), embedder);

    await client.query("BEGIN");
    for (const doc of documents) {
      // Create the document, or bump its version: (org_id, slug) is unique.
      const { rows } = await client.query<{ document_id: number; version: number }>(
        `INSERT INTO policy_documents (org_id, slug, title, loaded_by) VALUES ($1, $2, $3, 'embed-script')
         ON CONFLICT (org_id, slug) DO UPDATE
           SET title = EXCLUDED.title, version = policy_documents.version + 1,
               loaded_at = now(), loaded_by = EXCLUDED.loaded_by
         RETURNING document_id, version`,
        [company.id, doc.slug, doc.title],
      );
      const { document_id, version } = rows[0]!;
      // Replace, never merge: the old rules go, the new ones come in.
      await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [company.id, document_id]);
      for (const p of doc.passages) {
        await client.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           VALUES ($1, $2, $3, $4, $5::vector, $6)`,
          [company.id, document_id, p.line, p.content, toVectorLiteral(p.embedding), model],
        );
      }
      console.log(`  ${doc.slug.padEnd(14)} v${version}, ${doc.passages.length} passages  (${doc.title})`);
    }
    for (const [i, p] of products.entries()) {
      await client.query(
        `UPDATE products SET description_embedding = $3::vector, description_embedding_model = $4
         WHERE org_id = $1 AND product_id = $2`,
        [p.org_id, p.product_id, toVectorLiteral(productVectors[i]!), model],
      );
    }
    console.log(`  products       ${products.length} description(s) embedded`);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
  console.log("Done.");
}

main().catch((err: unknown) => {
  console.error(`Embed stopped. ${(err as Error).message}`);
  process.exitCode = 1;
});
