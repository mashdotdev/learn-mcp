// Splits a policy document into passages: ONE PASSAGE PER RULE (book lessons
// 19.13 and 19.16). A rule is a line that starts with its number ("3. ..." or
// "3) ..."). Each passage keeps the line it was on in the document as written,
// so an answer can cite "Discounts, line 5" and a person can check it.
//
// Why one rule and not a paragraph or a whole document: an embedding is one
// direction for the whole text. A whole document's direction is the average of
// all its rules, close to every question about it and closest to none; the
// book's question set fell from 10 of 10 found to 7 of 10 that way. One rule
// per passage keeps each direction sharp and each citation exact.
//
// No imports: the embed script, the add_policy_document tool and the CI eval
// all split with this one function, so they can never disagree.

export const LIMITS = {
  // The whole document, in characters: a policy, not a manual.
  maxChars: 8000,
  maxRules: 60,
  // One rule: a sentence or two. Matches policy_passages.content's CHECK.
  maxRuleChars: 1000,
} as const;

export interface Passage {
  // 1-based line number in the document as written.
  line: number;
  // The rule's text, without its number.
  content: string;
}

export class PassageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PassageError";
  }
}

const RULE = /^\s*\d+[.)]\s+(\S.*)$/;

export function splitIntoPassages(text: string): Passage[] {
  if (text.length > LIMITS.maxChars) {
    throw new PassageError(
      `The document is ${text.length} characters; the limit is ${LIMITS.maxChars}. Split it into smaller documents.`,
    );
  }
  const passages: Passage[] = [];
  text.replace(/\r\n?/g, "\n").split("\n").forEach((raw, i) => {
    const rule = RULE.exec(raw)?.[1]?.trim();
    if (!rule) return; // a title, a heading or a blank line: not a rule
    if (rule.length > LIMITS.maxRuleChars) {
      throw new PassageError(
        `The rule on line ${i + 1} is ${rule.length} characters; the limit is ${LIMITS.maxRuleChars}. Split it into shorter rules.`,
      );
    }
    passages.push({ line: i + 1, content: rule });
  });
  if (passages.length === 0) {
    throw new PassageError('No numbered rules found. Write one rule per line, each starting with its number, like "1. ...".');
  }
  if (passages.length > LIMITS.maxRules) {
    throw new PassageError(`The document has ${passages.length} rules; the limit is ${LIMITS.maxRules}. Split it into smaller documents.`);
  }
  return passages;
}

// The document's title: its first "# " heading, if it has one.
export function titleOf(text: string): string | undefined {
  return /^#\s+(.+?)\s*$/m.exec(text)?.[1];
}
