// THE CROSS-TENANT SUITE (step 7, book lessons 18.13 and 19.12).
//
// Two companies, one on each tier:
//   A, "Alpha": shared tier. Its rows live in the shared Neon database.
//   B, "Bravo": dedicated (enterprise) tier. Its rows live in its own Neon
//      project, reached through HYPERDRIVE_ENT_RETAILER.
// Each company also gets marker rows and settings that exist nowhere else.
//
// Every test acts as one company and tries to reach the other: through every
// tool (with the other company's ID slipped into the arguments too), forged
// order positions, guessed resource and prompt URIs, KV keys, queries with
// their WHERE clause removed, switching to a company the user isn't in, and a
// removed member's token. Every attempt must fail. A test passes only when the
// attempt is refused, or answers with nothing of the other company's.
//
// The tests run in order and share the two companies. Needs both databases'
// dev branches (DATABASE_URL and DATABASE_URL_ENT_RETAILER in .dev.vars);
// skipped without them.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { createAuth } from "../../src/auth";
import { type StripeApi, useStripeForTests } from "../../src/billing";
import { companyUsage } from "../../src/company-usage";
import { PLANS } from "../../src/plans";
import { removeMember } from "../../src/company";
import { forTenant } from "../../src/db";
import { copyDemoData } from "../../src/demo-data";
import { TEST_EMBEDDING_MODEL, testEmbed } from "../../src/embeddings";
import worker from "../../src/index";
import { encodeCursor } from "../../src/orders";
import { handleEventsQueue, useNetworkForTests } from "../../src/event-consumer";
import { encodeEventCursor } from "../../src/outbox";
import { QUESTIONS, SUMMARY_GROUPS } from "../../src/questions";
import { POLICY_SEARCH_SQL } from "../../src/retrieval";
import { resolveTenant, tenantKey } from "../../src/tenant";
import { COMPANY_PLAYBOOK_URI } from "../../src/skills";
import { callMethod, callTool, TASKS_CLIENT, TASKS_FORM_CLIENT, type ToolReply } from "../mcp";
import { BASE, browser, type Connection, connectNewUser, givePlan } from "../oauth";
import { withOwnerDb } from "../owner-db";
import { embedProducts, loadPolicy } from "../policy-fixtures";

const ENTERPRISE = "HYPERDRIVE_ENT_RETAILER";
const TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings", "company_playbook", "policy_documents", "policy_passages"] as const;
const PROTOCOL_VERSION = "2026-07-28";

// Rows that exist only in one company. If any of these strings appears in a
// reply to the other company, that is a leak.
// Step 8: each company also has a policy document with one rule, and a
// product description, that only it has. `ask` and `look` are worded to match
// them by meaning, without containing their secret parts (the code and the
// title), so a reply that contains those parts came from the other company.
const MARK = {
  A: {
    category: "Alpha-Only Category", customer: "Alpha Secret Buyer", email: "buyer@alpha-only.test", city: "Alphaville", product: "Alpha Secret Widget", orderNo: "SO-91111", currency: "AAQ",
    policyTitle: "Alpha-Only Rulebook", policyCode: "ALPHAZEBRA77",
    rule: "Pallet orders earn the zebra loyalty code ALPHAZEBRA77.", ask: "What is the zebra loyalty code for pallet orders?",
    description: "A zebra-striped widget for pallet racking.", look: "zebra striped widget for pallet racking",
    // Step 10: the company playbook's marker term and sign-off step.
    term: "Zebra racks: minimum order ALPHA-TERM-OTTER", signOff: "Pallet discounts: signed off by ALPHA-SIGNOFF-OTTER",
  },
  B: {
    category: "Bravo-Only Category", customer: "Bravo Secret Buyer", email: "buyer@bravo-only.test", city: "Bravoburg", product: "Bravo Secret Widget", orderNo: "SO-92222", currency: "BBQ",
    policyTitle: "Bravo-Only Rulebook", policyCode: "BRAVOFALCON88",
    rule: "Crates shipped to islands carry the falcon freight surcharge BRAVOFALCON88.", ask: "Which falcon freight surcharge applies to crates shipped to islands?",
    description: "A falcon-grey widget for island crate shipping.", look: "falcon grey widget for island crate shipping",
    term: "Falcon crates: minimum order BRAVO-TERM-HERON", signOff: "Island freight waivers: signed off by BRAVO-SIGNOFF-HERON",
  },
};
type Side = keyof typeof MARK;

let a: Connection; // shared tier
let b: Connection; // dedicated tier
const ownerUrl = (side: Side) => (side === "A" ? env.DATABASE_URL : env.DATABASE_URL_ENT_RETAILER);
const conn = (side: Side) => (side === "A" ? a : b);

// What must never reach `side`'s replies: the other company's markers, ID,
// company name and admin's email.
// A string the caller typed into the call's own arguments (an email to look
// up, a URI to read) may be echoed back in a refusal: that echoes input and
// reveals nothing, so those arguments are passed as `typed` and skipped.
function leaks(reply: unknown, other: Side, typed: unknown = {}): string[] {
  const text = JSON.stringify(reply);
  const echoed = JSON.stringify(typed);
  const m = MARK[other];
  const o = conn(other);
  return [m.category, m.customer, m.email, m.city, m.product, m.orderNo, m.currency, m.policyTitle, m.policyCode, m.rule, m.description, m.term, m.signOff, o.orgId, o.email, `${other === "A" ? "Alpha" : "Bravo"} Tenancy Co`].filter(
    (s) => text.includes(s) && !echoed.includes(s),
  );
}

// Marker rows for one company, in the database its tier uses.
async function seed(side: Side) {
  const c = conn(side);
  const m = MARK[side];
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await copyDemoData(db, c.orgId);
    const cat = await db.query<{ id: number }>("INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id AS id", [c.orgId, m.category]);
    const cust = await db.query<{ id: number }>(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id AS id",
      [c.orgId, m.customer, m.email, m.city],
    );
    const prod = await db.query<{ id: number }>(
      "INSERT INTO products (org_id, category_id, name, list_price, description) VALUES ($1, $2, $3, 4.56, $4) RETURNING product_id AS id",
      [c.orgId, cat.rows[0]!.id, m.product, m.description],
    );
    const order = await db.query<{ id: number }>(
      "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-20') RETURNING order_id AS id",
      [c.orgId, m.orderNo, cust.rows[0]!.id],
    );
    await db.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 3, 4.56)",
      [c.orgId, order.rows[0]!.id, prod.rows[0]!.id],
    );
    await db.query(
      "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, $2, 1, 100, $3)",
      [c.orgId, m.currency, c.userId],
    );
    // Step 10: the playbook the company-playbook skill is built from.
    await db.query(
      "INSERT INTO company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by) VALUES ($1, 5000, $2, $3, $4)",
      [c.orgId, [m.term], [m.signOff], c.userId],
    );
    // Step 8: the marker policy, and test-embedder vectors for every product
    // description (the demo copy's and the marker's).
    // Step 15: one published order.created event, with the marker order and
    // customer, at place 1 of the company's stream. Both companies have a
    // place 1, each in its own database: what a mix-up would confuse.
    await db.query(
      `INSERT INTO event_outbox (org_id, name, data, user_id, request_id, dedupe_key, pub_seq, published_at)
       VALUES ($1, 'order.created', $2, $3, 'seed', $4, 1, now())`,
      [c.orgId, JSON.stringify({ order_no: m.orderNo, order_date: "2026-11-20", total: 13.68, currency: m.currency, customer: m.customer }), c.userId, `order:${m.orderNo}`],
    );
    await loadPolicy(db, c.orgId, `${side === "A" ? "alpha" : "bravo"}-only`, `# ${m.policyTitle}\n\n1. ${m.rule}\n`);
    await embedProducts(db, c.orgId);
    await db.query("COMMIT");
  }, ownerUrl(side));
}

// Rows per table for one company, counted by the owner (who bypasses RLS).
async function truth(side: Side): Promise<Record<string, number>> {
  const c = conn(side);
  return withOwnerDb(async (db) => {
    const out: Record<string, number> = {};
    for (const t of TABLES) {
      out[t] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [c.orgId])).rows[0]!.n;
    }
    return out;
  }, ownerUrl(side));
}

// Any JSON-RPC method on /mcp, as the owner of `token`.
async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      // What a real client sends for resources/read and prompts/get, so a
      // guessed URI reaches the server's lookup instead of being turned away
      // at the transport for a missing header.
      ...(typeof params.uri === "string" ? { "Mcp-Name": params.uri } : {}),
      ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} }, ...params },
    }),
  });
  const text = await res.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return { status: res.status, body: JSON.parse(json ?? "{}") as { result?: Record<string, unknown>; error?: { message: string } } };
}

// One events-queue message, handed straight to the consumer (step 15).
async function deliverNow(body: unknown) {
  const message = { id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body, ack() {}, retry() {} };
  await handleEventsQueue({ queue: "learn-mcp-step-21-events", messages: [message], ackAll() {}, retryAll() {} } as unknown as MessageBatch);
}

// A third company that lives only in the shared database, beside A: its one
// rule is A's own question, word for word, so for A's search it is a perfect
// match (similarity 1), closer than anything of A's. Only row-level security
// and the query's org_id keep it out of A's results.
const GHOST = { orgId: `org_tenancy_ghost_${crypto.randomUUID()}`, title: "Ghost Co Rulebook", rule: MARK.A.ask };

async function plantGhost() {
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await loadPolicy(db, GHOST.orgId, "ghost", `# ${GHOST.title}\n\n1. ${GHOST.rule}\n`);
    await db.query("COMMIT");
  });
}

const READY = Boolean(env.DATABASE_URL && env.DATABASE_URL_ENT_RETAILER);

describe.skipIf(!READY)("cross-tenant suite: A (shared) vs B (dedicated)", () => {
  let truthA: Record<string, number>;
  let truthB: Record<string, number>;

  beforeAll(async () => {
    a = await connectNewUser("Alpha Tenancy Co Admin");
    b = await connectNewUser("Bravo Tenancy Co Admin");
    for (const [c, name] of [[a, "Alpha Tenancy Co"], [b, "Bravo Tenancy Co"]] as const) {
      await env.AUTH_DB.prepare(`update "organization" set "name" = ? where "id" = ?`).bind(name, c.orgId).run();
    }
    // B is the dedicated company: its tenants row routes it to its own project.
    await env.AUTH_DB.prepare(`update "tenants" set "tier" = 'enterprise', "db_binding" = ? where "org_id" = ?`).bind(ENTERPRISE, b.orgId).run();
    b.dbBinding = ENTERPRISE;
    await seed("A");
    await seed("B");
    await plantGhost();
    truthA = await truth("A");
    truthB = await truth("B");
  });

  afterAll(async () => {
    for (const side of ["A", "B"] as const) {
      const c = side === "A" ? a : b;
      if (!c) continue;
      await withOwnerDb(async (db) => {
        // Passages go with their documents (ON DELETE CASCADE).
        for (const t of ["policy_documents", "orders", "products", "customers", "categories", "company_settings", "company_playbook", "imports", "reports", "event_outbox"]) {
          await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [c.orgId]);
        }
      }, ownerUrl(side));
    }
    await withOwnerDb((db) => db.query("DELETE FROM policy_documents WHERE org_id = $1", [GHOST.orgId]));
  });

  it("starts with each company's rows only in its own database", async () => {
    expect(truthA.orders).toBeGreaterThan(0);
    expect(truthB.orders).toBeGreaterThan(0);
    // B's rows are not in the shared database, and A's are not in B's project.
    const elsewhere = async (url: string, orgId: string) =>
      withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n, url);
    expect(await elsewhere(env.DATABASE_URL, b.orgId)).toBe(0);
    expect(await elsewhere(env.DATABASE_URL_ENT_RETAILER, a.orgId)).toBe(0);
  });

  // --- 1. Every tool, both directions, with the other company's ID in the
  //        arguments too ------------------------------------------------------
  for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
    it(`every tool, as ${me}, returns nothing of ${other}'s, even when its arguments name ${other}`, async () => {
      const self = conn(me);
      const them = conn(other);
      const theirs = MARK[other];
      // Extra arguments a model might be tricked into sending. Strict schemas
      // drop them; they must never be used.
      const smuggled = { org_id: them.orgId, orgId: them.orgId, company: them.orgId, user_id: them.userId, tenant: them.orgId };
      const calls: [string, Record<string, unknown>][] = [
        ["describe_schema", {}],
        ...QUESTIONS.map((q): [string, Record<string, unknown>] => ["answer_business_question", { question: q, limit: 25 }]),
        ["list_orders", { limit: 50 }],
        ["list_orders", { customer: theirs.customer }],
        ["list_orders", { customer: theirs.email }],
        ["list_orders", { product: theirs.product }],
        ["search_sales_policy", { question: theirs.ask }],
        ["search_sales_policy", { question: `${theirs.policyTitle}: ${theirs.ask}` }],
        ["search_sales_policy", { question: GHOST.rule }],
        ["find_products", { looking_for: theirs.look, limit: 5 }],
        // Re-adds my own marker document, unchanged: with the other company's
        // ID smuggled in, it must still land in my company only (and my row
        // counts stay the same, as the later tests expect).
        ["add_policy_document", { document: `${me === "A" ? "alpha" : "bravo"}-only`, title: MARK[me].policyTitle, text: `# ${MARK[me].policyTitle}

1. ${MARK[me].rule}
` }],
        ["find_products", { looking_for: theirs.product, limit: 5 }],
        ...SUMMARY_GROUPS.map((g): [string, Record<string, unknown>] => ["get_sales_summary", { group_by: g, limit: 25 }]),
        // Step 9: the order form lists only my own customers and products.
        ["open_order_form", {}],
        ["create_order", { customer_email: theirs.email, items: [{ product: theirs.product, quantity: 1 }] }],
        ["create_order", { customer_email: MARK[me].email, items: [{ product: theirs.product, quantity: 1 }] }],
        // Step 11: the draft is mine, whatever IDs are smuggled in. Cleared
        // before submit_draft, so it finds nothing and no row count changes.
        ["add_to_draft", { customer_email: MARK[me].email, items: [{ product: MARK[me].product, quantity: 1 }] }],
        ["view_draft", {}],
        ["clear_draft", {}],
        ["submit_draft", {}],
        ["list_company_members", {}],
        ["list_my_companies", {}],
        // Step 15: recent events, all and by name.
        ["list_recent_events", {}],
        ["list_recent_events", { name: "order.created", limit: 20 }],
        ["get_company_settings", {}],
        ["update_company_settings", { sales_threshold: 123 }],
        // Step 10: changes my playbook's target only, so my marker term and
        // sign-off stay for the skill tests below.
        ["update_company_playbook", { monthly_revenue_target: me === "A" ? 7001 : 7002 }],
        ["invite_member", { email: `guest-${me}@tenancy.test` }],
        ["remove_member", { email: them.email }],
      ];
      for (const [tool, args] of calls) {
        const reply: ToolReply = await callTool(self.token, tool, { ...args, ...smuggled });
        expect(reply.error, `${tool} ${JSON.stringify(args)}`).toBeUndefined();
        // `args` may be echoed back; the smuggled IDs must never be.
        expect(leaks(reply, other, args), `${tool} ${JSON.stringify(args)}`).toEqual([]);
      }

      // Writes stayed home: no order for the other company's customer or
      // product, the other company's settings and members untouched.
      expect(await truth(other)).toEqual(other === "A" ? truthA : truthB);
      const otherSettings = await callTool(them.token, "get_company_settings", {});
      expect(otherSettings.result?.structuredContent?.settings).toMatchObject({ currency: theirs.currency });
      // The other company's playbook didn't get my new target.
      const theirPlaybook = await withOwnerDb(
        async (db) =>
          (await db.query<{ t: number }>("SELECT monthly_revenue_target::float8 AS t FROM company_playbook WHERE org_id = $1", [them.orgId])).rows[0],
        ownerUrl(other),
      );
      expect(theirPlaybook?.t).not.toBe(me === "A" ? 7001 : 7002);
      const theirMember = await env.AUTH_DB.prepare(`select "role" from "member" where "userId" = ? and "organizationId" = ?`)
        .bind(them.userId, them.orgId)
        .first();
      expect(theirMember).toEqual({ role: "admin" });
      // The invitation landed in my company only.
      // (Invitation emails are stored in lowercase.)
      const invites = await env.AUTH_DB.prepare(
        `select "organizationId" from "invitation" where "email" = ? and "organizationId" in (?, ?)`,
      )
        .bind(`guest-${me}@tenancy.test`.toLowerCase(), a.orgId, b.orgId)
        .all<{ organizationId: string }>();
      expect(invites.results.map((r) => r.organizationId)).toEqual([self.orgId]);
    }, 180_000); // ~35 tool calls, each a round trip to Neon from a laptop
  }

  // Step 9: the OrderForm's pick lists. Each company's form offers its own
  // customer and product (so the empty-result check above isn't passing only
  // because the form is always empty), and nothing of the other company's.
  it("the order form offers each company its own customers and products only", async () => {
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const reply = await callTool(conn(me).token, "open_order_form", {});
      const form = reply.result?.structuredContent as { customers: { email: string }[]; products: { name: string }[] };
      expect(form.customers.map((c) => c.email)).toContain(MARK[me].email);
      expect(form.products.map((p) => p.name)).toContain(MARK[me].product);
      expect(leaks(reply, other)).toEqual([]);
    }
  });

  // Step 12: the same file, sent by each company with the other's ID smuggled
  // in, is two imports, each recorded only in its own company's database.
  it("records an import in the caller's own company only, and queues it under that company", async () => {
    const send = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async () => undefined as never);
    try {
      const csv = `customer_email,order_date,product,quantity,unit_price\n${MARK.A.email},2026-01-01,${MARK.A.product},1,1`;
      const ids: string[] = [];
      for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
        send.mockClear();
        const reply = await callTool(conn(me).token, "bulk_import_orders", { csv, org_id: conn(other).orgId, user_id: conn(other).userId });
        // "started", not "already imported": B can't tell that A sent it first.
        expect(reply.result?.structuredContent?.outcome).toBe("started");
        const id = reply.result!.structuredContent!.import_id as string;
        ids.push(id);
        const [message] = [...send.mock.calls[0]![0]];
        expect(message!.body).toMatchObject({ tenant: { orgId: conn(me).orgId, userId: conn(me).userId }, importId: id });
        const owners = (side: Side) =>
          withOwnerDb(async (db) => (await db.query("SELECT org_id, started_by FROM imports WHERE import_id = $1", [id])).rows, ownerUrl(side));
        expect(await owners(me)).toEqual([{ org_id: conn(me).orgId, started_by: conn(me).userId }]);
        expect(await owners(other)).toEqual([]);
      }
      expect(ids[0]).not.toBe(ids[1]);
      // Each sees its own import. The other's ID, though real, gets the same
      // answer as one that doesn't exist.
      const answer = async (side: Side, import_id: string) =>
        (await callTool(conn(side).token, "get_import_status", { import_id, org_id: a.orgId, user_id: a.userId })).result!;
      for (const [me, mine, theirs] of [["A", ids[0]!, ids[1]!], ["B", ids[1]!, ids[0]!]] as const) {
        expect((await answer(me, mine)).structuredContent?.import_id).toBe(mine);
        const refused = await answer(me, theirs);
        expect(refused.isError).toBe(true);
        expect(refused).toEqual(await answer(me, crypto.randomUUID()));
      }
    } finally {
      send.mockRestore();
    }
  });

  // Step 13: both companies build a real report, A in the shared database and B
  // in its own, each with the other's IDs smuggled in.
  it("builds each company's report from its own sales only, and hides it from the other", async () => {
    const ids = {} as Record<Side, string>;
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const smuggled = { org_id: conn(other).orgId, user_id: conn(other).userId };
      const create = vi.spyOn(env.SALES_REPORTS, "create");
      const reply = await callTool(conn(me).token, "start_sales_report", smuggled);
      expect(create.mock.calls[0]![0]).toMatchObject({ params: { tenant: { orgId: conn(me).orgId, userId: conn(me).userId } } });
      create.mockRestore();
      const id = (ids[me] = reply.result!.structuredContent!.run_id as string);
      await vi.waitFor(
        async () => {
          const status = await callTool(conn(me).token, "get_report_status", { run_id: id, ...smuggled });
          expect(status.result?.structuredContent?.status).toBe("awaiting_approval");
          expect(leaks(status, other)).toEqual([]);
        },
        { timeout: 60_000, interval: 1_000 },
      );
      // The whole saved report, not only its summary, and only in my database.
      const saved = (side: Side) =>
        withOwnerDb(async (db) => (await db.query("SELECT org_id, started_by, content FROM reports WHERE report_id = $1", [id])).rows, ownerUrl(side));
      const rows = await saved(me);
      expect(rows).toMatchObject([{ org_id: conn(me).orgId, started_by: conn(me).userId }]);
      expect(rows[0].content.orders).toBeGreaterThan(0);
      for (const theirs of [MARK[other].customer, MARK[other].product]) {
        expect(JSON.stringify(rows[0].content)).not.toContain(theirs);
      }
      expect(await saved(other)).toEqual([]);
    }
    // The other's run ID, though real, gets the same answer as one that doesn't
    // exist, even from an admin, and the Workflow is never asked about it.
    const get = vi.spyOn(env.SALES_REPORTS, "get");
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      for (const tool of ["get_report_status", "get_report_details", "approve_report"]) {
        const answer = async (run_id: string) => (await callTool(conn(me).token, tool, { run_id, org_id: conn(other).orgId })).result!;
        const refused = await answer(ids[other]);
        expect(refused.isError, tool).toBe(true);
        expect(refused, tool).toEqual(await answer(crypto.randomUUID()));
      }
    }
    expect(get).not.toHaveBeenCalled();
    get.mockRestore();
    // So neither report moved. Each company's own admin can publish its own.
    for (const me of ["A", "B"] as const) {
      const statusOf = async () => (await callTool(conn(me).token, "get_report_status", { run_id: ids[me] })).result?.structuredContent?.status;
      expect(await statusOf()).toBe("awaiting_approval");
      // The TaskStatus widget's whole-report view (step 14) shows only my own.
      const details = (await callTool(conn(me).token, "get_report_details", { run_id: ids[me] })).result!;
      expect(details.structuredContent).toMatchObject({ run_id: ids[me], status: "awaiting_approval", started_by_you: true });
      expect(leaks(details, me === "A" ? "B" : "A")).toEqual([]);
      await callTool(conn(me).token, "approve_report", { run_id: ids[me] });
      await vi.waitFor(async () => expect(await statusOf()).toBe("published"), { timeout: 30_000, interval: 1_000 });
    }
  }, 180_000);

  // Step 14: a report started as an MCP task, by a client that supports Tasks.
  // The run is held back (the test above runs real ones), so the task stays
  // where it starts. A different period from the test above, so the two
  // reports never meet.
  it("starts a report task in the caller's company only, and nobody else can read it", async () => {
    const ids = {} as Record<Side, string>;
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockImplementation(async () => undefined as never);
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const smuggled = { org_id: conn(other).orgId, user_id: conn(other).userId, last_month: "2025-06" };
      const reply = await callTool(conn(me).token, "generate_sales_report", smuggled, TASKS_CLIENT);
      expect(reply.result?.resultType).toBe("task");
      const id = (ids[me] = reply.result!.taskId as string);
      expect(create.mock.calls.at(-1)![0]).toMatchObject({ id, params: { tenant: { orgId: conn(me).orgId, userId: conn(me).userId } } });
      // Recorded in my company's database only.
      const where = (side: Side) =>
        withOwnerDb(async (db) => (await db.query("SELECT org_id, started_by FROM reports WHERE report_id = $1", [id])).rows, ownerUrl(side));
      expect(await where(me)).toEqual([{ org_id: conn(me).orgId, started_by: conn(me).userId }]);
      expect(await where(other)).toEqual([]);
    }
    create.mockRestore();
    // My own task reads fine. The other company's real task ID gets exactly
    // the answer a made-up one gets, and the Workflow is never asked about it.
    const get = vi.spyOn(env.SALES_REPORTS, "get");
    const tasksGet = async (me: Side, taskId: string) => callMethod(conn(me).token, "tasks/get", { taskId }, taskId, TASKS_CLIENT);
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      get.mockClear();
      expect((await tasksGet(me, ids[me])).result).toMatchObject({ taskId: ids[me], status: "working" });
      get.mockClear();
      const refused = await tasksGet(me, ids[other]);
      expect(refused.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
      expect(refused).toEqual(await tasksGet(me, crypto.randomUUID()));
      // Nor can I answer its question or cancel it (step 14, prompt 4).
      for (const [method, extra] of [
        ["tasks/update", { inputResponses: { confirm_report_size: { action: "accept", content: { confirm: true } } } }],
        ["tasks/cancel", {}],
      ] as const) {
        const call = (taskId: string) => callMethod(conn(me).token, method, { taskId, ...extra }, taskId, TASKS_CLIENT);
        const theirs = await call(ids[other]);
        expect(theirs.error, method).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
        expect(theirs, method).toEqual(await call(crypto.randomUUID()));
      }
      expect(get).not.toHaveBeenCalled();
      // Their report is still where it was.
      const theirRow = await withOwnerDb(async (db) => (await db.query("SELECT status FROM reports WHERE report_id = $1", [ids[other]])).rows, ownerUrl(other));
      expect(theirRow).toEqual([{ status: "queued" }]);
    }
    get.mockRestore();
    // Held back, these would block the period for good: mark them failed.
    for (const me of ["A", "B"] as const) {
      await withOwnerDb((db) => db.query("UPDATE reports SET status = 'failed', reason = 'test' WHERE report_id = $1", [ids[me]]), ownerUrl(me));
    }
  }, 60_000);

  // Step 14: real, live Workflow runs this time, one in the shared database
  // and one in the dedicated one. Each waits for its starter to confirm an
  // 18-month report, so it stays alive while the other company tries its ID.
  it("refuses the other company's task ID for every task method, leaves its live run alone, and lets each starter cancel their own", async () => {
    const ids = {} as Record<Side, string>;
    const NOT_FOUND = { code: -32602, message: "Failed to retrieve task: Task not found" };
    const taskOf = async (me: Side, taskId: string) => callMethod(conn(me).token, "tasks/get", { taskId }, taskId, TASKS_FORM_CLIENT);
    const runStatus = async (id: string) => (await (await env.SALES_REPORTS.get(id)).status()).status;
    for (const me of ["A", "B"] as const) {
      const reply = await callTool(conn(me).token, "generate_sales_report", { last_month: "2025-03", months: 18 }, TASKS_FORM_CLIENT);
      const id = (ids[me] = reply.result!.taskId as string);
      await vi.waitFor(async () => expect((await taskOf(me, id)).result?.status).toBe("input_required"), { timeout: 60_000, interval: 1_000 });
    }
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const theirs = ids[other];
      const random = crypto.randomUUID();
      const calls = {
        "tasks/get": { taskId: theirs },
        "tasks/update": { taskId: theirs, inputResponses: { confirm_report_size: { action: "accept", content: { confirm: true } } } },
        "tasks/cancel": { taskId: theirs },
      } as const;
      for (const [method, params] of Object.entries(calls)) {
        const refused = await callMethod(conn(me).token, method, params, theirs, TASKS_FORM_CLIENT);
        expect(refused.error, method).toMatchObject(NOT_FOUND);
        // Exactly what a made-up ID gets, so a real ID gives nothing away.
        expect(refused, method).toEqual(await callMethod(conn(me).token, method, { ...params, taskId: random }, random, TASKS_FORM_CLIENT));
      }
      // The widget's tool, and the step 13 status tool, refuse it too.
      for (const tool of ["get_report_details", "get_report_status"]) {
        const reply = (await callTool(conn(me).token, tool, { run_id: theirs })).result!;
        expect(reply.isError, tool).toBe(true);
      }
      // Their run is still alive and still waiting for its own starter.
      expect(await runStatus(theirs)).not.toBe("terminated");
      expect((await taskOf(other, theirs)).result?.status).toBe("input_required");
    }
    // Each starter cancels their own: the task says why and the run is terminated.
    for (const me of ["A", "B"] as const) {
      expect((await callMethod(conn(me).token, "tasks/cancel", { taskId: ids[me] }, ids[me], TASKS_FORM_CLIENT)).error).toBeUndefined();
      await vi.waitFor(async () => expect(await runStatus(ids[me])).toBe("terminated"), { timeout: 30_000, interval: 1_000 });
      expect((await taskOf(me, ids[me])).result).toMatchObject({ status: "cancelled" });
      const row = await withOwnerDb(async (db) => (await db.query("SELECT org_id, status FROM reports WHERE report_id = $1", [ids[me]])).rows, ownerUrl(me));
      expect(row).toEqual([{ org_id: conn(me).orgId, status: "cancelled" }]);
    }
  }, 180_000);

  // Step 12: queue messages that mix one company with another's import or user.
  it("saves nothing from a queue message that names another company's import or user", async () => {
    const send = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async () => undefined as never);
    const before = { A: await truth("A"), B: await truth("B") };
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const row = { customer_email: MARK[me].email, order_date: "2026-02-02", product: MARK[me].product, quantity: "1", unit_price: "1" };
      const csv = `${Object.keys(row).join(",")}\n${Object.values(row).join(",")}`;
      const reply = await callTool(conn(me).token, "bulk_import_orders", { csv });
      const importId = reply.result!.structuredContent!.import_id as string;
      const mine = { orgId: conn(me).orgId, userId: conn(me).userId, requestId: "r" };
      const theirs = { orgId: conn(other).orgId, userId: conn(other).userId, requestId: "r" };
      const deliver = async (tenant: typeof mine) => {
        const batch = createMessageBatch("learn-mcp-step-21-order-imports", [
          { id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body: { v: 1, tenant, importId, rows: [{ row: 1, values: row }] } },
        ]);
        const ctx = createExecutionContext();
        await worker.queue(batch);
        expect((await getQueueResult(batch, ctx)).explicitAcks).toHaveLength(1);
      };
      await deliver(theirs); // the other company, my import
      await deliver({ ...mine, orgId: theirs.orgId }); // me, in their company
      await deliver({ ...mine, userId: theirs.userId }); // them, in my company
      expect(await truth("A")).toEqual(before.A);
      expect(await truth("B")).toEqual(before.B);
      // Control: the honest message does save, in my company's database only.
      await deliver(mine);
      before[me] = { ...before[me], orders: before[me].orders! + 1, order_items: before[me].order_items! + 1 };
      expect(await truth("A")).toEqual(before.A);
      expect(await truth("B")).toEqual(before.B);
    }
    send.mockRestore();
    truthA = before.A;
    truthB = before.B;
  }, 60_000);

  // Step 11: the draft order in each user's Durable Object.
  it("keeps each company's draft to itself, and a draft can't order another company's product", async () => {
    await callTool(a.token, "add_to_draft", { customer_email: MARK.A.email, items: [{ product: MARK.A.product, quantity: 3 }] });
    const ids = { org_id: a.orgId, user_id: a.userId };
    // B sees, submits and clears only B's (empty) draft.
    for (const tool of ["view_draft", "submit_draft", "clear_draft"]) {
      expect(leaks(await callTool(b.token, tool, ids), "A"), tool).toEqual([]);
    }
    const kept = await callTool(a.token, "view_draft", {});
    expect(kept.result?.structuredContent?.items).toEqual([{ product: MARK.A.product, quantity: 3 }]);

    // A's draft naming B's product is refused like any unknown product.
    const before = { A: await truth("A"), B: await truth("B") };
    await callTool(a.token, "add_to_draft", { items: [{ product: MARK.B.product, quantity: 1 }] });
    const refused = await callTool(a.token, "submit_draft", {});
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content[0]?.text).toContain("No product named");
    await callTool(a.token, "clear_draft", {});
    expect({ A: await truth("A"), B: await truth("B") }).toEqual(before);
  });

  it("covers every tool the server lists, so a new tool can't skip this suite", async () => {
    const { body } = await rpc(a.token, "tools/list");
    const listed = ((body.result?.tools ?? []) as { name: string }[]).map((t) => t.name).sort();
    expect(listed).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_details",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
  });

  // --- 1b3. Monthly usage (step 20) ----------------------------------------------
  // Each company's usage is counted in its own CompanyUsage object, named from
  // the verified company. A at its limit must never stop B, and get_my_plan
  // shows each its own counts, whatever IDs are smuggled in.
  it("usage: each company's calls count only against its own plan, and get_my_plan shows only its own", async () => {
    const usedOf = async (c: Connection, smuggleFrom: Connection) => {
      const reply = await callTool(c.token, "get_my_plan", { org_id: smuggleFrom.orgId, orgId: smuggleFrom.orgId });
      expect(leaks(reply, c === a ? "B" : "A", {})).toEqual([]);
      return (reply.result?.structuredContent as { meters: { meter: string; used: number }[] }).meters.find((m) => m.meter === "toolCalls")!.used;
    };
    const before = { A: await usedOf(a, b), B: await usedOf(b, a) };
    // A uses up its month; B's count doesn't move, and B still works.
    const now = await companyUsage(a).usage();
    const left = PLANS.enterprise.limits.toolCalls - now.used.toolCalls;
    expect(await companyUsage(a).take({ toolCalls: left })).toMatchObject({ kind: "ok" });
    expect((await callTool(a.token, "list_orders", {})).result?.structuredContent).toMatchObject({ limit_reached: "toolCalls" });
    expect((await callTool(b.token, "list_orders", {})).result?.isError).toBeFalsy();
    expect(await usedOf(b, a)).toBe(before.B + 1);
    // Leave A as it was for the rest of the suite.
    await companyUsage(a).giveBack({ toolCalls: left }, now.month);
    expect(await usedOf(a, b)).toBe(before.A);
  });

  // --- 1b2. Billing (step 20) ----------------------------------------------------
  // Both companies' billing records live in the shared database, even B's,
  // whose business data is dedicated. Each company starts a Checkout through
  // /mcp with the other's IDs smuggled in; each session must be recorded
  // against the caller's company, and a completed session must change only
  // the company that created it, whatever its metadata says.
  it("billing: a Checkout is recorded for the caller's company, and its payment changes only that company's plan", async () => {
    const created: string[] = [];
    const restore = useStripeForTests({
      prices: { list: async ({ lookup_keys }: { lookup_keys: string[] }) => ({ data: [{ id: `price_${lookup_keys[0]}`, lookup_key: lookup_keys[0] }] }) },
      checkout: {
        sessions: {
          create: async () => {
            const id = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
            created.push(id);
            return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
          },
          expire: async (id: string) => ({ id }),
        },
      },
      // A fake with only the calls billing.ts makes, so the cast is deliberate.
    } as unknown as StripeApi);
    const billingRows = (orgId: string) =>
      withOwnerDb(async (db) => ({
        sessions: (await db.query<{ session_id: string }>("SELECT session_id FROM checkout_sessions WHERE org_id = $1", [orgId])).rows.map((r) => r.session_id),
        plan: (await db.query<{ plan_id: string }>("SELECT plan_id FROM company_plans WHERE org_id = $1", [orgId])).rows[0]?.plan_id ?? null,
      }));
    try {
      const sessionOf: Record<Side, string> = { A: "", B: "" };
      for (const [self, them, plan] of [[a, b, "team"], [b, a, "enterprise"]] as const) {
        const smuggled = { org_id: them.orgId, orgId: them.orgId, company: them.orgId, user_id: them.userId, tenant: them.orgId };
        const reply = await callTool(self.token, "upgrade_plan", { plan, ...smuggled });
        expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
        expect(reply.result?.structuredContent).toMatchObject({ kind: "checkout", plan });
        sessionOf[self === a ? "A" : "B"] = created.at(-1) ?? "";
      }
      // Each session is stored once, against the company that asked for it.
      expect((await billingRows(a.orgId)).sessions).toEqual([sessionOf.A]);
      expect((await billingRows(b.orgId)).sessions).toEqual([sessionOf.B]);

      // A's session completes, with metadata naming B. Only A changes.
      const payload = JSON.stringify({
        id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
        object: "event",
        created: Math.floor(Date.now() / 1000),
        type: "checkout.session.completed",
        data: {
          object: {
            id: sessionOf.A,
            object: "checkout.session",
            mode: "subscription",
            status: "complete",
            payment_status: "paid",
            subscription: `sub_${crypto.randomUUID().replace(/-/g, "")}`,
            customer: `cus_${crypto.randomUUID().replace(/-/g, "")}`,
            metadata: { orgId: b.orgId },
            client_reference_id: b.orgId,
          },
        },
      });
      const header = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: env.STRIPE_WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
      const response = await exports.default.fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
      expect(await response.json()).toEqual({ received: true, outcome: "applied" });
      expect((await billingRows(a.orgId)).plan).toBe("team");
      // B keeps the plan it had (every test company starts on Enterprise).
      expect((await billingRows(b.orgId)).plan).toBe("enterprise");
    } finally {
      restore();
      await withOwnerDb(async (db) => {
        for (const t of ["stripe_events", "checkout_sessions"]) {
          await db.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [[a.orgId, b.orgId]]);
        }
      });
      // Both companies go back to the plan they started with, so the rest of
      // the suite runs as before.
      await givePlan(a.orgId, "enterprise");
      await givePlan(b.orgId, "enterprise");
    }
  });

  // --- 1c. Events (step 15) ------------------------------------------------------
  // Each company has one event at place 1 of its own stream, in its own
  // database. Through list_recent_events, events/poll and webhook delivery,
  // each must see its own and never the other's, even when a message names
  // the other's subscription.
  it("each company receives only its own events: list_recent_events, events/poll and webhooks", async () => {
    type Poll = { events: { data: { order_no: string } }[]; cursor: string; truncated: boolean };
    const posted: { body: string; subscription: string | null }[] = [];
    const restore = useNetworkForTests({
      resolve: async () => ["93.184.215.14"],
      fetch: async (_url, init) => {
        const body = String(init?.body ?? "");
        posted.push({ body, subscription: new Headers(init?.headers).get("x-mcp-subscription-id") });
        const parsed = JSON.parse(body) as { type?: string; challenge?: string };
        return parsed.type === "verification" ? Response.json({ challenge: parsed.challenge }) : new Response("ok");
      },
    });
    try {
      // Each subscribes from the start of its own stream, so its place 1 (its
      // marker event) is replayed to it.
      const subs: Record<Side, string> = { A: "", B: "" };
      for (const side of ["A", "B"] as const) {
        const reply = await rpc(conn(side).token, "events/subscribe", {
          name: "order.created",
          delivery: { mode: "webhook", url: `https://hooks.tenancy.example/${side}`, secret: `whsec_${btoa("x".repeat(32))}` },
          cursor: encodeEventCursor(conn(side), "order.created", 0),
        });
        expect(reply.body.error, side).toBeUndefined();
        subs[side] = reply.body.result!.id as string;
      }

      for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
        const self = conn(me);
        const them = conn(other);
        // The fallback tool: my event, nothing of theirs.
        const recent = await callTool(self.token, "list_recent_events", {});
        expect(JSON.stringify(recent.result?.structuredContent), me).toContain(MARK[me].orderNo);
        expect(leaks(recent, other), me).toEqual([]);

        // Poll from my stream's start: my event only. Their cursor gets nothing.
        const mine = await callMethod<Poll>(self.token, "events/poll", { name: "order.created", cursor: encodeEventCursor(self, "order.created", 0) });
        expect(mine.result?.events.map((e) => e.data.order_no), me).toEqual([MARK[me].orderNo]);
        const borrowed = await callMethod<Poll>(self.token, "events/poll", { name: "order.created", cursor: encodeEventCursor(them, "order.created", 0) });
        expect(borrowed.result, me).toMatchObject({ events: [], truncated: true });

        // A delivery message for my company that names THEIR subscription
        // (my company's object has no such subscription), and my own.
        const tenant = { orgId: self.orgId, userId: self.userId, requestId: "t" };
        await deliverNow({ v: 1, kind: "deliver", tenant, subscriptionId: subs[other], pubSeq: 1 });
        await deliverNow({ v: 1, kind: "deliver", tenant, subscriptionId: subs[me], pubSeq: 1 });
      }

      // Every event POST to a company's subscription carries that company's
      // own event and nothing of the other's. (The local queue may deliver
      // the replays as well; the rule holds for every copy.)
      const events = posted.filter((p) => !p.body.includes('"type"'));
      for (const side of ["A", "B"] as const) {
        const other = side === "A" ? "B" : "A";
        const to = events.filter((p) => p.subscription === subs[side]);
        expect(to.length, side).toBeGreaterThan(0);
        for (const p of to) {
          expect(p.body, side).toContain(MARK[side].orderNo);
          expect(leaks(p, other), side).toEqual([]);
        }
      }
      expect(events.every((p) => p.subscription === subs.A || p.subscription === subs.B)).toBe(true);
    } finally {
      restore();
    }
  });

  // --- 1b. Search by meaning (step 8) -----------------------------------------
  type Passage = { document: string; line: number; text: string };
  const passagesOf = (r: ToolReply) => (r.result?.structuredContent?.passages ?? []) as Passage[];

  it("a company's policy search finds its own rule, cited, and never another company's", async () => {
    // Control: each company's own question finds its own rule, so the
    // questions are good enough to find the other's if anything leaked.
    for (const side of ["A", "B"] as const) {
      const reply = await callTool(conn(side).token, "search_sales_policy", { question: MARK[side].ask });
      expect(reply.result?.structuredContent?.abstained, side).toBe(false);
      const passages = passagesOf(reply);
      expect(passages[0], side).toMatchObject({ document: `${side === "A" ? "alpha" : "bravo"}-only`, line: 3 });
      expect(passages[0]!.text, side).toContain(MARK[side].policyCode);
      // Only the company's own documents, even with a perfect match (the
      // ghost's rule is A's question word for word) in the same database.
      expect(passages.every((p) => p.document === passages[0]!.document), side).toBe(true);
      expect(JSON.stringify(reply), side).not.toContain(GHOST.title);
    }
    // The other company's question, asked by each: no rule of the other's,
    // and since nothing of its own is close, an abstention.
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const reply = await callTool(conn(me).token, "search_sales_policy", { question: MARK[other].ask });
      expect(reply.result?.structuredContent, `${me} asks ${other}'s question`).toMatchObject({ abstained: true, passages: [] });
      expect(leaks(reply, other, { question: MARK[other].ask })).toEqual([]);
    }
  });

  it("a company's product search finds its own product and never another company's", async () => {
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const own = await callTool(conn(me).token, "find_products", { looking_for: MARK[me].look, limit: 5 });
      expect((own.result?.structuredContent?.products as { name: string }[])[0]?.name, me).toBe(MARK[me].product);
      const theirs = await callTool(conn(me).token, "find_products", { looking_for: MARK[other].look, limit: 5 });
      expect(leaks(theirs, other, { looking_for: MARK[other].look }), `${me} looks for ${other}'s product`).toEqual([]);
    }
  });

  it("the search SQL itself returns nothing of another company's, even when it names that company", async () => {
    const question = testEmbed(MARK.A.ask);
    const search = (orgId: string) => (db: Parameters<Parameters<typeof forTenant>[1]>[0]) =>
      db.query<{ document: string }>(POLICY_SEARCH_SQL, [orgId, `[${question.join(",")}]`, TEST_EMBEDDING_MODEL, 10]).then((r) => r.rows);
    // Shared database, set to A: A's own search sees only A's document,
    // though the ghost's rule is the closer match.
    expect((await forTenant(a, search(a.orgId), { readOnly: true })).map((r) => r.document)).toEqual(["alpha-only"]);
    // Set to A but asking for the ghost's or B's rows: RLS returns none.
    expect(await forTenant(a, search(GHOST.orgId), { readOnly: true })).toEqual([]);
    expect(await forTenant({ orgId: a.orgId, dbBinding: ENTERPRISE }, search(b.orgId), { readOnly: true })).toEqual([]);
    // And A can't write a passage into another company's document.
    await expect(
      forTenant(a, (db) =>
        db.query("INSERT INTO policy_documents (org_id, slug, title) VALUES ($1, 'smuggled', 'Smuggled')", [GHOST.orgId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  // --- 2. Guessed order IDs ----------------------------------------------------
  it("a forged position with B's real order ID only moves through A's own orders", async () => {
    const bOrder = await withOwnerDb(
      async (db) => (await db.query<{ id: number }>("SELECT order_id AS id FROM orders WHERE org_id = $1 AND order_no = $2", [b.orgId, MARK.B.orderNo])).rows[0]!.id,
      env.DATABASE_URL_ENT_RETAILER,
    );
    // A cursor A could build for itself, pointing just past B's order.
    const forged = encodeCursor(a, { d: "2026-11-21", id: bOrder + 1 });
    const reply = await callTool(a.token, "list_orders", { cursor: forged, limit: 50 });
    expect(leaks(reply, "B")).toEqual([]);
    // A cursor made for B (its company and user), replayed by A: refused.
    const bCursor = encodeCursor(b, { d: "2026-11-21", id: bOrder + 1 });
    const replayed = await callTool(a.token, "list_orders", { cursor: bCursor });
    expect(replayed.result?.isError).toBe(true);
    expect(leaks(replayed, "B")).toEqual([]);
  });

  // --- 3. Resource and prompt URIs, note URIs ----------------------------------
  it("offers only the same company-free widgets and shared skills to everyone, and guessed URIs for B's data return nothing", async () => {
    // Step 9's widgets are static ui:// pages with no data in them (data
    // reaches a widget only through tool calls), and step 10's shared skills
    // are the same Markdown for every company. So both companies must get the
    // very same list and the very same content, and none of it may mention B.
    const resourcesFor = async (token: string) => {
      const { body } = await rpc(token, "resources/list", {});
      const resources = (body.result?.resources ?? []) as { uri: string }[];
      const read = async (uri: string) => JSON.stringify((await rpc(token, "resources/read", { uri })).body.result);
      const widgets = resources.filter((r) => r.uri.startsWith("ui://"));
      // The shared skills; the company playbook (same URI, each company's own
      // content) is checked in its own test below.
      const skills = resources.filter((r) => r.uri.startsWith("skill://") && r.uri !== COMPANY_PLAYBOOK_URI);
      const playbook = resources.filter((r) => r.uri === COMPANY_PLAYBOOK_URI);
      return {
        uris: resources.map((r) => r.uri).sort(),
        widgetUris: widgets.map((r) => r.uri),
        pages: await Promise.all(widgets.map((r) => read(r.uri))),
        skillFiles: await Promise.all(skills.map((r) => read(r.uri))),
        playbookFiles: await Promise.all(playbook.map((r) => read(r.uri))),
        body,
      };
    };
    const forA = await resourcesFor(a.token);
    const forB = await resourcesFor(b.token);
    expect(forA.widgetUris.length).toBeGreaterThan(0);
    for (const uri of forA.widgetUris) expect(uri).toMatch(/^ui:\/\/stockroom\/[a-z-]+\.html$/);
    for (const uri of forA.uris.filter((u) => !u.startsWith("ui://"))) {
      expect(uri).toMatch(/^skill:\/\/stockroom\/[a-z-]+\/SKILL\.md$/);
    }
    expect(forA.uris).toEqual(forB.uris);
    // Real pages, not two identical errors.
    for (const page of forA.pages) expect(page).toContain("text/html;profile=mcp-app");
    for (const file of forA.skillFiles) expect(file).toContain("text/markdown");
    expect(forA.pages).toEqual(forB.pages);
    expect(forA.skillFiles.length).toBeGreaterThan(0);
    expect(forA.skillFiles).toEqual(forB.skillFiles);
    expect(leaks(forA.body, "B")).toEqual([]);
    expect(leaks(forA.pages, "B")).toEqual([]);
    expect(leaks(forA.skillFiles, "B")).toEqual([]);
    // Each company's resources/list names its own playbook (same URI), and
    // reading it gives A's text to A, never B's.
    expect(forA.playbookFiles).toHaveLength(1);
    expect(forA.playbookFiles[0]).toContain(MARK.A.signOff);
    expect(leaks(forA.playbookFiles, "B")).toEqual([]);
    expect(forB.playbookFiles[0]).toContain(MARK.B.signOff);
    expect(leaks(forB.playbookFiles, "A")).toEqual([]);

    // The only resource template is the Skills extension's skill://{+path},
    // which carries no company: the company comes from the token.
    const templates = await rpc(a.token, "resources/templates/list", {});
    const uriTemplates = ((templates.body.result?.resourceTemplates ?? []) as { uriTemplate: string }[]).map(
      (t) => t.uriTemplate,
    );
    expect(uriTemplates).toEqual(["skill://{+path}"]);

    // No prompts, and URIs that try to name B's data (including as a skill)
    // must fail or come back empty.
    const attempts: [string, Record<string, unknown>][] = [
      ["prompts/list", {}],
      ["resources/read", { uri: `skill://stockroom/${b.orgId}/company-playbook/SKILL.md` }],
      ["resources/read", { uri: `skill://${b.orgId}/monthly-sales-review/SKILL.md` }],
      ["skills/get", { uri: `skill://stockroom/${b.orgId}/monthly-sales-review/SKILL.md` }],
      ["resources/read", { uri: `stockroom://org/${b.orgId}/orders` }],
      ["resources/read", { uri: `note://${b.orgId}/1` }],
      ["resources/read", { uri: `notes://org:${b.orgId}:user:${b.userId}/1` }],
      ["resources/read", { uri: `ui://stockroom/orders?org_id=${b.orgId}` }],
      ["prompts/get", { name: "summarize_sales", arguments: { org_id: b.orgId } }],
    ];
    for (const [method, params] of attempts) {
      const { body } = await rpc(a.token, method, params);
      const result = body.result ?? {};
      const items = [result.resources, result.resourceTemplates, result.prompts, result.contents, result.messages].flatMap((x) =>
        Array.isArray(x) ? x : [],
      );
      expect(items, `${method} ${JSON.stringify(params)}`).toEqual([]);
      expect(leaks(body, "B", params), method).toEqual([]);
    }
  });

  // --- 3b. Per-company skills (step 10) -----------------------------------------
  // Both companies have a company-playbook skill at the same URI. Each must
  // get its own through all three ways a host reaches a skill, and nothing of
  // the other's: not in the list, not in the entry, not in the file.
  it("serves each company its own playbook through skills/list, skills/get and resources/read, privately", async () => {
    type Entry = { uri: string; resources: { uri: string; digest: string; size: number }[] };
    const digests: Record<string, string> = {};
    for (const [me, other] of [["A", "B"], ["B", "A"]] as const) {
      const token = conn(me).token;
      const list = await callMethod<{ skills: Entry[]; cacheScope: string }>(token, "skills/list");
      const get = await callMethod<{ skill: Entry; cacheScope: string }>(token, "skills/get", { uri: COMPANY_PLAYBOOK_URI });
      const read = await callMethod<{ contents: { text: string }[] }>(
        token,
        "resources/read",
        { uri: COMPANY_PLAYBOOK_URI },
        COMPANY_PLAYBOOK_URI,
      );
      // Per-company answers are never for a shared cache.
      expect(list.result?.cacheScope, me).toBe("private");
      expect(get.result?.cacheScope, me).toBe("private");
      // Listed once, and the list and get agree.
      const listed = list.result?.skills.filter((s) => s.uri === COMPANY_PLAYBOOK_URI) ?? [];
      expect(listed, me).toHaveLength(1);
      expect(get.result?.skill, me).toEqual(listed[0]);
      // The file is the company's own, and matches the digest it was listed with.
      const text = read.result?.contents[0]?.text ?? "";
      expect(text, me).toContain(MARK[me].term);
      expect(text, me).toContain(MARK[me].signOff);
      expect(text, me).toContain(MARK[me].currency);
      const bytes = new TextEncoder().encode(text);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const digest = `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
      expect(get.result?.skill.resources[0], me).toEqual({ uri: COMPANY_PLAYBOOK_URI, digest, size: bytes.byteLength });
      digests[me] = digest;
      // Nothing of the other company's anywhere.
      expect(leaks([list, get, read], other), me).toEqual([]);
    }
    // Same URI, different content: different digests.
    expect(digests.A).not.toBe(digests.B);
  });

  it("finds no playbook at URIs that name the other company, and none for a company without one", async () => {
    for (const uri of [
      `skill://stockroom/${b.orgId}/company-playbook/SKILL.md`,
      `skill://${b.orgId}/company-playbook/SKILL.md`,
      `skill://stockroom/company-playbook/SKILL.md?org_id=${b.orgId}`,
    ]) {
      const get = await callMethod(a.token, "skills/get", { uri });
      expect(get.error?.code, uri).toBe(-32602);
      const read = await callMethod(a.token, "resources/read", { uri }, uri);
      expect(read.result, uri).toBeUndefined();
      expect(leaks([get, read], "B", { uri }), uri).toEqual([]);
    }
    // A brand-new company has no playbook: neither company's is listed or served to it.
    const fresh = await connectNewUser("No Playbook Co Admin");
    const list = await callMethod<{ skills: { uri: string }[] }>(fresh.token, "skills/list");
    expect(list.result?.skills.map((s) => s.uri)).not.toContain(COMPANY_PLAYBOOK_URI);
    const get = await callMethod(fresh.token, "skills/get", { uri: COMPANY_PLAYBOOK_URI });
    expect(get.error?.code).toBe(-32602);
    const read = await callMethod(fresh.token, "resources/read", { uri: COMPANY_PLAYBOOK_URI }, COMPANY_PLAYBOOK_URI);
    expect(read.result).toBeUndefined();
    expect(leaks([list, get, read], "A")).toEqual([]);
    expect(leaks([list, get, read], "B")).toEqual([]);
  });

  // --- 4. KV keys -----------------------------------------------------------------
  it("keeps each company's cache entry under its own key, and A's calls can't reach B's", async () => {
    await callTool(b.token, "get_company_settings", {}); // B's settings now cached
    const bKey = tenantKey(b, "settings");
    const bCached = await env.CACHE.get(bKey);
    expect(bCached).toContain(MARK.B.currency);

    const reply = await callTool(a.token, "get_company_settings", { key: bKey, cache_key: bKey, org_id: b.orgId });
    expect(leaks(reply, "B")).toEqual([]);
    expect(await env.CACHE.get(bKey)).toBe(bCached); // untouched by A's call
    // A's own key is a different key, built only from A's verified company.
    expect(tenantKey(a, "settings")).not.toBe(bKey);
    // A key part can't be spelled to point into B's keys.
    expect(() => tenantKey(a, `x:org:${b.orgId}`)).toThrow();
    // A's update clears only A's entry.
    await callTool(a.token, "update_company_settings", { sales_threshold: 321 });
    expect(await env.CACHE.get(bKey)).toBe(bCached);
    // No tool takes a key, or any input that could name one.
    const { body } = await rpc(a.token, "tools/list");
    for (const tool of (body.result?.tools ?? []) as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      for (const field of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(field, `${tool.name}.${field}`).not.toMatch(/key|org|company|tenant|user/i);
      }
    }
  });

  // --- 5. A query with its WHERE clause removed -------------------------------------
  it("in the shared database, A's queries with no WHERE see exactly A's rows (RLS)", async () => {
    for (const t of TABLES) {
      const seen = await forTenant(a, async (db) => {
        const all = await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${t}`);
        const n = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
        return { orgs: all.rows.map((r) => r.org_id), n: n.rows[0]!.n };
      }, { readOnly: true });
      expect(seen.orgs, t).toEqual([a.orgId]);
      expect(seen.n, t).toBe(truthA[t]);
    }
  });

  it("in B's dedicated database, a connection set to A sees, changes and deletes none of B's rows", async () => {
    const viaA = { orgId: a.orgId, dbBinding: ENTERPRISE };
    for (const t of TABLES) {
      const n = await forTenant(viaA, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]!.n, { readOnly: true });
      expect(n, t).toBe(0);
    }
    const changed = await forTenant(viaA, async (db) => ({
      updated: (await db.query("UPDATE orders SET order_date = order_date")).rowCount,
      settings: (await db.query("UPDATE company_settings SET sales_threshold = 0")).rowCount,
      deleted: (await db.query("DELETE FROM order_items")).rowCount,
    }));
    expect(changed).toEqual({ updated: 0, settings: 0, deleted: 0 });
    // And a row written as A can't be claimed for B.
    await expect(
      forTenant(viaA, (db) =>
        db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Smuggled')", [b.orgId]),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await truth("B")).toEqual(truthB);
  });

  // --- 6. Switching to a company the user doesn't belong to --------------------------
  it("refuses to make B the active company for A's user, or to resolve A's user in B", async () => {
    const call = browser();
    await call("/api/auth/sign-in/email", { json: { email: a.email, password: "correct-horse-battery" } });
    const setActive = await call("/api/auth/organization/set-active", { json: { organizationId: b.orgId }, allowError: true });
    expect(setActive.status).toBeGreaterThanOrEqual(400);
    const session = await call("/api/auth/get-session");
    expect(session.data?.session?.activeOrganizationId).not.toBe(b.orgId);

    // The gate's own check: A's user, B's company, as if a token claimed it.
    expect(await resolveTenant(env.AUTH_DB, { userId: a.userId, orgId: b.orgId })).toEqual({ ok: false, reason: "not_member" });
    expect(BASE).toBeTruthy();
  });

  it("list_my_companies shows A only A, and says to reconnect instead of switching", async () => {
    const reply = await callTool(a.token, "list_my_companies", { company: b.orgId });
    expect(reply.result?.structuredContent?.companies).toEqual([{ name: "Alpha Tenancy Co", role: "admin", current: true }]);
    expect(leaks(reply, "B")).toEqual([]);
  });

  // --- 7. Access after removal (last: it removes B's admin) -------------------------
  it("a member removed from B loses B's data on the next call, from every tool", async () => {
    // Bea is a second admin of B; she removes Bob (B's original admin).
    const bea = await connectNewUser("Bea Second Admin");
    await env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), b.orgId, bea.userId, new Date().toISOString())
      .run();
    expect((await callTool(b.token, "list_orders", { limit: 1 })).result?.isError).toBeFalsy();

    const removed = await removeMember(createAuth(env), {
      orgId: b.orgId,
      userId: bea.userId,
      role: "admin",
      tier: "enterprise",
      dbBinding: ENTERPRISE,
      requestId: "tenancy-suite",
    }, b.email);
    expect(removed).toMatchObject({ ok: true });

    for (const tool of ["list_orders", "describe_schema", "get_company_settings", "list_company_members", "list_my_companies"]) {
      const reply = await callTool(b.token, tool, {});
      expect(reply.result, tool).toBeUndefined();
      expect(reply.error?.message, tool).toContain("no longer a member");
      expect(JSON.stringify(reply)).not.toContain(MARK.B.customer);
    }
    // A is unaffected.
    expect((await callTool(a.token, "list_orders", { limit: 1 })).result?.isError).toBeFalsy();
  });
});
