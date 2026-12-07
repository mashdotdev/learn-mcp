// UserState: one Durable Object per signed-in user, per company (step 11).
//
// It holds small state that must be exact from one call to the next: the order
// the user is drafting (and, next, how many writes they made this minute).
// Finished orders are business records and stay in Neon.
//
// This is application state, not an MCP session: /mcp stays stateless, and the
// same user finds the same draft from a new chat or another app.
//
// Two rules for this class:
// - Everything that matters goes in ctx.storage. Class fields are lost when
//   Cloudflare removes an idle object from memory.
// - It never calls Neon or any other service. Storage calls can't be
//   interrupted by the user's other calls; awaiting anything else could be.
import { DurableObject, env } from "cloudflare:workers";
import { ORDER_LIMITS } from "./order-limits";
import { type TenantContext, tenantObjectName } from "./tenant";

export interface DraftItem {
  product: string;
  quantity: number;
}

export interface Draft {
  // Identifies this draft, so submitting it twice can be recognised.
  id: string;
  customerEmail: string | null;
  items: DraftItem[];
  // Milliseconds since 1970.
  updatedAt: number;
}

// A refusal is an answer the tool can pass on, not an exception.
export type AddResult = { ok: true; draft: Draft } | { ok: false; reason: string };

const DRAFT_KEY = "draft";

export class UserState extends DurableObject<Env> {
  async getDraft(): Promise<Draft | null> {
    return this.ctx.storage.kv.get<Draft>(DRAFT_KEY) ?? null;
  }

  // Adds lines, starting a draft if there is none. A product already in the
  // draft (in any case) gets the quantities added together, because an order
  // may list each product only once. All the lines are added, or none.
  async addToDraft(items: DraftItem[], customerEmail?: string): Promise<AddResult> {
    const draft: Draft = this.ctx.storage.kv.get<Draft>(DRAFT_KEY) ?? {
      id: crypto.randomUUID(),
      customerEmail: null,
      items: [],
      updatedAt: 0,
    };
    for (const { product, quantity } of items) {
      const line = draft.items.find((i) => i.product.toLowerCase() === product.toLowerCase());
      if (line) line.quantity += quantity;
      else draft.items.push({ product, quantity });
    }
    if (draft.items.length > ORDER_LIMITS.maxLines) {
      return { ok: false, reason: `An order can have at most ${ORDER_LIMITS.maxLines} lines. Nothing was added to the draft.` };
    }
    const tooMany = draft.items.find((i) => i.quantity > ORDER_LIMITS.maxQuantity);
    if (tooMany) {
      return {
        ok: false,
        reason: `The draft would have ${tooMany.quantity} of '${tooMany.product}', and a line can have at most ${ORDER_LIMITS.maxQuantity}. Nothing was added to the draft.`,
      };
    }
    if (customerEmail) draft.customerEmail = customerEmail;
    draft.updatedAt = Date.now();
    this.ctx.storage.kv.put(DRAFT_KEY, draft);
    return { ok: true, draft };
  }

  // True if there was a draft to clear.
  async clearDraft(): Promise<boolean> {
    return this.ctx.storage.kv.delete(DRAFT_KEY);
  }
}

// The caller's own object. The name decides whose state is opened, so it comes
// only from the request's tenant context (the verified token), never from tool
// input: a user ID the model could choose would open someone else's draft.
// The company is part of the name because one person can belong to several.
export function userState(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(ctx));
}
