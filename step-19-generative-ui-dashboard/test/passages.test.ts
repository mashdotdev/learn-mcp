// One passage per rule (step 8): the splitter shared by npm run embed, the
// add_policy_document tool and the CI eval, run on the real policy files.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LIMITS, PassageError, splitIntoPassages, titleOf } from "../src/passages";

const doc = ["# Discounts", "", "1. Up to 15% off without approval.", "2) Above 15% needs the sales manager.", "Not a rule.", "  3. Never combine discounts."].join("\n");

describe("splitIntoPassages", () => {
  it("makes one passage per numbered rule, keeping the line it is on", () => {
    expect(splitIntoPassages(doc)).toEqual([
      { line: 3, content: "Up to 15% off without approval." },
      { line: 4, content: "Above 15% needs the sales manager." },
      { line: 6, content: "Never combine discounts." },
    ]);
  });

  it("counts lines the same with Windows line endings", () => {
    expect(splitIntoPassages(doc.replace(/\n/g, "\r\n")).map((p) => p.line)).toEqual([3, 4, 6]);
  });

  it("refuses a document with no rules, too many rules, a long rule or too much text", () => {
    expect(() => splitIntoPassages("# Title\n\nJust prose.")).toThrow(PassageError);
    const many = Array.from({ length: LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule.`).join("\n");
    expect(() => splitIntoPassages(many)).toThrow(/61 rules; the limit is 60/);
    expect(() => splitIntoPassages(`1. ${"x".repeat(LIMITS.maxRuleChars + 1)}`)).toThrow(/line 1 is 1001 characters/);
    expect(() => splitIntoPassages("1. ok\n" + " ".repeat(LIMITS.maxChars))).toThrow(/limit is 8000/);
  });

  it("reads the title from the first heading", () => {
    expect(titleOf(doc)).toBe("Discounts");
    expect(titleOf("1. A rule.")).toBeUndefined();
  });
});

describe("the sample policies", () => {
  it("split into one passage per rule, with a lower discount limit for Northline", () => {
    const files = env.POLICY_FILES;
    expect(Object.keys(files).sort()).toEqual([
      "harbor/credit-terms.md", "harbor/discounts.md", "harbor/returns.md",
      "northline/credit-terms.md", "northline/discounts.md", "northline/returns.md",
    ]);
    for (const [name, text] of Object.entries(files)) {
      const rules = splitIntoPassages(text);
      expect(rules.length, name).toBe(text.split("\n").filter((l) => /^\d+\. /.test(l)).length);
      expect(titleOf(text), name).toBeTruthy();
    }
    expect(files["harbor/discounts.md"]).toMatch(/up to 15% off/);
    expect(files["northline/discounts.md"]).toMatch(/at most 10%/);
  });
});
