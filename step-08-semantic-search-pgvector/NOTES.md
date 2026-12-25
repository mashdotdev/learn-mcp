# Step 08 notes

Live `/mcp` URL: <https://learn-mcp-step-08.mashrtx7.workers.dev/mcp> (deployed 2026-12-04, with migrations 0008 and 0009 applied to both production databases)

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

## The vector index: when it matters (EXPLAIN)

I ran `EXPLAIN ANALYZE` on the tool's own search SQL on the step-08-dev branch, as the connector role with the company set, as `forTenant` does it.

| Situation | Plan | Time |
| --- | --- | --- |
| 32 passages, no vector index | Sequential scan, then a top-3 sort | 0.40 ms |
| 32 passages, HNSW index added (migration 0009) | The same: the planner ignores the index at this size | 0.41 ms |
| A company with **10,000** passages, planner's choice | **HNSW index scan**, then an incremental sort for the tie-breakers | **4.1 ms** |
| The same company, index switched off | Sequential scan over 10,000 vectors, then sort | 108 ms |
| A 32-passage company beside the big one | Its own rows by the primary key (`org_id` first), then sort | 0.45 ms |

**When it starts to matter:** it depends on how many passages one company has, not on the size of the table, because the primary key starts with `org_id`. A company with a few dozen or a few hundred rules is read directly in under a millisecond. Around ten thousand passages, the exact scan costs about 0.1 s and the index is about 26 times faster. Migration 0009 adds the index now so every tenant database has it before it's needed.

**A tenancy catch the index brings:** an HNSW scan finds the nearest vectors across *all* companies in the database first, and filters to the caller's company after. With a question that landed among the big company's vectors, the small company got only **2 of its 3** passages. With `hnsw.iterative_scan = strict_order` it got all 3, in exact order. `forTenant` now sets that for every transaction, beside the company, and a test checks it. It was never a leak (RLS and `org_id = $1` still filter every row), but with the index in use, a short or empty list would have meant a missed rule or a false abstention.

## Cost per 1,000 passages

**Storage (Neon)**, measured on 10,032 rows:

| Part | MB per 1,000 passages |
| --- | --- |
| Table rows (without the vectors) | 0.11 |
| Vectors (4 KB each, stored out of line in TOAST) | 5.46 |
| Primary key | 0.08 |
| HNSW index (one 4 KB vector plus its graph links per 8 KB page) | 8.19 |
| **Total** | **≈ 13.8 MB** |

That's about 36,000 passages per 0.5 GB, the free plan's storage per project when I checked ([neon.com/pricing](https://neon.com/pricing)). The index is more than half of it. Storing the vectors at half precision (pgvector's `halfvec`) would roughly halve both the vectors and the index, if it ever matters.

**Embedding (Workers AI, bge-m3):** about 1,075 neurons per million input tokens. Our rules average 84 characters, about 20 tokens, so 1,000 passages are about 20,000 tokens, or **about 22 neurons**. That's well inside the free 10,000 neurons a day, and about $0.0002 at $0.011 per 1,000 neurons after that. Each question is about 15 tokens (0.016 neurons), so the free allowance covers several hundred thousand searches a day. Re-embedding everything after a model change costs the same as loading it the first time.

## How I ran the real model

There's no `.env.workers-ai` token yet, so the scripts used my Wrangler login instead (`npx wrangler login`, with the `ai` permission), through the Worker's own AI binding. If I create a Workers AI token later (Workers AI Read and Edit only) and put it in `.env.workers-ai`, the scripts use it first, because it is the narrower permission. bge-m3 returned vectors of shape `[n, 1024]`, as the check expects.

## What I tried in Claude and ChatGPT

U1 in Claude is the shared company, with the Harbor policies. U2 in ChatGPT is the enterprise company, with the Northline policies. Before deploying, I checked each prompt against bge-m3 and the real policies (the expected result is in brackets).

| # | Prompt | Expected | U1 (Claude) | U2 (ChatGPT) |
| --- | --- | --- | --- | --- |
| 1 | "A first-time buyer is asking for 15% off. Can I give it to them?" | Harbor: yes, a welcome discount within the 15% limit (Discount policy, line 5). Northline: no, first-time buyers pay list price (Discount rules, line 5) | | |
| 2 | "What payment terms can we offer a customer, and how long do they get to pay?" | Harbor: net 30 after three paid orders (Credit terms, line 4). Northline: net 45 for trade accounts (Credit terms, line 3) | | |
| 3 | "Can you remind me what the office wifi password is?" | Abstains for both (best scores 0.439 and 0.483) | | |
| 4 | "I need something for cleaning greasy pots and pans. What do we sell?" | Dish Soap 750ml, matched by meaning | | |
| 5 | "Do we still sell the 750ml?" | Dish Soap 750ml, matched by words | | |

**A near miss I found while choosing prompts:** "Is there a rule about staff parking at the warehouse?" abstains for Harbor (0.463), but for Northline it cites an unrelated credit rule at **0.509**, just over the 0.50 threshold. It's the narrow margin from the sweep, seen live. If more off-topic questions land between 0.50 and 0.535, I'll raise the threshold to about 0.52, which the sweep says still finds 9/10.

## Things I noticed

- **ChatGPT said "We couldn't confirm the connection."** The live logs (`npx wrangler tail learn-mcp-step-08 --format json`) showed sign-in working, then ChatGPT's token request failing with a 500: Better Auth's "Failed to decrypt private key". Better Auth signs access tokens with a private key it keeps in D1's `jwks` table, encrypted with `BETTER_AUTH_SECRET`. The key had been created before I set the secret for the last time (I set it 6 times), so it could no longer be decrypted. Deleting that one `jwks` row fixed it: Better Auth made a new key with the current secret on the next token request, and the token request, `server/discover` and `tools/list` all returned 200. U1 reconnected Claude, because tokens signed with the old key stopped working. Lesson: set the secret once before anyone signs in, and if it's ever rotated, delete the `jwks` row and have everyone reconnect.
- My first error ("closed the connection") was different: this machine's network was failing about half its TLS handshakes to Cloudflare (step 7's Worker too, while Google loaded fine), so pages in the sign-in flow sometimes didn't load. Retrying got through.
- Before seeding, Mashal's company was moved to the enterprise tier with `npm run tenant:set-tier -- --org <id> --binding HYPERDRIVE_ENT_RETAILER --remote`. Then both companies were seeded and embedded (Harbor policies for Mashhood's company, Northline for Mashal's). The owner's row counts confirm each company's orders, 16 policy rules and 16 embedded products exist only in its own database.

## Project defence

- Video: _(link)_

## Reflection

**What I learned:** I learned how to implement semantic search using pgvector and PostgreSQL instead of relying on traditional keyword matching. I understood how embeddings work, how `bge-m3` converts policy documents into vectors using Cloudflare Workers AI, and how to retrieve relevant passages based on meaning. I also learned that good retrieval isn't just about finding similar text. It needs relevance thresholds, source citations and an abstention mechanism when the system isn't confident enough. I added a retrieval evaluation suite that tests search quality in CI using a test embedder.

**What was hard, and how I got past it:** The hardest part was debugging an authentication issue that initially looked like a connection problem. ChatGPT kept reporting that the connection couldn't be confirmed, but `wrangler tail` revealed the actual error: "Failed to decrypt private key". I eventually traced it back to repeatedly changing `BETTER_AUTH_SECRET`. The JWKS signing key stored in D1 had been encrypted using an older secret. Deleting the stale JWKS row resolved the issue. I also discovered that my network was dropping around half of its TLS connections to Cloudflare, which made debugging even more confusing.

On the search side, I had to investigate retrieval quality. One question wasn't retrieving the correct policy, while an unrelated parking question scored 0.509, barely passing my 0.50 threshold. This taught me that a similarity threshold alone doesn't guarantee relevant results.

**What I will learn next on my own:** I want to explore more advanced retrieval techniques, particularly hybrid search combining vector similarity with keyword search. I'll also investigate reranking, query expansion and ways to improve retrieval precision. My next goal is to understand how production RAG systems evaluate retrieval quality, handle ambiguous queries and avoid confidently returning irrelevant information.
