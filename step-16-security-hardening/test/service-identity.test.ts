// Work with no person behind it runs under its own service identity, with the
// least it needs (step 16; AGENTS.md "Authority at run time"; migration 0017).
//
// The outbox sweeper is the only such job. Its transactions run as the
// stockroom_sweeper role: it may find missed events by their envelope columns
// and delete expired ones, and nothing else. Against your step-16-dev branch.
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { sweepOutbox } from "../src/event-consumer";
import { deleteExpired, unpublished } from "../src/outbox";
import { OUTBOX_SWEEPER } from "../src/service-identity";
import { tenantForJob } from "../src/tenant";
import { connectNewUser } from "./oauth";

describe.skipIf(!env.DATABASE_URL)("the outbox sweeper's service identity", () => {
  async function company() {
    const c = await connectNewUser("Sweeper Company");
    return { c, company: (await tenantForJob(env.AUTH_DB, c.orgId))! };
  }

  it("runs as stockroom_sweeper, and only inside its own transaction", async () => {
    const { company: co } = await company();
    const as = await forTenant(co, async (db) => (await db.query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u, { as: OUTBOX_SWEEPER });
    expect(as).toBe("stockroom_sweeper");
    // Everyone else is still the connector.
    const normal = await forTenant(co, async (db) => (await db.query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u);
    expect(normal).toBe("stockroom_app");
  });

  it("can do its two jobs", async () => {
    const { c, company: co } = await company();
    const done = await forTenant(co, async (db) => ({ lost: await unpublished(db, c.orgId), removed: await deleteExpired(db, c.orgId) }), { as: OUTBOX_SWEEPER });
    expect(done).toEqual({ lost: [], removed: 0 });
  });

  it("can't read business data, read an event's contents, or write anything else", async () => {
    const { c, company: co } = await company();
    const attempts = [
      ["SELECT count(*) FROM orders WHERE org_id = $1", [c.orgId]],
      ["SELECT count(*) FROM customers WHERE org_id = $1", [c.orgId]],
      ["SELECT data FROM event_outbox WHERE org_id = $1", [c.orgId]],
      [
        "INSERT INTO event_outbox (org_id, name, data, user_id, request_id, dedupe_key) VALUES ($1, 'order.created', '{}', 'u', 'r', 'k')",
        [c.orgId],
      ],
      ["UPDATE event_outbox SET pub_seq = 1, published_at = now() WHERE org_id = $1", [c.orgId]],
      ["INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'X-1', 1, '2026-01-01')", [c.orgId]],
    ] as const;
    for (const [sql, params] of attempts) {
      await expect(forTenant(co, (db) => db.query(sql, [...params]), { as: OUTBOX_SWEEPER }), sql).rejects.toThrow(/permission denied/);
    }
  });

  it("sweeps every company without an error, under its own name", async () => {
    await company();
    const errors = vi.spyOn(console, "error");
    const logs = vi.spyOn(console, "log");
    await sweepOutbox();
    expect(errors.mock.calls.filter(([line]) => String(line).includes("outbox_sweep"))).toEqual([]);
    const summary = logs.mock.calls.map(([line]) => String(line)).find((l) => l.includes('"event":"outbox_sweep"'));
    expect(JSON.parse(summary!)).toMatchObject({ actor: "service:outbox-sweeper" });
    vi.restoreAllMocks();
  });
});
