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
import type { Db } from "./db";
import { EMBEDDING_MODEL, TEST_EMBEDDING_MODEL, toVectorLiteral } from "./embeddings";

// How many passages a policy search returns at most.
export const TOP_K = 3;

// The lowest similarity (1 - cosine distance) that counts as "about this
// question". Below it the tool abstains. Set per model, because each model
// spreads its scores differently: bge-m3 starts at the field guide's 0.5 and
// is tuned with the retrieval question set (prompt 7, recorded in NOTES.md).
// The test embedder's values were measured on the sample policies: on-topic
// questions score 0.39 to 0.72, off-topic ones 0 to 0.30.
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

// --- Products -------------------------------------------------------------

export interface ProductMatch {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
}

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

export async function searchProducts(db: Db, orgId: string, vector: number[], model: string, limit: number): Promise<ProductMatch[]> {
  const { rows } = await db.query<ProductMatch>(PRODUCT_SEARCH_SQL, [orgId, toVectorLiteral(vector), model, limit]);
  return rows.map((r) => ({ ...r, similarity: Number(r.similarity) }));
}

// How many of the company's products have a description embedded by `model`.
export async function productsEmbedded(db: Db, orgId: string, model: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding_model = $2",
    [orgId, model],
  );
  return rows[0]?.n ?? 0;
}
