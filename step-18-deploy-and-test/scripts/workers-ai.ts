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
// .env.workers-ai.example). Without them, the scripts fall back to your
// Wrangler login: Wrangler's getPlatformProxy hands Node the Worker's own AI
// binding (wrangler.jsonc), connected to Workers AI. That needs `npx wrangler
// login` with the ai permission, and nothing stored; the token is the narrower
// choice, so it wins when both are there. The names are deliberately NOT CLOUDFLARE_API_TOKEN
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

interface AiBinding {
  run(model: string, input: { text: string[] }): Promise<unknown>;
}
let proxy: { env: { AI: AiBinding }; dispose(): Promise<void> } | undefined;

// The AI binding through your Wrangler login, started on first use.
async function embedViaLogin(texts: string[]): Promise<number[][]> {
  if (!proxy) {
    console.log("No WORKERS_AI_API_TOKEN in .env.workers-ai: using your Wrangler login (the Worker's AI binding) instead.");
    const { getPlatformProxy } = await import("wrangler");
    try {
      proxy = (await getPlatformProxy({ configPath: "wrangler.jsonc", remoteBindings: true })) as unknown as typeof proxy;
    } catch (err) {
      throw new Error(
        `Couldn't reach Workers AI through your Wrangler login (${(err as Error).message}). Run npx wrangler login, ` +
          "or set WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .env.workers-ai (copy .env.workers-ai.example). " +
          "Or pass --embedder test to use test vectors without Workers AI.",
      );
    }
  }
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    vectors.push(...checkEmbeddings(await proxy!.env.AI.run(EMBEDDING_MODEL, { text: batch }), batch.length));
  }
  return vectors;
}

// Stops the Wrangler proxy, if one was started, so the script can exit.
export async function closeEmbedder(): Promise<void> {
  await proxy?.dispose();
  proxy = undefined;
}

export async function embedTexts(texts: string[], embedder: Embedder): Promise<number[][]> {
  if (embedder === "test" || texts.length === 0) return texts.map(testEmbed);

  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  if (!token || !account) return embedViaLogin(texts);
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
