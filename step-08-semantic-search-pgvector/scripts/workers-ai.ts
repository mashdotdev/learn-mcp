// Embeds texts from your machine, for the scripts (npm run embed, and the
// measured retrieval eval). The Worker uses its AI binding instead
// (src/embed.ts); both use the same model and the same checks
// (src/embeddings.ts), so a passage loaded here and a question embedded by the
// Worker land on the same map.
//
// Outside a Worker there is no binding, so this calls the Workers AI REST API
// with an API token:
//   POST https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/baai/bge-m3
//   { "text": ["...", "..."] }  ->  { "success": true, "result": { "shape": [n, 1024], "data": [[...], ...] } }
//
// The token and account ID come from .env.workers-ai (git-ignored; copy
// .env.workers-ai.example). The names are deliberately NOT CLOUDFLARE_API_TOKEN
// and CLOUDFLARE_ACCOUNT_ID: Wrangler reads those from the environment for
// every command, deploys included, so a narrow Workers-AI-only token under
// that name would quietly replace your own login, and break deploys.
import {
  BATCH_SIZE,
  checkEmbeddings,
  EMBEDDING_MODEL,
  TEST_EMBEDDING_MODEL,
  testEmbed,
} from "../src/embeddings.ts";

export type Embedder = "bge-m3" | "test";

export function embedderFromArgs(): Embedder {
  const i = process.argv.indexOf("--embedder");
  const value = i === -1 ? "bge-m3" : process.argv[i + 1];
  if (value !== "bge-m3" && value !== "test") throw new Error('--embedder must be "bge-m3" (the default) or "test".');
  return value;
}

export function modelOf(embedder: Embedder): string {
  return embedder === "test" ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL;
}

export async function embedTexts(texts: string[], embedder: Embedder): Promise<number[][]> {
  if (embedder === "test") return texts.map(testEmbed);

  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  if (!token || !account) {
    throw new Error(
      "WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID must be set in .env.workers-ai (copy .env.workers-ai.example). " +
        "Or pass --embedder test to load test vectors without Workers AI.",
    );
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${EMBEDDING_MODEL}`;
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      result?: unknown;
      errors?: { message?: string }[];
    };
    if (!res.ok || !body.success) {
      const why = body.errors?.map((e) => e.message).join("; ") || res.statusText;
      const hint =
        res.status === 401 || res.status === 403
          ? " Check the token has the Workers AI Read and Edit permissions, and the account ID."
          : res.status === 429
            ? " The daily free allowance may be used up (it resets at 00:00 UTC)."
            : "";
      throw new Error(`Workers AI refused the request (HTTP ${res.status}: ${why}).${hint}`);
    }
    vectors.push(...checkEmbeddings(body.result, batch.length));
  }
  return vectors;
}
