// search_sales_policy, find_products and add_policy_document (step 8,
// prompts 5 and 6), called through
// /mcp the way Claude and ChatGPT call them, against your step-17-dev branch.
// Embeddings come from the test embedder (vitest.config.ts sets
// EMBEDDINGS=test), so no call reaches Workers AI.
//
// Four companies: Harbor has the Harbor policies and an embedded catalogue;
// Empty has nothing loaded; Stale has policies embedded by another model;
// Writer starts empty and adds documents with add_policy_document.
// Everything is deleted at the end. The cross-tenant suite
// (test/tenancy/cross-tenant.test.ts) checks that no company's search ever
// returns another company's passage.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { EMBEDDING_MODEL, TEST_EMBEDDING_MODEL } from "../src/embeddings";
import { LIMITS } from "../src/passages";
import { decide, mergeProducts, type ProductMatch, THRESHOLDS, thresholdsFor } from "../src/retrieval";
import { callTool, type ToolReply } from "./mcp";
import { type Connection, connectNewUser, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";
import { embedProducts, loadPolicy, loadPolicySet } from "./policy-fixtures";

type Passage = { document: string; title: string; line: number; text: string; similarity: number };
type Product = { name: string; category: string; list_price: number; description: string; similarity: number | null; matched_by: string };
const passagesOf = (r: ToolReply) => (r.result?.structuredContent?.passages ?? []) as Passage[];
const productsOf = (r: ToolReply) => (r.result?.structuredContent?.products ?? []) as Product[];

describe("decide: cite or abstain", () => {
  const rows = [{ similarity: 0.7 }, { similarity: 0.5 }, { similarity: 0.49 }];
  it("keeps only the rows at or above the threshold", () => {
    expect(decide(rows, 0.5)).toEqual({ abstained: false, hits: [{ similarity: 0.7 }, { similarity: 0.5 }] });
  });
  it("abstains when nothing reaches it, or nothing was found", () => {
    expect(decide(rows, 0.71)).toEqual({ abstained: true, hits: [] });
    expect(decide([], 0.1)).toEqual({ abstained: true, hits: [] });
  });
  it("has a threshold for each model it embeds with, and refuses any other", () => {
    expect(Object.keys(THRESHOLDS).sort()).toEqual([EMBEDDING_MODEL, TEST_EMBEDDING_MODEL].sort());
    expect(() => thresholdsFor("some-other-model")).toThrow(/No search threshold/);
  });
});

describe("mergeProducts: search by meaning and by words", () => {
  const p = (name: string, similarity: number | null): ProductMatch => ({ name, similarity, category: "c", list_price: 1, description: "d" });
  it("keeps a product found by words even when its meaning score is under the threshold", () => {
    expect(mergeProducts([p("Soap", 0.4)], [p("Soap", 0.4)], 0.5, 3)).toEqual([{ ...p("Soap", 0.4), matched_by: "words" }]);
  });
  it("drops a product found only by meaning under the threshold, and abstains when nothing is left", () => {
    expect(mergeProducts([p("Tea", 0.45)], [], 0.5, 3)).toEqual([]);
  });
  it("ranks products both searches agree on first, and applies the limit", () => {
    const merged = mergeProducts([p("Oil", 0.7), p("Soap", 0.6)], [p("Soap", 0.6), p("Flour", null)], 0.5, 2);
    expect(merged.map((m) => [m.name, m.matched_by])).toEqual([["Soap", "both"], ["Oil", "meaning"]]);
  });
});

describe.skipIf(!env.DATABASE_URL)("search tools", () => {
  let harbor: { token: string; orgId: string };
  let empty: { token: string; orgId: string };
  let stale: { token: string; orgId: string };
  let writer: Connection;

  beforeAll(async () => {
    harbor = await connectNewUser("Harbor Policy Admin");
    empty = await connectNewUser("Empty Policy Admin");
    stale = await connectNewUser("Stale Policy Admin");
    writer = await connectNewUser("Writer Policy Admin");
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await copyDemoData(db, harbor.orgId);
      await embedProducts(db, harbor.orgId);
      await loadPolicySet(db, harbor.orgId, env.POLICY_FILES, "harbor");
      // Vectors labelled as bge-m3's, while the tests search with the test
      // embedder: they must be reported, never compared.
      await loadPolicy(db, stale.orgId, "discounts", env.POLICY_FILES["harbor/discounts.md"]!, EMBEDDING_MODEL);
      await db.query("COMMIT");
    });
  });

  afterAll(async () => {
    const orgs = [harbor?.orgId, empty?.orgId, stale?.orgId, writer?.orgId].filter(Boolean);
    await withOwnerDb(async (db) => {
      // Passages go with their documents (ON DELETE CASCADE).
      for (const table of ["policy_documents", "orders", "products", "customers", "categories"]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
    });
  });

  describe("search_sales_policy", () => {
    it("cites the matching rules with document, line and similarity, closest first", async () => {
      const reply = await callTool(harbor.token, "search_sales_policy", { question: "Can I give a new customer 15% off?" });
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent?.abstained).toBe(false);
      const passages = passagesOf(reply);
      expect(passages.length).toBeGreaterThan(0);
      expect(passages.length).toBeLessThanOrEqual(3);
      // Rule 3 of the discount policy, the welcome discount, is on line 5.
      expect(passages[0]).toMatchObject({ document: "discounts", title: "Harbor Foods: Discount policy", line: 5 });
      expect(passages[0]!.text).toMatch(/welcome discount/);
      const sims = passages.map((p) => p.similarity);
      expect(sims).toEqual([...sims].sort((x, y) => y - x));
      for (const s of sims) expect(s).toBeGreaterThanOrEqual(thresholdsFor(TEST_EMBEDDING_MODEL).policy);
      // The text tells the model how to cite.
      // Step 17: the title is stored text, so it arrives quoted (src/untrusted.ts).
      expect(reply.result?.content[0]?.text).toContain('"Harbor Foods: Discount policy", line 5');
    });

    it("finds the right document for returns and credit questions", async () => {
      const returns = await callTool(harbor.token, "search_sales_policy", { question: "How long does a customer have to return an unopened item?" });
      expect(passagesOf(returns)[0]?.document).toBe("returns");
      const credit = await callTool(harbor.token, "search_sales_policy", { question: "What are the credit terms?" });
      expect(passagesOf(credit)[0]?.document).toBe("credit-terms");
    });

    it("abstains, with no passages, when the policies don't cover the question", async () => {
      const reply = await callTool(harbor.token, "search_sales_policy", { question: "What is the wifi password at the warehouse?" });
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent).toMatchObject({ abstained: true, passages: [] });
      expect(reply.result?.structuredContent?.message).toMatch(/do not cover it/);
    });

    it("says when the company has no policies loaded", async () => {
      const reply = await callTool(empty.token, "search_sales_policy", { question: "Can I give a new customer 15% off?" });
      expect(reply.result?.structuredContent).toMatchObject({ abstained: true, passages: [] });
      expect(reply.result?.structuredContent?.message).toMatch(/no sales policies loaded/);
    });

    it("never compares vectors from another model: it asks for a re-embed instead", async () => {
      const reply = await callTool(stale.token, "search_sales_policy", { question: "Can I give a new customer 15% off?" });
      expect(reply.result?.structuredContent).toMatchObject({ abstained: true, passages: [] });
      expect(reply.result?.structuredContent?.message).toContain(EMBEDDING_MODEL);
      expect(reply.result?.structuredContent?.message).toMatch(/loaded again/);
    });

    it("refuses a question that is too short or too long", async () => {
      for (const question of ["?", "x".repeat(501)]) {
        const reply = await callTool(harbor.token, "search_sales_policy", { question });
        expect(reply.result?.isError ?? Boolean(reply.error), question.slice(0, 10)).toBe(true);
      }
    });
  });

  describe("find_products", () => {
    it("finds a product by what it is for, not by its name", async () => {
      const reply = await callTool(harbor.token, "find_products", { looking_for: "something to clean greasy pans" });
      expect(reply.result?.structuredContent?.abstained).toBe(false);
      expect(productsOf(reply)[0]).toMatchObject({ name: "Dish Soap 750ml", category: expect.any(String) });
      expect(productsOf(reply)[0]!.list_price).toBeGreaterThan(0);
    });

    it("finds a product by the code on its label, by words, where meaning alone would abstain", async () => {
      const reply = await callTool(harbor.token, "find_products", { looking_for: "Do we still sell the 750ml?" });
      expect(reply.result?.structuredContent?.abstained).toBe(false);
      expect(productsOf(reply)[0]).toMatchObject({ name: "Dish Soap 750ml" });
      expect(["words", "both"]).toContain(productsOf(reply)[0]!.matched_by);
    });

    it("applies the limit", async () => {
      const reply = await callTool(harbor.token, "find_products", { looking_for: "coffee for the morning", limit: 1 });
      expect(productsOf(reply).map((p) => p.name)).toEqual(["Arabica Coffee Beans 1kg"]);
    });

    it("abstains when nothing in the catalogue is close", async () => {
      const reply = await callTool(harbor.token, "find_products", { looking_for: "a laptop charger" });
      expect(reply.result?.structuredContent).toMatchObject({ abstained: true, products: [] });
    });

    it("says when the company's catalogue hasn't been embedded", async () => {
      const reply = await callTool(empty.token, "find_products", { looking_for: "something to clean greasy pans" });
      expect(reply.result?.structuredContent).toMatchObject({ abstained: true, products: [] });
      expect(reply.result?.structuredContent?.message).toMatch(/haven't been loaded for search/);
      // Step 17: a developer command means nothing to a sales user.
      expect(reply.result?.structuredContent?.message).not.toMatch(/npm run/);
    });
  });

  describe("add_policy_document", () => {
    const v1 = ["# Pallet policy", "", "1. Pallet orders ship on Tuesdays only.", "2. A pallet deposit of $25 is refunded when the pallet comes back."].join("\n");
    const v2 = ["# Pallet policy", "", "Updated for 2027.", "", "1. Pallet orders ship on Mondays and Thursdays."].join("\n");
    const passagesIn = (orgId: string) =>
      withOwnerDb(async (db) =>
        (await db.query<{ line: number; content: string; version: number; loaded_by: string }>(
          `SELECT p.line, p.content, d.version, d.loaded_by FROM policy_passages p
           JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
           WHERE p.org_id = $1 AND d.slug = 'pallets' ORDER BY p.line`,
          [orgId],
        )).rows,
      );

    it("adds a document as one passage per rule, searchable and cited by line", async () => {
      const reply = await callTool(writer.token, "add_policy_document", { document: "pallets", title: "Pallet policy", text: v1 });
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent).toEqual({ document: "pallets", title: "Pallet policy", version: 1, passages: 2, replaced: 0 });
      const rows = await passagesIn(writer.orgId);
      expect(rows.map((r) => r.line)).toEqual([3, 4]);
      expect(rows[0]).toMatchObject({ content: "Pallet orders ship on Tuesdays only.", loaded_by: writer.userId });

      const search = await callTool(writer.token, "search_sales_policy", { question: "Which day do pallet orders ship?" });
      expect(passagesOf(search)[0]).toMatchObject({ document: "pallets", title: "Pallet policy", line: 3 });
    });

    it("replaces the previous version whole: old rules are gone, only the new ones remain", async () => {
      const reply = await callTool(writer.token, "add_policy_document", { document: "pallets", title: "Pallet policy", text: v2 });
      expect(reply.result?.structuredContent).toEqual({ document: "pallets", title: "Pallet policy", version: 2, passages: 1, replaced: 2 });
      expect(reply.result?.content[0]?.text).toMatch(/version 2/);
      expect(await passagesIn(writer.orgId)).toEqual([
        { line: 5, content: "Pallet orders ship on Mondays and Thursdays.", version: 2, loaded_by: writer.userId },
      ]);
      // The removed deposit rule can no longer be cited.
      const search = await callTool(writer.token, "search_sales_policy", { question: "Is the pallet deposit refunded?" });
      expect(JSON.stringify(search)).not.toContain("deposit of $25");
    });

    it("refuses a member with a 403-style error and changes nothing", async () => {
      await setRole(writer, "member");
      try {
        const reply = await callTool(writer.token, "add_policy_document", { document: "pallets", title: "Pallet policy", text: v1 });
        expect(reply.result?.isError).toBe(true);
        expect(reply.result?.content[0]?.text).toMatch(/Forbidden \(403\)/);
      } finally {
        await setRole(writer, "admin");
      }
      expect((await passagesIn(writer.orgId)).map((r) => r.version)).toEqual([2]);
    });

    it("refuses a document that is too large, has too many rules, or has none, with a clear error", async () => {
      const tooLong = `# Big\n\n1. Rule.\n${"x".repeat(LIMITS.maxChars)}`;
      const tooMany = Array.from({ length: LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
      const longRule = `1. ${"y".repeat(LIMITS.maxRuleChars + 1)}`;
      const cases: [string, RegExp][] = [
        [tooLong, /at most 8000 characters\. Split the policy/],
        [tooMany, /61 rules; the limit is 60/],
        [longRule, /1001 characters/],
        ["# Prose only\n\nWe are flexible about discounts.", /rule/i],
      ];
      for (const [text, message] of cases) {
        const reply = await callTool(writer.token, "add_policy_document", { document: "pallets", title: "Pallet policy", text });
        const said = reply.result?.content[0]?.text ?? reply.error?.message ?? "";
        expect(reply.result?.isError ?? Boolean(reply.error), said).toBe(true);
        expect(said).toMatch(message);
      }
      // Nothing changed: still version 2's one rule.
      expect((await passagesIn(writer.orgId)).map((r) => r.version)).toEqual([2]);
    });
  });

  it("lists both tools as read-only, asking the model to cite", async () => {
    const res = await exports.default.fetch("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        Authorization: `Bearer ${harbor.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
    const text = await res.text();
    const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
    const tools = (JSON.parse(json) as { result: { tools: { name: string; description: string; annotations: Record<string, boolean> }[] } }).result.tools;
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    expect(tools.find((t) => t.name === "search_sales_policy")!.description).toMatch(/cite every rule/);
  });
});
