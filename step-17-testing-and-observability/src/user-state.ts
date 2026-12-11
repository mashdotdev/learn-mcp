// UserState: one Durable Object per signed-in user, per company (step 11).
//
// It holds small state that must be exact from one call to the next: the order
// the user is drafting, and how many writes they made in the last minute.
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
  // Milliseconds since 1970. Viewing a draft doesn't change it.
  updatedAt: number;
  // True from beginSubmit until the order is known to be saved or refused. The
  // draft can't be edited meanwhile, so a retry always submits the same lines.
  submitting: boolean;
}

// A refusal is an answer the tool can pass on, not an exception.
export type AddResult = { ok: true; draft: Draft } | { ok: false; reason: string };
export type BeginSubmitResult =
  | { ok: true; id: string; customerEmail: string; items: DraftItem[] }
  | { ok: false; reason: string };

export type WriteResult = { ok: true } | { ok: false; retryAfterSeconds: number };

const DRAFT_KEY = "draft";
const WRITES_KEY = "writes";

// A draft left untouched this long is cleared.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// At most this many write-tool calls per user (in one company) in any 60
// seconds.
export const WRITE_LIMIT = 20;
const WINDOW_MS = 60_000;

// Step 17: every kind of call has a per-user limit now, each counted in its
// own sliding minute, so running out of one never blocks the others:
//   write  tools that change something, and events/subscribe, unsubscribe,
//          tasks/cancel, tasks/update
//   ai     read tools that call Workers AI on every use (search_sales_policy,
//          find_products): the costly reads
//   read   every other tool, and every other MCP request (tools/list,
//          tasks/get, events/poll, skills ...)
// Generous for a person working through an AI app, tight enough that a
// runaway loop or a stolen token can't run up costs or crowd out others.
export const RATE_LIMITS = { write: WRITE_LIMIT, ai: 20, read: 120 } as const;
export type RateBucket = keyof typeof RATE_LIMITS;

// The rate limit's rule, kept apart from storage so tests can pick the time.
// `times` are the calls allowed so far. It is a sliding window, not a count
// per clock minute, which would let 20 calls at 10:00:59 and 20 more at
// 10:01:00 through. A refused call isn't recorded, so retrying too soon never
// makes the wait longer.
export function checkLimit(times: number[], now: number, limit: number): { result: WriteResult; times: number[] } {
  const recent = times.filter((t) => t > now - WINDOW_MS);
  if (recent.length < limit) return { result: { ok: true }, times: [...recent, now] };
  // A place opens when the oldest of these calls is a minute old.
  return { result: { ok: false, retryAfterSeconds: Math.ceil((recent[0]! + WINDOW_MS - now) / 1000) }, times: recent };
}
export const checkWrites = (times: number[], now: number) => checkLimit(times, now, WRITE_LIMIT);

// Where each bucket's times are kept. "writes" is the step 11 key, unchanged.
const bucketKey = (bucket: RateBucket) => (bucket === "write" ? WRITES_KEY : `rate:${bucket}`);

export class UserState extends DurableObject<Env> {
  // Counts one write-tool call, or refuses it. Reading, checking and saving
  // happen with no await between them, so the user's other calls can't get in
  // half-way: of 25 calls at the same moment, exactly 20 pass.
  async takeWrite(): Promise<WriteResult> {
    return this.take("write");
  }

  // Step 17: the same for any bucket.
  async take(bucket: RateBucket): Promise<WriteResult> {
    const key = bucketKey(bucket);
    const { result, times } = checkLimit(this.ctx.storage.kv.get<number[]>(key) ?? [], Date.now(), RATE_LIMITS[bucket]);
    if (result.ok) this.ctx.storage.kv.put(key, times);
    return result;
  }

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
      submitting: false,
    };
    if (draft.submitting) {
      return {
        ok: false,
        reason:
          "This draft is already being submitted, so it can't be changed. Call submit_draft again to find out whether the order was recorded: that never records it twice.",
      };
    }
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
    await this.saveDraft(draft);
    return { ok: true, draft };
  }

  // Returns the draft that was cleared, or null if there was none.
  async clearDraft(): Promise<Draft | null> {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT_KEY) ?? null;
    await this.deleteDraft();
    return draft;
  }

  // --- Submitting, in three moves ---------------------------------------------
  // The tool calls beginSubmit, saves the order in Neon, then calls
  // completeSubmit (saved) or cancelSubmit (refused, certainly not saved). If it
  // can't tell, it calls neither: the draft stays locked under the same ID, and
  // the next submit_draft finds any order already saved under that ID.

  // Checks the draft is complete, locks it and returns what to save.
  async beginSubmit(): Promise<BeginSubmitResult> {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT_KEY);
    if (!draft || draft.items.length === 0) {
      return {
        ok: false,
        reason:
          "There are no lines in the draft to submit. If it was just submitted, the order is already recorded: check list_orders. Otherwise add lines with add_to_draft.",
      };
    }
    const { id, customerEmail, items } = draft;
    if (!customerEmail) {
      return {
        ok: false,
        reason: "The draft has no customer yet. Ask the user which customer it is for, then call add_to_draft with customer_email.",
      };
    }
    draft.submitting = true;
    await this.saveDraft(draft);
    return { ok: true, id, customerEmail, items };
  }

  // The order was refused: let the user fix the draft. It gets a new ID, so a
  // slower submit of the old version can't clear the corrected one.
  async cancelSubmit(id: string): Promise<void> {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT_KEY);
    if (draft?.id !== id) return;
    await this.saveDraft({ ...draft, id: crypto.randomUUID(), submitting: false });
  }

  // The order is saved: clear the draft, unless it is already a newer one.
  async completeSubmit(id: string): Promise<void> {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT_KEY);
    if (draft?.id === id) await this.deleteDraft();
  }

  // --- Clearing a forgotten draft -------------------------------------------------
  // With no requests, Cloudflare removes the object from memory and nothing
  // runs. The draft and the alarm's time stay in storage. When the alarm is due,
  // Cloudflare starts the object again just to call this.
  //
  // It checks the draft's age instead of trusting the alarm: an alarm is
  // delivered at least once, so a late or repeated one could otherwise delete a
  // draft the user has just started.
  override async alarm(): Promise<void> {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT_KEY);
    if (!draft) return;
    const due = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() < due) await this.ctx.storage.setAlarm(due);
    else this.ctx.storage.kv.delete(DRAFT_KEY);
  }

  // Every change to a draft goes through these two, so a draft always has an
  // alarm. An object has one alarm: setting it again moves it, which restarts
  // the 24 hours. No await between the two lines, so both are saved or neither.
  private async saveDraft(draft: Draft): Promise<void> {
    draft.updatedAt = Date.now();
    this.ctx.storage.kv.put(DRAFT_KEY, draft);
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  private async deleteDraft(): Promise<void> {
    this.ctx.storage.kv.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
  }
}

// The caller's own object. The name decides whose state is opened, so it comes
// only from the request's tenant context (the verified token), never from tool
// input: a user ID the model could choose would open someone else's draft.
// The company is part of the name because one person can belong to several.
export function userState(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(ctx));
}
