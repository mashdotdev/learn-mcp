// Search by meaning (step 8, book lessons 19.13 to 19.16): the SQL behind
// search_sales_policy and find_products, and the rule that decides between
// citing and abstaining.
//
// Both searches run inside forTenant (src/index.ts), so each one is two locks
// deep: the query names the company (org_id = $1), and row-level security
// filters every row to the company set for the transaction. The company comes
// from the tenant context, never from the tool's input. The question is
// embedded BEFORE the transaction opens, so no transaction waits on Workers AI.
//
// Only rows embedded by the CURRENT model are compared (embedding_model = $3):
// a distance between two models' vectors measures nothing (src/embeddings.ts).
// "./embeddings.ts", with the extension: the retrieval eval runs this file in
// Node too (scripts/eval-retrieval.ts).
import { EMBEDDING_MODEL, TEST_EMBEDDING_MODEL, toVectorLiteral } from "./embeddings.ts";

// The one thing these functions need from a connection: query(). It is
// described here rather than imported, because only src/db.ts may import pg
// (test/query-check.test.ts), and the Node eval scripts that import this file
// can't load the Worker-only db.ts. forTenant's Db (a pg Client) fits it.
interface Db {
  query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }>;
}

// How many passages a policy search returns at most.
export const TOP_K = 3;

// The lowest similarity (1 - cosine distance) that counts as "about this
// question". Below it the tool abstains. Set per model, because each model
// spreads its scores differently. Both are measured with the question set
// (npm run eval:retrieval -- --sweep; numbers in evals/baseline.json):
// - bge-m3: off-topic questions reach at most 0.470 and the weakest expected
//   rule scores 0.535; 0.50 sits nearest the middle (9/10 found, 2/2
//   abstained). A narrow gap, so re-run the sweep whenever policies change.
// - the test embedder: off-topic questions score at most 0.30 on the sample
//   policies, so 0.35.
export const THRESHOLDS: Record<string, { policy: number; products: number }> = {
  [EMBEDDING_MODEL]: { policy: 0.5, products: 0.5 },
  [TEST_EMBEDDING_MODEL]: { policy: 0.35, products: 0.35 },
};

export function thresholdsFor(model: string): { policy: number; products: number } {
  const t = THRESHOLDS[model];
  // Fail closed: a model with no measured threshold would cite anything.
  if (!t) throw new Error(`No search threshold set for embedding model ${model}.`);
  return t;
}

// Cite or abstain: keeps only the rows at or above the threshold. None left
// means abstain, so the model is never handed the closest wrong rule.
export function decide<T extends { similarity: number }>(rows: T[], threshold: number): { abstained: boolean; hits: T[] } {
  const hits = rows.filter((r) => r.similarity >= threshold);
  return { abstained: hits.length === 0, hits };
}

// Similarities rounded for people and models, after deciding: the threshold
// and the ranking use the full value.
export const roundSimilarity = (x: number) => Math.round(x * 1000) / 1000;

// --- Sales policies -------------------------------------------------------

export interface PolicyPassage {
  document: string; // the document's slug, e.g. "discounts"
  title: string;
  line: number; // the line in the document the rule is on
  text: string;
  similarity: number;
}

// The nearest passages of the company's policies. Ordered by the distance
// operator itself (not by the computed similarity), so an HNSW index on
// embedding can serve it (migration 0009). Ties break by document and line,
// so the order is the same on every run.
export const POLICY_SEARCH_SQL = `
  SELECT d.slug AS document, d.title, p.line, p.content AS text,
         1 - (p.embedding <=> $2::vector) AS similarity
  FROM policy_passages p
  JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1 AND p.embedding_model = $3
  ORDER BY p.embedding <=> $2::vector, d.slug, p.line
  LIMIT $4`;

export async function searchPolicies(db: Db, orgId: string, vector: number[], model: string, limit = TOP_K): Promise<PolicyPassage[]> {
  const { rows } = await db.query<PolicyPassage>(POLICY_SEARCH_SQL, [orgId, toVectorLiteral(vector), model, limit]);
  return rows.map((r) => ({ ...r, similarity: Number(r.similarity) }));
}

// Why a search found no rows at all: the company has loaded no policies, or
// only ones embedded by another model (which must be re-embedded, never
// compared).
export async function policyModels(db: Db, orgId: string): Promise<string[]> {
  const { rows } = await db.query<{ model: string }>(
    "SELECT DISTINCT embedding_model AS model FROM policy_passages WHERE org_id = $1 ORDER BY 1",
    [orgId],
  );
  return rows.map((r) => r.model);
}

// --- Products: search by meaning AND by words (hybrid) ---------------------
//
// Measured with evals/products.json (npm run eval:products, bge-m3): a
// question that names a product by its code ("the 750ml", "the 3L") is
// something a description embedding can't know, so search by meaning ranked
// "the 750ml" #9, and even its right answers scored 0.36 to 0.43, under the
// threshold: find_products would have abstained on all three code
// questions. Search by words found all three, and merging the two lists
// lost nothing on the questions by meaning (3/3 either way). So find_products
// runs both and merges them.

export interface ProductMatch {
  name: string;
  category: string;
  list_price: number;
  description: string;
  // By meaning; null when the product's description has no embedding from
  // the current model (search by words can still find it).
  similarity: number | null;
}

// How many candidates each search brings to the merge.
export const PRODUCT_CANDIDATES = 10;

// Products whose description is nearest the request. A product with no
// description embedding (or one from another model) is skipped.
export const PRODUCT_SEARCH_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
         1 - (p.description_embedding <=> $2::vector) AS similarity
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1 AND p.description_embedding_model = $3
  ORDER BY p.description_embedding <=> $2::vector, p.name
  LIMIT $4`;

// Products whose name or description contains ANY of the request's words
// (Postgres full-text search: English stemming, stop words dropped), best
// match first. plainto_tsquery joins the words with AND, which would demand
// every word, so its & becomes |. The request is a parameter, never SQL text.
// At this size Postgres reads the rows directly; a large catalogue would add
// a GIN index on the same to_tsvector expression.
export const PRODUCT_WORDS_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
         CASE WHEN p.description_embedding_model = $3 THEN 1 - (p.description_embedding <=> $4::vector) END AS similarity
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  CROSS JOIN LATERAL to_tsvector('english', p.name || ' ' || coalesce(p.description, '')) AS doc
  CROSS JOIN LATERAL CAST(replace(plainto_tsquery('english', $2)::text, ' & ', ' | ') AS tsquery) AS q
  WHERE p.org_id = $1 AND doc @@ q
  ORDER BY ts_rank(doc, q) DESC, p.name
  LIMIT $5`;

const toMatch = (r: ProductMatch): ProductMatch => ({ ...r, similarity: r.similarity === null ? null : Number(r.similarity) });

export async function searchProducts(db: Db, orgId: string, vector: number[], model: string, limit: number): Promise<ProductMatch[]> {
  const { rows } = await db.query<ProductMatch>(PRODUCT_SEARCH_SQL, [orgId, toVectorLiteral(vector), model, limit]);
  return rows.map(toMatch);
}

export async function searchProductsByWords(db: Db, orgId: string, text: string, vector: number[], model: string, limit: number): Promise<ProductMatch[]> {
  const { rows } = await db.query<ProductMatch>(PRODUCT_WORDS_SQL, [orgId, text, model, toVectorLiteral(vector), limit]);
  return rows.map(toMatch);
}

// Reciprocal rank fusion's constant (book lesson 19.14): a product's score is
// 1 / (RRF_K + rank) summed over the lists it is in, so agreeing lists lift
// it and no list's raw scores need to be comparable with the other's.
export const RRF_K = 60;

export type MatchedBy = "meaning" | "words" | "both";

// Merges the two searches. A product is kept only if it is close enough by
// meaning (at or above the threshold) or matched the request's words; then
// the kept ones are ordered by fused rank. Nothing kept means abstain.
export function mergeProducts(
  byMeaning: ProductMatch[],
  byWords: ProductMatch[],
  threshold: number,
  limit: number,
): (ProductMatch & { matched_by: MatchedBy })[] {
  const merged = new Map<string, { row: ProductMatch; score: number; meaning: boolean; words: boolean }>();
  byMeaning.forEach((row, i) => {
    merged.set(row.name, { row, score: 1 / (RRF_K + i + 1), meaning: row.similarity !== null && row.similarity >= threshold, words: false });
  });
  byWords.forEach((row, i) => {
    const m = merged.get(row.name) ?? { row, score: 0, meaning: false, words: false };
    m.score += 1 / (RRF_K + i + 1);
    m.words = true;
    merged.set(row.name, m);
  });
  return [...merged.values()]
    .filter((m) => m.meaning || m.words)
    .sort((a, b) => b.score - a.score || a.row.name.localeCompare(b.row.name))
    .slice(0, limit)
    .map((m) => ({ ...m.row, matched_by: m.meaning && m.words ? "both" : m.meaning ? "meaning" : "words" }));
}

// How many of the company's products have a description embedded by `model`.
export async function productsEmbedded(db: Db, orgId: string, model: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding_model = $2",
    [orgId, model],
  );
  return rows[0]?.n ?? 0;
}
