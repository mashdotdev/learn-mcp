// Loading a policy document from the add_policy_document tool (step 8): the
// same steps as `npm run embed` (scripts/embed.ts), for one document, inside
// the caller's forTenant transaction. Row-level security checks every row
// against the company set for the transaction (WITH CHECK), and every
// statement names the company too.
import type { Db } from "./db";
import { toVectorLiteral } from "./embeddings";
import type { Passage } from "./passages";

export interface LoadedDocument {
  document: string;
  title: string;
  version: number;
  passages: number;
  replaced: number; // passages of the previous version that were removed
}

// The company's current version of a document, or null if it has none. For
// add_policy_document's confirmation: only a replacement needs one.
export async function findPolicyDocument(
  db: Db,
  orgId: string,
  slug: string,
): Promise<{ title: string; version: number; rules: number } | null> {
  const { rows } = await db.query<{ title: string; version: number; rules: number }>(
    `SELECT d.title, d.version,
            (SELECT count(*)::int FROM policy_passages p WHERE p.org_id = d.org_id AND p.document_id = d.document_id) AS rules
     FROM policy_documents d WHERE d.org_id = $1 AND d.slug = $2`,
    [orgId, slug],
  );
  return rows[0] ?? null;
}

// Creates the document, or bumps its version if the company already has one
// with this slug, then replaces its passages: the old rules are deleted, never
// merged, so a rule removed from the text can no longer be cited. Runs in the
// caller's transaction, so a failure part-way leaves the old version whole.
export async function replacePolicyDocument(
  db: Db,
  orgId: string,
  userId: string,
  doc: { slug: string; title: string },
  passages: (Passage & { embedding: number[] })[],
  model: string,
): Promise<LoadedDocument> {
  const { rows } = await db.query<{ document_id: number; version: number }>(
    `INSERT INTO policy_documents (org_id, slug, title, loaded_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, slug) DO UPDATE
       SET title = EXCLUDED.title, version = policy_documents.version + 1,
           loaded_at = now(), loaded_by = EXCLUDED.loaded_by
     RETURNING document_id, version`,
    [orgId, doc.slug, doc.title, userId],
  );
  const { document_id, version } = rows[0]!;
  const removed = await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, document_id]);
  for (const p of passages) {
    await db.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, document_id, p.line, p.content, toVectorLiteral(p.embedding), model],
    );
  }
  return { document: doc.slug, title: doc.title, version, passages: passages.length, replaced: removed.rowCount ?? 0 };
}
