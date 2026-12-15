// npm run eval:retrieval: measures search_sales_policy's retrieval on the
// question set in evals/retrieval.json (book lesson 19.16).
//
//   npm run eval:retrieval                          # the real model, bge-m3
//   npm run eval:retrieval -- --sweep               # the two numbers at thresholds 0.30 to 0.80
//   npm run eval:retrieval -- --threshold 0.45      # try a threshold before setting it
//   npm run eval:retrieval -- --embedder test --check   # what CI runs
//
// Two numbers:
// - found in top 3: of the questions the policies answer, how many have the
//   expected rule (document and line) among the passages the tool would
//   return (the top 3, at or above the threshold).
// - abstained correctly: of the questions the policies don't cover, how many
//   get no passages at all.
// --check fails (exit 1) if either is below evals/baseline.json for the model.
//
// It needs no database: it splits the same policy files with the same
// splitter, embeds them and the questions with the chosen embedder, and ranks
// each question against ITS OWN company's passages only, by cosine
// similarity, the number pgvector's 1 - (a <=> b) computes. Then it applies
// the tool's own decide() and threshold (src/retrieval.ts). The tenant
// boundary and the SQL are tested against Neon by the test suite
// (test/policy-search.test.ts, test/tenancy/cross-tenant.test.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cosineSimilarity } from "../src/embeddings.ts";
import { splitIntoPassages } from "../src/passages.ts";
import { decide, thresholdsFor, TOP_K } from "../src/retrieval.ts";
import { argValue } from "./company-lookup.ts";
import { readPolicySet } from "./policy-files.ts";
import { closeEmbedder, embedderFromArgs, embedTexts, modelOf } from "./workers-ai.ts";

const EVALS = join(import.meta.dirname, "..", "evals");

interface Question {
  id: string;
  set: string;
  question: string;
  expect: { document: string; line: number } | "abstain";
}
interface Passage {
  set: string;
  document: string;
  line: number;
  content: string;
  vector: number[];
}
type Scores = { found: number; answerable: number; abstained: number; offTopic: number };

function loadQuestions(): Question[] {
  const file = JSON.parse(readFileSync(join(EVALS, "retrieval.json"), "utf8")) as { questions?: Question[] };
  const questions = file.questions ?? [];
  for (const q of questions) {
    const ok =
      typeof q.id === "string" && typeof q.set === "string" && typeof q.question === "string" &&
      (q.expect === "abstain" || (typeof q.expect?.document === "string" && Number.isInteger(q.expect?.line)));
    if (!ok) throw new Error(`evals/retrieval.json: question ${JSON.stringify(q.id ?? q)} is malformed.`);
  }
  return questions;
}

// Ranks one question against its own company's passages: closest first, ties
// by document and line, like the tool's ORDER BY.
function rank(vector: number[], passages: Passage[]): (Passage & { similarity: number })[] {
  return passages
    .map((p) => ({ ...p, similarity: cosineSimilarity(vector, p.vector) }))
    .sort((a, b) => b.similarity - a.similarity || a.document.localeCompare(b.document) || a.line - b.line);
}

function score(questions: Question[], ranked: Map<string, (Passage & { similarity: number })[]>, threshold: number): Scores {
  const s: Scores = { found: 0, answerable: 0, abstained: 0, offTopic: 0 };
  for (const q of questions) {
    const { abstained, hits } = decide(ranked.get(q.id)!.slice(0, TOP_K), threshold);
    if (q.expect === "abstain") {
      s.offTopic++;
      if (abstained) s.abstained++;
    } else {
      s.answerable++;
      const e = q.expect;
      if (hits.some((h) => h.document === e.document && h.line === e.line)) s.found++;
    }
  }
  return s;
}

async function main(): Promise<void> {
  const embedder = embedderFromArgs();
  const model = modelOf(embedder);
  const thresholdArg = argValue("--threshold");
  const threshold = thresholdArg === undefined ? thresholdsFor(model).policy : Number(thresholdArg);
  if (!(threshold >= 0 && threshold <= 1)) throw new Error("--threshold must be a number from 0 to 1.");

  const questions = loadQuestions();
  const passages: Omit<Passage, "vector">[] = [...new Set(questions.map((q) => q.set))].flatMap((set) =>
    readPolicySet(set).flatMap((doc) => splitIntoPassages(doc.text).map((p) => ({ set, document: doc.slug, line: p.line, content: p.content }))),
  );
  for (const q of questions) {
    if (q.expect !== "abstain") {
      const e = q.expect;
      if (!passages.some((p) => p.set === q.set && p.document === e.document && p.line === e.line)) {
        throw new Error(`evals/retrieval.json: ${q.id} expects ${e.document} line ${e.line}, which isn't a rule in policies/${q.set}/.`);
      }
    }
  }

  console.log(`Embedding ${passages.length} passages and ${questions.length} questions with ${model}...`);
  const vectors = await embedTexts([...passages.map((p) => p.content), ...questions.map((q) => q.question)], embedder);
  const embedded: Passage[] = passages.map((p, i) => ({ ...p, vector: vectors[i]! }));
  const ranked = new Map(questions.map((q, i) => [q.id, rank(vectors[passages.length + i]!, embedded.filter((p) => p.set === q.set))]));

  // The table: each question's top 3, the expected rule's own similarity and
  // rank, and the verdict at this threshold.
  console.log(`\nThreshold ${threshold} (top ${TOP_K})\n`);
  for (const q of questions) {
    const r = ranked.get(q.id)!;
    const { abstained, hits } = decide(r.slice(0, TOP_K), threshold);
    const top = r.slice(0, TOP_K).map((p) => `${p.document}:${p.line} ${p.similarity.toFixed(3)}`).join(", ");
    let verdict: string;
    if (q.expect === "abstain") {
      verdict = abstained ? "ok   abstained" : `MISS cited ${hits.length} passage(s)`;
    } else {
      const e = q.expect;
      const at = r.findIndex((p) => p.document === e.document && p.line === e.line);
      const found = hits.some((h) => h.document === e.document && h.line === e.line);
      verdict = found
        ? `ok   ${e.document}:${e.line} is #${at + 1}`
        : `MISS ${e.document}:${e.line} is #${at + 1} at ${r[at]!.similarity.toFixed(3)}${abstained ? " (abstained)" : ""}`;
    }
    console.log(`${q.id.padEnd(12)} ${verdict.padEnd(42)} top: ${top}`);
    console.log(`${"".padEnd(12)} "${q.question}"`);
  }

  // The margin the threshold has to fit in: the weakest expected rule, and
  // the strongest passage an off-topic question reaches.
  const expectedSims = questions.flatMap((q) => {
    if (q.expect === "abstain") return [];
    const e = q.expect;
    return ranked.get(q.id)!.filter((p) => p.document === e.document && p.line === e.line).map((p) => p.similarity);
  });
  const offTopicSims = questions.filter((q) => q.expect === "abstain").map((q) => ranked.get(q.id)![0]!.similarity);
  console.log(
    `\nWeakest expected rule: ${Math.min(...expectedSims).toFixed(3)}. Strongest off-topic passage: ${Math.max(...offTopicSims).toFixed(3)}. ` +
      "A threshold between the two separates them.",
  );

  if (process.argv.includes("--sweep")) {
    console.log("\nthreshold  found in top 3  abstained correctly");
    for (let t = 0.3; t <= 0.8001; t += 0.05) {
      const s = score(questions, ranked, t);
      console.log(`${t.toFixed(2).padEnd(10)} ${`${s.found}/${s.answerable}`.padEnd(15)} ${s.abstained}/${s.offTopic}`);
    }
  }

  const s = score(questions, ranked, threshold);
  console.log(`\n${model} at ${threshold}: found in top ${TOP_K} ${s.found}/${s.answerable}, abstained correctly ${s.abstained}/${s.offTopic}`);

  if (process.argv.includes("--check")) {
    const baselines = JSON.parse(readFileSync(join(EVALS, "baseline.json"), "utf8")) as Record<string, { found?: number; abstained?: number }>;
    const base = baselines[model];
    if (!base || typeof base.found !== "number" || typeof base.abstained !== "number") {
      throw new Error(`evals/baseline.json has no baseline for ${model}.`);
    }
    const drops = [
      ...(s.found < base.found ? [`found in top ${TOP_K} dropped from ${base.found} to ${s.found}`] : []),
      ...(s.abstained < base.abstained ? [`correct abstentions dropped from ${base.abstained} to ${s.abstained}`] : []),
    ];
    if (drops.length > 0) throw new Error(`Retrieval got worse: ${drops.join("; ")}. Fix the change, or if it is intended, explain it and update evals/baseline.json.`);
    console.log(`No drop against evals/baseline.json (found ${base.found}, abstained ${base.abstained}).`);
  }
}

main()
  .catch((err: unknown) => {
    console.error(`Eval stopped. ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(closeEmbedder);
