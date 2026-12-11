// Embeddings: the parts that need no Cloudflare runtime, so the Worker
// (src/embed.ts), the Node scripts (npm run embed, the retrieval eval) and the
// tests all share them. No imports, on purpose: Node runs this file directly.
//
// An embedding is a list of numbers a model makes from a text, so that texts
// with a similar meaning get lists that point in a similar direction. Search
// compares the direction of a question's list with each passage's (cosine
// distance, `<=>` in pgvector).
//
// WHY THE QUESTION AND THE PASSAGES MUST USE THE SAME MODEL: each model draws
// its own map of meaning. In bge-m3's map "PO" sits near "purchase order"; in
// another model's map the same 1,024 positions mean something else entirely,
// and even a model with the same number of dimensions puts "PO" somewhere
// unrelated. A distance between a point on one map and a point on another is a
// number, but it measures nothing, so the search would rank rules at random
// while still looking confident. That is why every stored embedding records
// its model (embedding_model), search reads only rows of the current model,
// and a model change means re-embedding everything (npm run embed).

// The real model: BAAI's bge-m3 on Workers AI. 1,024 numbers per text, and it
// reads up to 8,192 tokens (book field guide F4).
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
// The column is vector(1024): the model and the column must agree.
export const DIMENSIONS = 1024;
// The stand-in for tests and CI: not a model (see testEmbed below).
export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";
// Texts per Workers AI call. Our rules are a sentence each, so 50 is far
// below the model's limits, and a few small calls fail more gracefully than
// one large one.
export const BATCH_SIZE = 50;

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

// Checks a bge-m3 response ({ shape: [n, 1024], data: number[][] }, from the
// Worker binding or the REST API's `result`) and returns its vectors. Fails
// loudly: a wrong-sized vector stored or compared quietly would make every
// search wrong without any error, so anything unexpected stops here.
export function checkEmbeddings(output: unknown, expected: number): number[][] {
  const data = (output as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) {
    throw new EmbeddingError(`${EMBEDDING_MODEL} returned no embeddings (no data array in its response).`);
  }
  if (data.length !== expected) {
    throw new EmbeddingError(`${EMBEDDING_MODEL} returned ${data.length} embeddings for ${expected} texts.`);
  }
  data.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      const size = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingError(
        `Embedding ${i + 1} of ${expected} has ${size} numbers, not ${DIMENSIONS}. The model and the vector(${DIMENSIONS}) column no longer match: don't store it.`,
      );
    }
    if (!vector.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError(`Embedding ${i + 1} of ${expected} contains a value that isn't a finite number.`);
    }
  });
  const shape = (output as { shape?: unknown }).shape;
  if (Array.isArray(shape) && (shape[0] !== expected || shape[1] !== DIMENSIONS)) {
    throw new EmbeddingError(`${EMBEDDING_MODEL} reported shape [${shape.join(", ")}], expected [${expected}, ${DIMENSIONS}].`);
  }
  return data as number[][];
}

// pgvector's text form, '[0.1,0.2,...]', passed as a query parameter and cast
// with ::vector. Never pasted into SQL text.
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// Cosine similarity of two vectors: 1 means the same direction, 0 unrelated.
// pgvector computes 1 - (a <=> b) the same way; this copy is for the CI eval,
// which ranks without a database.
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// ---------------------------------------------------------------------------
// THE TEST EMBEDDER (test-lexicon-v1). Not a model: a fixed word list, so
// tests and CI need no network, no Cloudflare login and no token, and give the
// same numbers on every run and every machine.
//
// How it works: lower-case the text, rewrite a few phrases ("purchase order"
// -> "po"), map synonyms to one concept ("refund", "send back" -> return),
// drop filler words, then count each concept in one of 1,024 slots chosen by
// a hash of its name, and scale the list to length 1. Two texts are close when
// they share concepts.
//
// It can test the wiring (splitting, storing, the threshold, abstaining,
// tenant isolation), never the quality of real search: it knows only the
// synonyms listed here. The measured run uses bge-m3.

// Phrases rewritten before splitting into words.
const PHRASES: [RegExp, string][] = [
  [/\bpurchase orders?\b/g, " po "],
  [/\b(\d+(?:\.\d+)?)\s*(?:%|per ?cent\b)/g, " $1 percent "],
  [/\bfirst[- ]time\b/g, " new "],
  [/\bsend(?:ing)?\s+(?:\w+\s+)?back\b/g, " return "],
  [/\bpay(?:ing)?\s+later\b/g, " credit "],
  [/\bsign(?:ed)?[- ]off\b/g, " approval "],
  [/\bknock(?:ed)?\s+off\b/g, " discount "],
];

// Word -> concept. Words not listed are their own concept.
const SYNONYMS: Record<string, string> = {
  discount: "discount", markdown: "discount", reduction: "discount", reduce: "discount", off: "discount", cheaper: "discount", deal: "discount",
  refund: "return", refunded: "return", returned: "return", returning: "return", exchange: "return",
  opened: "open", unsealed: "open", used: "open",
  sealed: "unopened", unopened: "unopened",
  net: "credit", terms: "credit", tab: "credit",
  overdue: "late", late: "late", unpaid: "late",
  buyer: "customer", client: "customer", customer: "customer", shopper: "customer",
  new: "new", first: "new", introductory: "new", welcome: "new",
  approve: "approval", approved: "approval", approval: "approval", authority: "approval", permission: "approval",
  manager: "manager", director: "manager", boss: "manager", supervisor: "manager",
  damaged: "damage", broken: "damage", defective: "damage", faulty: "damage",
  max: "limit", maximum: "limit", most: "limit", cap: "limit", limit: "limit",
  bulk: "volume", volume: "volume", large: "volume", big: "volume",
  stack: "combine", combined: "combine", combine: "combine",
  // A few product words, for find_products' tests.
  greasy: "grease", grease: "grease", oily: "grease",
  clean: "wash", cleaning: "wash", wash: "wash", washing: "wash", scrub: "wash",
};

const STOPWORDS = new Set(
  ("a an the and or of to for in on at by is are was be been can could i we our my me you your it its this that these those with do does did " +
    "any what which who how much many if than more less up from as into about there their they them will would should may might must " +
    "give get got want need still only just so also all each per has have had").split(" "),
);

// FNV-1a: a small, well-known string hash, the same in every language.
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function concepts(text: string): string[] {
  let t = ` ${text.toLowerCase()} `;
  for (const [pattern, replacement] of PHRASES) t = t.replace(pattern, replacement);
  const out: string[] = [];
  for (let word of t.split(/[^a-z0-9.]+/)) {
    word = word.replace(/^\.+|\.+$/g, "");
    if (!word || STOPWORDS.has(word)) continue;
    // A rough plural strip: "discounts" -> "discount", but not "less" or "terms" (listed above).
    if (!(word in SYNONYMS) && word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
    out.push(SYNONYMS[word] ?? word);
  }
  return out;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const found = concepts(text);
  // A text with no words points at one fixed slot, so it is never the zero
  // vector (whose cosine distance is undefined).
  if (found.length === 0) vector[0] = 1;
  for (const concept of found) vector[fnv1a(concept) % DIMENSIONS]! += 1;
  const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return vector.map((x) => x / length);
}
