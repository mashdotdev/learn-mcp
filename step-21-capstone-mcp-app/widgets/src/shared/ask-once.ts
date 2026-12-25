// Sends each request to the chat at most once. A client test found the
// reorder form's "Show the order" button sending the same message six times:
// the order opens in the chat, not in the form, so the form looked unchanged
// and the button got pressed again. A request the chat app refused is
// forgotten, so the user can try it again.
//
// Kept apart from the React code so a unit test can check it
// (test/widget-format.test.ts).
export type Ask = (text: string) => Promise<string | null>;

export function askOnce(ask: Ask): { ask: Ask; wasAsked: (text: string) => boolean } {
  const asked = new Set<string>();
  return {
    ask: async (text) => {
      if (asked.has(text)) return null;
      asked.add(text);
      const error = await ask(text);
      if (error !== null) asked.delete(text);
      return error;
    },
    wasAsked: (text) => asked.has(text),
  };
}
