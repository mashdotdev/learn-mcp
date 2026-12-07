import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userState } from "../src/user-state";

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
