// The embedding helpers (step 8, prompt 4): the size check that guards the
// vector(1024) column, the deterministic test embedder, and embed() in the
// Worker. No network: the tests run with EMBEDDINGS=test and remote bindings
// off (vitest.config.ts).
import { describe, expect, it } from "vitest";
import { currentEmbeddingModel, embed } from "../src/embed";
import {
  checkEmbeddings,
  cosineSimilarity,
  DIMENSIONS,
  EmbeddingError,
  TEST_EMBEDDING_MODEL,
  testEmbed,
  toVectorLiteral,
} from "../src/embeddings";

const vec = (n = DIMENSIONS, x = 0.01) => new Array<number>(n).fill(x);

describe("checkEmbeddings", () => {
  it("accepts a bge-m3 response with one 1,024-number vector per text", () => {
    const out = checkEmbeddings({ shape: [2, DIMENSIONS], data: [vec(), vec()], pooling: "cls" }, 2);
    expect(out).toHaveLength(2);
    expect(out[0]).toHaveLength(DIMENSIONS);
  });

  it("fails loudly on a vector of the wrong size", () => {
    expect(() => checkEmbeddings({ data: [vec(), vec(1536)] }, 2)).toThrow(/Embedding 2 of 2 has 1536 numbers, not 1024/);
    expect(() => checkEmbeddings({ data: [vec(768)] }, 1)).toThrow(EmbeddingError);
  });

  it("fails on a missing or short response", () => {
    expect(() => checkEmbeddings({}, 1)).toThrow(/no data array/);
    expect(() => checkEmbeddings(null, 1)).toThrow(EmbeddingError);
    expect(() => checkEmbeddings({ data: [vec()] }, 2)).toThrow(/returned 1 embeddings for 2 texts/);
  });

  it("fails on values that aren't finite numbers, and on a wrong shape", () => {
    const bad = vec();
    bad[7] = Number.NaN;
    expect(() => checkEmbeddings({ data: [bad] }, 1)).toThrow(/finite number/);
    expect(() => checkEmbeddings({ shape: [1, 768], data: [vec()] }, 1)).toThrow(/shape/);
  });
});

describe("the test embedder", () => {
  it("gives the same 1,024 numbers, of length 1, for the same text every time", () => {
    const a = testEmbed("Discounts above 15% need approval.");
    expect(a).toHaveLength(DIMENSIONS);
    expect(a).toEqual(testEmbed("Discounts above 15% need approval."));
    expect(Math.hypot(...a)).toBeCloseTo(1, 10);
  });

  it("puts synonyms together: 'PO' is close to 'purchase order'", () => {
    const question = testEmbed("Do I need a PO?");
    const rule = testEmbed("A purchase order is required for this.");
    const unrelated = testEmbed("Opened cleaning products may be returned within 14 days.");
    expect(cosineSimilarity(question, rule)).toBeGreaterThan(cosineSimilarity(question, unrelated));
  });

  it("never returns the zero vector, even for a text with no words", () => {
    expect(Math.hypot(...testEmbed("?!"))).toBeCloseTo(1, 10);
  });
});

describe("embed() in the Worker", () => {
  it("uses the test embedder in tests, and says so", async () => {
    expect(currentEmbeddingModel()).toBe(TEST_EMBEDDING_MODEL);
    const { model, vectors } = await embed(["Can I get a refund?", "What is the credit limit?"]);
    expect(model).toBe(TEST_EMBEDDING_MODEL);
    expect(vectors).toEqual([testEmbed("Can I get a refund?"), testEmbed("What is the credit limit?")]);
  });

  it("refuses an empty text, and returns nothing for no texts", async () => {
    await expect(embed(["  "])).rejects.toThrow(/empty text/);
    expect((await embed([])).vectors).toEqual([]);
  });
});

it("writes vectors in pgvector's text form", () => {
  expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
});
