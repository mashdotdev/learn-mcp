// search_sales_policy and find_products (step 8, prompt 5), called through
// /mcp the way Claude and ChatGPT call them, against your step-08-dev branch.
// Embeddings come from the test embedder (vitest.config.ts sets
// EMBEDDINGS=test), so no call reaches Workers AI.
//
// Three companies: Harbor has the Harbor policies and an embedded catalogue;
// Empty has nothing loaded; Stale has policies embedded by another model.
// Everything is deleted at the end. The cross-tenant suite
// (test/tenancy/cross-tenant.test.ts) checks that no company's search ever
// returns another company's passage.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../src/demo-data";
import { EMBEDDING_MODEL, TEST_EMBEDDING_MODEL } from "../src/embeddings";
import { decide, THRESHOLDS, thresholdsFor } from "../src/retrieval";
import { callTool, type ToolReply } from "./mcp";
import { connectNewUser } from "./oauth";
import { withOwnerDb } from "./owner-db";
import { embedProducts, loadPolicy, loadPolicySet } from "./policy-fixtures";

type Passage = { document: string; title: string; line: number; text: string; similarity: number };
type Product = { name: string; category: string; list_price: number; description: string; similarity: number };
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

describe.skipIf(!env.DATABASE_URL)("search tools", () => {
  let harbor: { token: string; orgId: string };
  let empty: { token: string; orgId: string };
  let stale: { token: string; orgId: string };

  beforeAll(async () => {
    harbor = await connectNewUser("Harbor Policy Admin");
    empty = await connectNewUser("Empty Policy Admin");
    stale = await connectNewUser("Stale Policy Admin");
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
    const orgs = [harbor?.orgId, empty?.orgId, stale?.orgId].filter(Boolean);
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
      expect(reply.result?.content[0]?.text).toContain("Harbor Foods: Discount policy, line 5");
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
      expect(reply.result?.structuredContent?.message).toMatch(/re-embed/);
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
      expect(reply.result?.structuredContent?.message).toMatch(/npm run embed/);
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
