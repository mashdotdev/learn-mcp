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

// The most KV list calls one filtered listNotes makes. Without a cap, a filter
// that matches almost nothing would read the whole namespace in one call.
const MAX_FILTERED_READS = 10;

export async function listNotes(
  kv: KVNamespace,
  options: {
    limit: number;
    cursor?: string;
    category?: Category;
    // ISO 8601. Keeps notes created at or after this time.
    since?: string;
  },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  // The filters use only KV metadata (category, createdAt), so no note bodies
  // are read.
  const since = options.since ? Date.parse(options.since) : undefined;
  const matches = (n: NoteSummary) =>
    (!options.category || n.category === options.category) &&
    (since === undefined || Date.parse(n.createdAt) >= since);

  const notes: NoteSummary[] = [];
  let cursor = options.cursor;
  let done = false;
  // Filtering can leave a KV page with few or no matches, so keep reading
  // pages until there are enough. Each request asks only for as many keys as
  // are still needed, so every page is used in full and the cursor never
  // skips a note.
  for (let reads = 0; reads < MAX_FILTERED_READS && !done; reads++) {
    const page = await kv.list<NoteSummary>({
      prefix: PREFIX,
      limit: options.limit - notes.length,
      cursor,
    });
    for (const key of page.keys) {
      if (key.metadata && matches(key.metadata)) notes.push(key.metadata);
    }
    done = page.list_complete;
    cursor = page.list_complete ? undefined : page.cursor;
    if (notes.length >= options.limit) break;
  }

  // KV lists keys alphabetically, which for random IDs means no useful
  // order, so sort the result newest first.
  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, nextCursor: done ? null : (cursor ?? null) };
}

export async function deleteNote(kv: KVNamespace, id: string): Promise<void> {
  await kv.delete(keyFor(id));
}
