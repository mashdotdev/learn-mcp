// npm run eval:products: search by words beside search by meaning, for
// find_products (book lesson 19.14). Ranks the demo catalogue three ways for
// each question in evals/products.json and reports which finds the expected
// product in the top 3:
//
// - meaning: the question's embedding against each product's description
//   embedding, as find_products does today;
// - words:   Postgres full-text search over the name and the description
//   (any of the question's words, ranked by ts_rank);
// - meaning at the threshold: what find_products returned before hybrid
//   search: the meaning list, minus anything under the model's threshold;
// - hybrid:  find_products today: both lists merged by its own
//   mergeProducts() (src/retrieval.ts), reciprocal rank fusion over the
//   products that pass the threshold or match by words.
//
//   npm run eval:products                     # bge-m3
//   npm run eval:products -- --embedder test
//
// It reads the demo company's products (name and description only) from your
// step-08-dev branch as the owner, in a read-only transaction, and names the
// company in every query. Embeddings are computed here, not read from Neon.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { DEMO_ORG } from "../src/demo-data.ts";
import { cosineSimilarity } from "../src/embeddings.ts";
import { mergeProducts, PRODUCT_CANDIDATES, type ProductMatch, thresholdsFor } from "../src/retrieval.ts";
import { closeEmbedder, embedderFromArgs, embedTexts, modelOf } from "./workers-ai.ts";

const TOP = 3;

interface Question {
  id: string;
  kind: "code" | "meaning";
  question: string;
  expect: string;
}

// Any of the question's words (stemmed, stop words dropped): plainto_tsquery
// joins them with AND, which would demand every word, so & becomes |.
const WORDS_SQL = `
  SELECT name, ts_rank(doc, q) AS rank
  FROM products,
       LATERAL to_tsvector('english', name || ' ' || coalesce(description, '')) AS doc,
       LATERAL CAST(replace(plainto_tsquery('english', $2)::text, ' & ', ' | ') AS tsquery) AS q
  WHERE org_id = $1 AND doc @@ q
  ORDER BY rank DESC, name
  LIMIT 10`;

// Just enough of a product row for mergeProducts.
const row = (name: string, similarity: number | null): ProductMatch => ({ name, similarity, category: "", list_price: 0, description: "" });

async function main(): Promise<void> {
  const embedder = embedderFromArgs();
  const threshold = thresholdsFor(modelOf(embedder)).products;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL (your step-08-dev branch, in .dev.vars) is needed to read the demo catalogue.");
  const questions = (JSON.parse(readFileSync(join(import.meta.dirname, "..", "evals", "products.json"), "utf8")) as { questions: Question[] }).questions;

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  await client.connect();
  let products: { name: string; description: string }[];
  const words = new Map<string, string[]>();
  try {
    await client.query("BEGIN READ ONLY");
    products = (await client.query<{ name: string; description: string }>(
      "SELECT name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY name",
      [DEMO_ORG],
    )).rows;
    for (const q of questions) {
      words.set(q.id, (await client.query<{ name: string }>(WORDS_SQL, [DEMO_ORG, q.question])).rows.map((r) => r.name));
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
  if (products.length === 0) throw new Error("The demo company has no described products on this branch (migration 0008 adds them).");
  for (const q of questions) {
    if (!products.some((p) => p.name === q.expect)) throw new Error(`evals/products.json: ${q.id} expects "${q.expect}", which isn't a demo product.`);
  }

  console.log(`Embedding ${products.length} descriptions and ${questions.length} questions with ${modelOf(embedder)}...`);
  const vectors = await embedTexts([...products.map((p) => p.description), ...questions.map((q) => q.question)], embedder);

  const HOWS = ["meaning", "meaning at threshold", "words", "hybrid"] as const;
  const tally = Object.fromEntries(HOWS.map((h) => [h, { code: 0, meaning: 0 }])) as Record<(typeof HOWS)[number], { code: number; meaning: number }>;
  const count = { code: 0, meaning: 0 };
  console.log("");
  questions.forEach((q, i) => {
    const qv = vectors[products.length + i]!;
    const meaning = products
      .map((p, j) => ({ name: p.name, s: cosineSimilarity(qv, vectors[j]!) }))
      .sort((a, b) => b.s - a.s || a.name.localeCompare(b.name));
    const sim = (name: string) => meaning.find((m) => m.name === name)!.s;
    const ranked = {
      meaning: meaning.map((m) => m.name),
      "meaning at threshold": meaning.filter((m) => m.s >= threshold).map((m) => m.name),
      words: words.get(q.id)!,
      hybrid: mergeProducts(
        meaning.slice(0, PRODUCT_CANDIDATES).map((m) => row(m.name, m.s)),
        words.get(q.id)!.map((name) => row(name, sim(name))),
        threshold,
        TOP,
      ).map((m) => m.name),
    };
    count[q.kind]++;
    console.log(`${q.id.padEnd(10)} "${q.question}" -> ${q.expect}`);
    for (const how of HOWS) {
      const at = ranked[how].indexOf(q.expect);
      const found = at !== -1 && at < TOP;
      if (found) tally[how][q.kind]++;
      const top = ranked[how].slice(0, TOP).map((n) => `${n} ${sim(n).toFixed(3)}`);
      const verdict = found ? `ok   #${at + 1}` : at === -1 ? "MISS not returned" : `MISS #${at + 1}`;
      console.log(`  ${how.padEnd(21)} ${verdict.padEnd(18)} top: ${top.join(", ") || "(nothing: abstains)"}`);
    }
  });

  console.log(`\nfound in top ${TOP} (threshold ${threshold})   code questions   meaning questions`);
  for (const how of HOWS) {
    console.log(`${how.padEnd(31)} ${`${tally[how].code}/${count.code}`.padEnd(16)} ${tally[how].meaning}/${count.meaning}`);
  }
}

main()
  .catch((err: unknown) => {
    console.error(`Eval stopped. ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(closeEmbedder);
