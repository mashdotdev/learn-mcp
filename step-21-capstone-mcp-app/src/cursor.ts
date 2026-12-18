// Page cursors for the list tools (the step 6 pattern, made generic).
//
// A cursor is the position after the last row of a page, plus who it was made
// for: base64url JSON { v, k, o, u, p }. The model hands it back unchanged to
// get the next page. It is not a secret and not signed: changing the position
// can only move within the caller's own rows, because every query still runs
// under forTenant and row-level security. The company and user in it are
// there so that a cursor pasted into another person's chat is refused with a
// clear message instead of quietly paging through a list it wasn't made for.
//
// k names the list (stock, suppliers, purchase_orders), so a cursor from one
// list can't be fed to another.
import { z } from "zod";
import type { TenantContext } from "./tenant";

type CursorOwner = Pick<TenantContext, "orgId" | "userId">;

const Envelope = z.object({
  v: z.literal(1),
  k: z.string(),
  o: z.string(),
  u: z.string(),
  p: z.unknown(),
});

// The input field every list tool takes.
export const cursorInput = z
  .string()
  .max(512, { error: "cursor is too long: send back exactly the next_cursor a previous page returned." })
  .optional()
  .describe("Only to get the next page: the next_cursor the previous page returned, unchanged.");

export function encodeCursor(owner: CursorOwner, kind: string, position: unknown): string {
  const cursor: z.infer<typeof Envelope> = { v: 1, k: kind, o: owner.orgId, u: owner.userId, p: position };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

// "invalid" for anything that isn't one of our cursors for this list, and
// "not_yours" for one made for another company or person.
export function decodeCursor<S extends z.ZodType>(
  owner: CursorOwner,
  kind: string,
  cursor: string,
  position: S,
): { ok: true; position: z.infer<S> } | { ok: false; reason: "invalid" | "not_yours" } {
  let envelope;
  try {
    envelope = Envelope.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (!envelope.success || envelope.data.k !== kind) return { ok: false, reason: "invalid" };
  if (envelope.data.o !== owner.orgId || envelope.data.u !== owner.userId) return { ok: false, reason: "not_yours" };
  const parsed = position.safeParse(envelope.data.p);
  return parsed.success ? { ok: true, position: parsed.data } : { ok: false, reason: "invalid" };
}

// The message for a refused cursor, the same for every list tool.
export function cursorRefusal(tool: string, reason: "invalid" | "not_yours"): string {
  return reason === "not_yours"
    ? `That cursor was made for another person's list, so it can't be used here. Call ${tool} again without a cursor to start from the first page.`
    : `That cursor isn't valid for ${tool}. Send back exactly the next_cursor a previous ${tool} page returned, or leave it out to start from the first page.`;
}

// Text from the model becomes an ILIKE "contains" pattern. %, _ and \ would
// be wildcards or escapes in a pattern, so they are escaped to match literally.
export function containsPattern(text: string | undefined): string | null {
  if (!text) return null;
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
