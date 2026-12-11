// Bulk order imports (step 12), through /mcp, against your step-17-dev branch.
// Nothing reaches a real queue: sendBatch is replaced, so each test sees
// exactly what would have been sent.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportMessage } from "../src/imports";
import { callTool, type ToolReply } from "./mcp";
import { type Connection, connectNewUser, setRole } from "./oauth";
import { withOwnerDb } from "./owner-db";

const csvOf = (rows: number) =>
  ["customer_email,order_date,product,quantity,unit_price", ...Array.from({ length: rows }, (_, i) => `a@example.com,2026-01-02,Olive Oil,${i + 1},9.80`)].join("\n");
const start = (c: Connection, csv: string) => callTool(c.token, "bulk_import_orders", { csv });
const text = (r: ToolReply) => r.result?.content[0]?.text ?? "";
const outcome = (r: ToolReply) => r.result?.structuredContent?.outcome;

describe.skipIf(!env.DATABASE_URL)("bulk_import_orders", () => {
  const orgs: string[] = [];
  let sent: ImportMessage[] = [];
  let send: { mockRejectedValueOnce(err: Error): unknown };

  beforeEach(() => {
    sent = [];
    send = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) sent.push(m.body as ImportMessage);
      return undefined as never;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await withOwnerDb((db) => db.query("DELETE FROM imports WHERE org_id = ANY($1::text[])", [orgs]));
  });

  async function newAdmin(name: string): Promise<Connection> {
    const c = await connectNewUser(name);
    orgs.push(c.orgId);
    return c;
  }
  const importsOf = (c: Connection) =>
    withOwnerDb(async (db) => (await db.query("SELECT import_id, started_by, total_rows, status FROM imports WHERE org_id = $1", [c.orgId])).rows);
  const change = (c: Connection, set: string) =>
    withOwnerDb((db) => db.query(`UPDATE imports SET ${set} WHERE org_id = $1`, [c.orgId]));

  it("records the import, queues its rows 50 to a message in the tenant envelope, and returns its ID", async () => {
    const c = await newAdmin("Ivy Importer");
    const reply = await start(c, csvOf(120));
    const id = reply.result?.structuredContent?.import_id;
    expect(reply.result?.structuredContent).toEqual({ import_id: id, outcome: "started", total_rows: 120 });
    expect(await importsOf(c)).toEqual([{ import_id: id, started_by: c.userId, total_rows: 120, status: "running" }]);

    expect(sent.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(sent.flatMap((m) => m.rows.map((r) => r.row))).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    for (const m of sent) {
      // Exactly these: no role and no database name travels with the work.
      expect(Object.keys(m).sort()).toEqual(["importId", "rows", "tenant", "v"]);
      expect(m.tenant).toEqual({ orgId: c.orgId, userId: c.userId, requestId: expect.any(String) });
      expect(m.importId).toBe(id);
    }
  });

  it("refuses a member, and a file with a bad header, and records and sends nothing", async () => {
    const c = await newAdmin("Max Member");
    const bad = await start(c, "name,age\nAda,36");
    expect(bad.result?.isError).toBe(true);
    expect(text(bad)).toContain("must be a header");
    await setRole(c, "member");
    const refused = await start(c, csvOf(1));
    expect(refused.result?.isError).toBe(true);
    expect(text(refused)).toContain("only company admins can import orders");
    expect(await importsOf(c)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("makes one import of the same file, however often it is sent, even twice at once", async () => {
    const c = await newAdmin("Rita Repeat");
    const replies = await Promise.all([start(c, csvOf(2)), start(c, csvOf(2))]);
    expect(replies.map(outcome).sort()).toEqual(["already_running", "started"]);
    await change(c, "status = 'finished', finished_at = now()");
    // A trailing line break doesn't make it another file.
    expect(outcome(await start(c, `${csvOf(2)}\n`))).toBe("already_finished");
    expect(await importsOf(c)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(outcome(await start(c, csvOf(3)))).toBe("started");
  });

  it("stops the import if its rows can't be queued, and resumes the same one next time", async () => {
    const c = await newAdmin("Quinn Queue");
    send.mockRejectedValueOnce(new Error("queue down"));
    const failed = await start(c, csvOf(2));
    expect(failed.result?.isError).toBe(true);
    expect(text(failed)).toContain("exactly the same CSV");
    const [before] = await importsOf(c);
    expect(before.status).toBe("failed");

    const again = await start(c, csvOf(2));
    expect(again.result?.structuredContent).toMatchObject({ outcome: "resumed", import_id: before.import_id });
    expect(await importsOf(c)).toEqual([{ ...before, status: "running" }]);
    expect(sent).toHaveLength(1);
  });

  it("resumes a refused import, and one whose messages are long overdue", async () => {
    const c = await newAdmin("Olga Overdue");
    await start(c, csvOf(2));
    await change(c, "queued_at = now() - interval '16 minutes'");
    expect(outcome(await start(c, csvOf(2)))).toBe("resumed");
    expect(outcome(await start(c, csvOf(2)))).toBe("already_running");
    await change(c, "status = 'refused', reason = 'test'");
    expect(outcome(await start(c, csvOf(2)))).toBe("resumed");
    expect(sent).toHaveLength(3);
  });

  it("won't let a colleague import the same file again", async () => {
    const c = await newAdmin("Cole League");
    await start(c, csvOf(2));
    await change(c, "started_by = 'someone-else'");
    const reply = await start(c, csvOf(2));
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("Someone else in the user's company");
    expect(sent).toHaveLength(1);
  });
});
