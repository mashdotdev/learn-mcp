// The Worker's one way to embed text: the only file that touches the AI
// binding (test/query-check.test.ts checks). The pure parts (the model name,
// the size check, the test embedder) are in ./embeddings.
//
// Which embedder runs:
// - EMBEDDINGS=test: the deterministic test embedder. The tests always use it
//   (vitest.config.ts), and .dev.vars may set it to run `wrangler dev`
//   without calling Workers AI.
// - otherwise: bge-m3 on Workers AI, through the AI binding.
import { env } from "cloudflare:workers";
import {
  BATCH_SIZE,
  checkEmbeddings,
  EMBEDDING_MODEL,
  EmbeddingError,
  TEST_EMBEDDING_MODEL,
  testEmbed,
} from "./embeddings";

export interface Embedded {
  // The model that made the vectors. Stored with them, and the model a search
  // must compare against.
  model: string;
  vectors: number[][];
}

// EMBEDDINGS isn't in wrangler.jsonc (production never sets it), so it isn't
// in the generated Env type: read it as an optional string.
function useTestEmbedder(): boolean {
  return (env as unknown as { EMBEDDINGS?: string }).EMBEDDINGS === "test";
}

// The model this Worker embeds with right now: the one search filters on.
export function currentEmbeddingModel(): string {
  return useTestEmbedder() ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL;
}

// Embeds texts in order: vectors[i] is texts[i]'s. Throws an EmbeddingError
// unless every vector has exactly 1,024 numbers.
export async function embed(texts: string[]): Promise<Embedded> {
  if (texts.length === 0) return { model: currentEmbeddingModel(), vectors: [] };
  if (texts.some((t) => t.trim() === "")) throw new EmbeddingError("Can't embed an empty text.");
  if (useTestEmbedder()) return { model: TEST_EMBEDDING_MODEL, vectors: texts.map(testEmbed) };

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    let output: unknown;
    try {
      output = await env.AI.run(EMBEDDING_MODEL, { text: batch });
    } catch (err) {
      // Usually the daily free allowance is used up, or Workers AI is down.
      // The caller gets a clear, retryable error. The log gets the error's
      // name only (step 17): a message can quote the text being embedded,
      // which is a company's data.
      console.error(JSON.stringify({ event: "embed_failed", model: EMBEDDING_MODEL, error: (err as Error).name }));
      throw new EmbeddingError(`Workers AI couldn't embed the text right now (${EMBEDDING_MODEL}). Try again in a minute.`);
    }
    vectors.push(...checkEmbeddings(output, batch.length));
  }
  return { model: EMBEDDING_MODEL, vectors };
}
