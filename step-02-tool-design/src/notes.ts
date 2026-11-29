// Notes storage on Workers KV. Every read and write goes to the NOTES
// namespace, never to a variable in the Worker, because each request may run
// in a different isolate (see the step notes on why memory fails online).

export const CATEGORIES = [
  "customer",
  "order",
  "product",
  "supplier",
  "general",
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Note {
  id: string;
  title: string;
  body: string;
  category: Category;
  createdAt: string;
}

// Stored as KV metadata, so list_notes can show titles without reading every
// note. KV caps metadata at 1,024 bytes, which the title limit keeps us under.
export type NoteSummary = Omit<Note, "body">;

const PREFIX = "note:";
const keyFor = (id: string) => `${PREFIX}${id}`;

export async function createNote(
  kv: KVNamespace,
  input: { title: string; body: string; category: Category },
): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...input,
  };
  const { body: _body, ...summary } = note;
  await kv.put(keyFor(note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(
  kv: KVNamespace,
  id: string,
): Promise<Note | null> {
  return kv.get<Note>(keyFor(id), "json");
}

export async function listNotes(
  kv: KVNamespace,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await kv.list<NoteSummary>({
    prefix: PREFIX,
    limit: options.limit,
    cursor: options.cursor,
  });
  const notes = page.keys
    .flatMap((key) => (key.metadata ? [key.metadata] : []))
    // KV lists keys alphabetically, which for random IDs means no useful
    // order, so sort each page newest first.
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

export async function deleteNote(kv: KVNamespace, id: string): Promise<void> {
  await kv.delete(keyFor(id));
}
