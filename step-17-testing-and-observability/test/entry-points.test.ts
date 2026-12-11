// The Worker's other ways in (step 17): the Events extension's error answers
// over /mcp, and the cron trigger. test/event-outbox.test.ts covers events
// end to end with a database; these need none, so they run on a fresh clone.
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SWEEPER } from "../src/event-consumer";
import worker from "../src/index";
import { callMethod } from "./mcp";
import { connectNewUser } from "./oauth";

// The Events extension's "no such event type" code (src/event-methods.ts).
const EVENT_NOT_FOUND = -32023;

describe("events/* error answers", () => {
  it("answers an unknown event type with the spec's not-found error, for poll and unsubscribe", async () => {
    const { token } = await connectNewUser("Events Errors");
    for (const method of ["events/poll", "events/unsubscribe"]) {
      const reply = await callMethod(token, method, {
        name: "order.deleted",
        delivery: { mode: "webhook", url: "https://hooks.stockroom-test.example/x" },
      });
      expect(reply.error?.code, method).toBe(EVENT_NOT_FOUND);
      expect(reply.error?.message, method).toContain("events/list");
    }
  });

  it("refuses arguments an event type doesn't take, as invalid params", async () => {
    const { token } = await connectNewUser("Events Bad Args");
    const reply = await callMethod(token, "events/unsubscribe", {
      name: "sales.threshold_reached",
      arguments: { min_total: 5 },
      delivery: { mode: "webhook", url: "https://hooks.stockroom-test.example/x" },
    });
    expect(reply.error?.code).toBe(-32602);
  });

  it("answers unsubscribing from something never subscribed the same as success, so it reveals nothing", async () => {
    const { token } = await connectNewUser("Events Nothing");
    const reply = await callMethod<Record<string, unknown>>(token, "events/unsubscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: "https://hooks.stockroom-test.example/never" },
    });
    expect(reply.error).toBeUndefined();
    expect(Object.keys(reply.result ?? {}).filter((k) => k !== "resultType" && k !== "_meta")).toEqual([]);
  });
});

describe("the cron trigger (scheduled)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs the outbox sweep as its service identity and logs one summary line", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    // Without a database each company's sweep fails; that is logged as an
    // error and must not stop the summary.
    vi.spyOn(console, "error").mockImplementation(() => {});

    const controller = createScheduledController({ scheduledTime: Date.now(), cron: "*/5 * * * *" });
    const ctx = createExecutionContext();
    await worker.scheduled!(controller, env, ctx);
    await waitOnExecutionContext(ctx);

    const summaries = lines.filter((l) => l.includes('"event":"outbox_sweep"') && !l.includes('"orgId"'));
    expect(summaries).toHaveLength(1);
    expect(JSON.parse(summaries[0]!)).toMatchObject({ actor: SWEEPER, kicked: expect.any(Number), deleted: expect.any(Number) });
  });
});
