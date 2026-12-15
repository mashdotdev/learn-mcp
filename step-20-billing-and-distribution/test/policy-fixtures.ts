// Test-only: loads policy documents and product description embeddings for a
// company, as the owner, with the test embedder: the same vectors the Worker
// makes in tests (EMBEDDINGS=test), so a search compares like with like.
// npm run embed does the same for real, with bge-m3.
import type { Client } from "pg";
import { TEST_EMBEDDING_MODEL, testEmbed, toVectorLiteral } from "../src/embeddings";
import { splitIntoPassages, titleOf } from "../src/passages";

// One document from its text (a "# Title" line, then numbered rules), under
// `slug`. `model` labels the vectors: pass another name to fake a company
// whose policies were embedded by a different model.
export async function loadPolicy(db: Client, orgId: string, slug: string, text: string, model = TEST_EMBEDDING_MODEL): Promise<void> {
  const { rows } = await db.query<{ id: number }>(
    "INSERT INTO policy_documents (org_id, slug, title, loaded_by) VALUES ($1, $2, $3, 'test') RETURNING document_id AS id",
    [orgId, slug, titleOf(text) ?? slug],
  );
  for (const p of splitIntoPassages(text)) {
    await db.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, $2, $3, $4, $5::vector, $6)",
      [orgId, rows[0]!.id, p.line, p.content, toVectorLiteral(testEmbed(p.content)), model],
    );
  }
}

// Every sample document of one set in policies/ ("harbor" or "northline").
export async function loadPolicySet(db: Client, orgId: string, files: Record<string, string>, set: string): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    if (name.startsWith(`${set}/`)) await loadPolicy(db, orgId, name.slice(set.length + 1).replace(/\.md$/, ""), text);
  }
}

// Embeds every described product of the company with the test embedder.
export async function embedProducts(db: Client, orgId: string): Promise<void> {
  const { rows } = await db.query<{ id: number; description: string }>(
    "SELECT product_id AS id, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
    [orgId],
  );
  for (const p of rows) {
    await db.query(
      "UPDATE products SET description_embedding = $3::vector, description_embedding_model = $4 WHERE org_id = $1 AND product_id = $2",
      [orgId, p.id, toVectorLiteral(testEmbed(p.description)), TEST_EMBEDDING_MODEL],
    );
  }
}
