# Step 08 notes

Live `/mcp` URL: _(after the deploy in prompt 8)_ https://learn-mcp-step-08.mashrtx7.workers.dev/mcp

The tenancy model carried over from step 7 is in [TENANCY.md](TENANCY.md). These notes cover search by meaning: the question set, the threshold I chose, and whether search by words was worth adding.

## The policies

Two fictional companies, one per tier, each with three documents of numbered rules (discounts, returns, credit terms), in [policies/](policies/):

| Policy set | Company | Tier | Discount limit without approval | Rules |
| --- | --- | --- | --- | --- |
| `harbor` | Harbor Foods | shared | 15% | 16 |
| `northline` | Northline Retail | enterprise (own Neon project) | 10% | 16 |

Each rule is one passage, cited by its document and line. Loaded with `npm run embed -- --policies <set> --email <you> --local|--remote`, or one document at a time with the admin-only `add_policy_document` tool.

## Measuring retrieval

The question set is [evals/retrieval.json](evals/retrieval.json): six questions per company, worded the way a sales rep would ask, not copied from the rules. Five of them have an expected document and line, and one is off-topic and must abstain. Each question is searched only in its own company's policies. Run `npm run eval:retrieval` (add `-- --sweep` to see every threshold).

**Results with bge-m3 (measured 2026-12-04, threshold 0.50):**

| | Result |
| --- | --- |
| Found in the top 3 | **9 / 10** |
| Abstained correctly | **2 / 2** |

**Choosing the threshold.** The sweep:

| Threshold | Found in top 3 | Abstained correctly |
| --- | --- | --- |
| 0.30–0.40 | 9/10 | 0/2 |
| 0.45 | 9/10 | 1/2 |
| **0.50** | **9/10** | **2/2** |
| 0.55 | 9/10 | 2/2 |
| 0.60–0.65 | 8/10 | 2/2 |
| 0.70 | 4/10 | 2/2 |

The off-topic questions reach at most **0.470** ("Can you book me a table for dinner on Friday?"). The weakest expected rule scores **0.535**. Any threshold between the two separates them, and I chose **0.50**, close to the middle. The gap is only about 0.065, so I'll run the sweep again whenever the policies or the questions change.

**The one miss: northline-1**, "How big a discount can I give without asking anyone?" The rule that answers it is Northline's discounts line 3, "Account managers can reduce the list price by at most 10% on their own authority." It never uses the word *discount*, so search by meaning ranks it #7 behind rules that do. I left the question as it is, because a real rep would ask it that way, and rewording it to pass would hide the gap. Two ways to fix it later: write the rule in the words people use ("discount"), or add search by words to the policy search too, if more questions show the same problem.

**In CI** ([.github/workflows/step-08.yml](../.github/workflows/step-08.yml)), the eval runs with the deterministic test embedder, so it needs no network and no secrets. It fails if either number drops below [evals/baseline.json](evals/baseline.json). The test embedder is only a word list, not a model, so its baseline is lower (5/10 and 2/2, threshold 0.35). In CI it guards the splitter, the policy files, the cite-or-abstain decision and the threshold, not the model's quality.

## Search by words beside search by meaning (products)

`find_products` first searched product descriptions by meaning only. I tried three questions that name a product by the size code in its name ("the 750ml", "the 3L", "the 12-pack"), plus three by meaning, with `npm run eval:products` ([evals/products.json](evals/products.json)):

| Found in the top 3 (threshold 0.50) | Code questions | Meaning questions |
| --- | --- | --- |
| Meaning, ranking only | 2/3 | 3/3 |
| Meaning at the threshold (what the tool returned) | **0/3** | 3/3 |
| Words (Postgres full-text search) | 3/3 | 3/3 |
| Hybrid (both, merged) | **3/3** | 3/3 |

The descriptions never mention sizes, so meaning ranked "the 750ml" #9. Even its correct answers scored only 0.36–0.43, under the threshold, so the tool **abstained on all three code questions**. Search by words found all three.

**Decision: hybrid search added to `find_products`.** It runs both searches in the same company-scoped transaction. It keeps a product that passes the meaning threshold or matches by words, then orders them by reciprocal rank fusion. Each result says whether it matched by `meaning`, `words` or `both`. The meaning questions stayed at 3/3, so nothing got worse.

The policy search stays meaning-only for now. The question set shows one miss there (northline-1 above), and one question isn't enough evidence that hybrid would help.

## How I ran the real model

There's no `.env.workers-ai` token yet, so the scripts used my Wrangler login instead (`npx wrangler login`, with the `ai` permission), through the Worker's own AI binding. If I create a Workers AI token later (Workers AI Read and Edit only) and put it in `.env.workers-ai`, the scripts use it first, because it is the narrower permission. bge-m3 returned vectors of shape `[n, 1024]`, as the check expects.

## What I tried in Claude and ChatGPT

_(after the deploy in prompt 8)_

| # | Test | Result |
| --- | --- | --- |
| 1 | A policy question each company's policies answer, with a citation | |
| 2 | The same discount question as each company (15% vs 10%) | |
| 3 | A question the policies don't cover (should abstain) | |
| 4 | Find a product by what it's for, and by its code | |

## Reflection

- **What I learned:** _(in your own words)_
- **What was hard and how I got past it:** _(in your own words)_
- **What I will learn next on my own:** _(in your own words)_
