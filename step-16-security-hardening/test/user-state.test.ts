import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type Draft, DRAFT_TTL_MS, userState } from "../src/user-state";

// Every test uses new IDs, so no two tests share an object.
const id = () => crypto.randomUUID();
const oil = [{ product: "Olive Oil", quantity: 2 }];

describe("UserState isolation", () => {
  it("never shares an object between two companies, even for the same user ID", async () => {
    const userId = id();
    const inA = userState({ orgId: id(), userId });
    const inB = userState({ orgId: id(), userId });
    expect(inA.id.equals(inB.id)).toBe(false);

    await inA.addToDraft(oil);
    expect(await inB.getDraft()).toBeNull();

    // Clearing B's draft must not touch A's either.
    await inB.addToDraft([{ product: "Rice", quantity: 1 }]);
    await inB.clearDraft();
    expect((await inA.getDraft())?.items).toEqual(oil);
  });

  it("never shares an object between two users of one company", async () => {
    const orgId = id();
    await userState({ orgId, userId: id() }).addToDraft(oil);
    expect(await userState({ orgId, userId: id() }).getDraft()).toBeNull();
  });

  it("reaches the same object every time for the same user and company", async () => {
    const who = { orgId: id(), userId: id() };
    await userState(who).addToDraft(oil);
    expect((await userState(who).getDraft())?.items).toEqual(oil);
  });

  it("refuses an ID that could spell another user's name", () => {
    expect(() => userState({ orgId: "a:user:b", userId: "c" })).toThrow();
    expect(() => userState({ orgId: "", userId: "c" })).toThrow();
  });
});

describe("UserState draft", () => {
  it("survives the object being removed from memory", async () => {
    const state = userState({ orgId: id(), userId: id() });
    await state.addToDraft(oil, "buyer@example.com");
    await evictDurableObject(state);
    expect(await state.getDraft()).toMatchObject({ customerEmail: "buyer@example.com", items: oil });
  });

  it("adds quantities of the same product, and loses none of many calls at once", async () => {
    const state = userState({ orgId: id(), userId: id() });
    await Promise.all(Array.from({ length: 10 }, (_, n) => state.addToDraft([{ product: n % 2 ? "Rice" : "RICE", quantity: 1 }])));
    const draft = await state.getDraft();
    expect(draft?.items).toHaveLength(1);
    expect(draft?.items[0]?.quantity).toBe(10);
  });

  it("refuses lines over the order limits and keeps the draft as it was", async () => {
    const state = userState({ orgId: id(), userId: id() });
    await state.addToDraft(oil);
    const tooMany = await state.addToDraft([{ product: "Olive Oil", quantity: 10_000 }]);
    const tooLong = await state.addToDraft(Array.from({ length: 20 }, (_, n) => ({ product: `P${n}`, quantity: 1 })));
    expect(tooMany.ok).toBe(false);
    expect(tooLong.ok).toBe(false);
    expect((await state.getDraft())?.items).toEqual(oil);
  });
});

describe("UserState alarm", () => {
  type Stub = ReturnType<typeof userState>;
  const newState = () => userState({ orgId: id(), userId: id() });
  const alarmOf = (state: Stub) => runInDurableObject(state, (_, ctx) => ctx.storage.getAlarm());
  // Makes the draft look as if it was last touched `ms` ago.
  const age = (state: Stub, ms: number) =>
    runInDurableObject(state, (_, ctx) => {
      const draft = ctx.storage.kv.get<Draft>("draft")!;
      ctx.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - ms });
    });

  it("is set for 24 hours after the last change, and viewing doesn't move it", async () => {
    const state = newState();
    expect(await alarmOf(state)).toBeNull();
    await state.addToDraft(oil);
    expect(await alarmOf(state)).toBe((await state.getDraft())!.updatedAt + DRAFT_TTL_MS);

    // An alarm due in an hour: viewing leaves it, a change moves it back to 24.
    const soon = Date.now() + 3_600_000;
    await runInDurableObject(state, (_, ctx) => ctx.storage.setAlarm(soon));
    await state.getDraft();
    expect(await alarmOf(state)).toBe(soon);
    await state.addToDraft(oil);
    expect(await alarmOf(state)).toBe((await state.getDraft())!.updatedAt + DRAFT_TTL_MS);
  });

  it("clears a draft untouched for 24 hours, even after the object left memory", async () => {
    const state = newState();
    await state.addToDraft(oil);
    await age(state, DRAFT_TTL_MS);
    await evictDurableObject(state);
    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).toBeNull();
    expect(await alarmOf(state)).toBeNull();
  });

  it("keeps a newer draft when the alarm comes early, and sets it again", async () => {
    const state = newState();
    await state.addToDraft(oil);
    await age(state, DRAFT_TTL_MS - 60_000);
    expect(await runDurableObjectAlarm(state)).toBe(true);
    const draft = await state.getDraft();
    expect(draft?.items).toEqual(oil);
    expect(await alarmOf(state)).toBe(draft!.updatedAt + DRAFT_TTL_MS);
  });

  it("also clears a draft stuck in a submit, and leaves the rate limit alone", async () => {
    const state = newState();
    for (let n = 0; n < 20; n++) await state.takeWrite();
    await state.addToDraft(oil, "buyer@example.com");
    await state.beginSubmit();
    await age(state, DRAFT_TTL_MS);
    await runDurableObjectAlarm(state);
    expect(await state.getDraft()).toBeNull();
    expect((await state.takeWrite()).ok).toBe(false);
  });

  it("is removed with the draft, by clearing or submitting it", async () => {
    const cleared = newState();
    await cleared.addToDraft(oil);
    await cleared.clearDraft();
    expect(await alarmOf(cleared)).toBeNull();

    const submitted = newState();
    await submitted.addToDraft(oil, "buyer@example.com");
    const begun = await submitted.beginSubmit();
    if (!begun.ok) throw new Error(begun.reason);
    await submitted.completeSubmit(begun.id);
    expect(await alarmOf(submitted)).toBeNull();
  });
});
