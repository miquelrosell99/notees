import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { contentAstSchema, type ContentAst, type TextMark } from "@notees/protocol";

import {
  applyMark,
  decodeInlineMarkdown,
  encodeInlineMarkdown,
  isAtLinkTrailingEdge,
  flattenAstToMarkdown,
  normalizeAst,
  normalizeExternalHref,
  normalizeTextMarks,
  removeMark,
  resolveInsertionMarks,
  sameMarks,
  sameTextMark,
  updateLink,
} from "../src/index.js";

describe("normalizeExternalHref", () => {
  it("accepts http, https, and mailto hrefs without rewriting their semantics", () => {
    expect(normalizeExternalHref("https://example.com/a_b?q=1&r=2#frag")).toBe("https://example.com/a_b?q=1&r=2#frag");
    expect(normalizeExternalHref("  HTTP://Example.COM:8080/X(Y)  ")).toBe("HTTP://Example.COM:8080/X(Y)");
    expect(normalizeExternalHref("https://example.com/Foo_(bar)")).toBe("https://example.com/Foo_(bar)");
    expect(normalizeExternalHref("mailto:user@example.com?subject=Hi")).toBe("mailto:user@example.com?subject=Hi");
    expect(normalizeExternalHref("https://example.com")).toBe("https://example.com");
  });

  it("rejects executable, unsupported, relative, and protocol-relative hrefs", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/id",
      "noteees://0192a000-0000-7000-8000-000000000001",
      "//example.com/path",
      "/relative/path",
      "example.com/no-scheme",
      "https://",
      "https://:8080/x",
      "https://@example.com/x",
      "mailto:",
      "mailto:@example.com",
      "",
      "   ",
    ]) {
      expect(normalizeExternalHref(bad), bad).toBeNull();
      expect(normalizeExternalHref(bad, "author"), bad).toBeNull();
    }
  });

  it("rejects control characters, embedded whitespace, and backslashes", () => {
    for (const bad of [
      "https://example.com/a b",
      "https://example.com/\npath",
      "https://example.com/\tpath",
      "https://example.com/\u0000path",
      "https://example.com/\u007fpath",
      "https:\\\\example.com\\path",
      `https://example.com/${"a".repeat(4096)}`,
    ]) {
      expect(normalizeExternalHref(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("parameterized text marks", () => {
  const linkA = { type: "link" as const, href: "https://example.com/a" };
  const linkB = { type: "link" as const, href: "https://example.com/b" };
  const verb = { type: "verb" as const, verb: "cites", metadata: { locator: "p. 42" } };

  it("compares parameterized marks by payload rather than object identity", () => {
    expect(sameTextMark(linkA, { type: "link", href: "https://example.com/a" })).toBe(true);
    expect(sameTextMark(linkA, linkB)).toBe(false);
    expect(sameTextMark(linkA, verb)).toBe(false);
    expect(sameTextMark(verb, { type: "verb", verb: "cites", metadata: { locator: "p. 42" } })).toBe(true);
    expect(sameTextMark("bold", "bold")).toBe(true);
    expect(sameTextMark("bold", linkA)).toBe(false);
  });

  it("treats mark arrays as order-independent sets and canonicalizes order and duplicates", () => {
    expect(sameMarks(["italic", "bold", linkA], [linkA, "bold", "italic"])).toBe(true);
    expect(sameMarks(["bold", linkA], [linkA])).toBe(false);
    expect(normalizeTextMarks(["italic", linkA, "bold", linkA, verb])).toEqual([
      "bold",
      "italic",
      linkA,
      verb,
    ]);
    expect(normalizeTextMarks([])).toBeUndefined();
  });
});

interface CodecVector {
  name: string;
  markdown: string;
  encodedMarkdown?: string;
  ast: ContentAst;
  plain: string;
}

const codecFixture = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../protocol/fixtures/rich-text-marks.json"), "utf8"),
) as {
  vectors: CodecVector[];
  verbLoweringVectors: Array<{ name: string; markdown: string; ast: ContentAst }>;
  boundaryVectors: Array<{ name: string; ast: ContentAst; pos: number; options: { storedLinkExit?: boolean; isPaste?: boolean }; expectedMarks: TextMark[] }>;
};

describe("canonical Markdown interchange codec (rich-text-marks.json)", () => {
  for (const vector of codecFixture.vectors) {
    it(`round-trips ${vector.name}`, () => {
      const parsed = contentAstSchema.parse(vector.ast);
      const expectedMarkdown = vector.encodedMarkdown ?? vector.markdown;
      expect(decodeInlineMarkdown(vector.markdown)).toEqual(parsed);
      expect(encodeInlineMarkdown(parsed)).toBe(expectedMarkdown);
      expect(decodeInlineMarkdown(expectedMarkdown)).toEqual(normalizeAst(parsed));
      expect(flattenAstToMarkdown(parsed)).toBe(vector.plain);
    });
  }

  it("lowers verb marks to the canonical Markdown verb convention", () => {
    for (const vector of codecFixture.verbLoweringVectors) {
      expect(encodeInlineMarkdown(contentAstSchema.parse(vector.ast))).toBe(vector.markdown);
    }
    expect(encodeInlineMarkdown([{ type: "text", text: "claim", marks: [{ type: "verb", verb: "supports" }] }])).toBe("**supports** claim");
  });

  it("decode with autolinkBareUrls: false converts explicit links only, leaving bare URLs literal", () => {
    const decoded = decodeInlineMarkdown("see [docs](https://example.com/docs) and https://bare.example", { autolinkBareUrls: false });
    expect(decoded).toEqual([
      { type: "text", text: "see " },
      { type: "text", text: "docs", marks: [{ type: "link", href: "https://example.com/docs" }] },
      { type: "text", text: " and https://bare.example" },
    ]);
  });

  it("applying and removing a link mark across a formatted range never severs formatting", () => {
    const base: ContentAst = [{ type: "text", text: "the API docs", marks: ["bold"] }];
    const linked = applyMark(base, 4, 12, { type: "link", href: "https://example.com/api" });
    expect(linked).toEqual([
      { type: "text", text: "the ", marks: ["bold"] },
      { type: "text", text: "API docs", marks: ["bold", { type: "link", href: "https://example.com/api" }] },
    ]);
    expect(encodeInlineMarkdown(linked)).toBe("**the** [**API docs**](https://example.com/api)");

    const updated = updateLink(linked, 4, 7, "https://example.com/v2");
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(encodeInlineMarkdown(updated.ast)).toBe("**the** [**API**](https://example.com/v2)[ **docs**](https://example.com/api)");
    }

    const cleared = removeMark(linked, 4, 12, "link");
    expect(cleared).toEqual(base);
  });

  it("refuses unsafe authored URLs and clears links with null", () => {
    const ast: ContentAst = [{ type: "text", text: "site" }];
    expect(updateLink(ast, 0, 4, "javascript:alert(1)").ok).toBe(false);
    const linked = updateLink(ast, 0, 4, " https://example.com ");
    expect(linked.ok).toBe(true);
    if (linked.ok) {
      expect(updateLink(linked.ast, 0, 4, null)).toEqual({ ok: true, ast });
    }
  });

  for (const vector of codecFixture.boundaryVectors) {
    it(`insertion boundary: ${vector.name}`, () => {
      expect(resolveInsertionMarks(vector.ast, vector.pos, vector.options)).toEqual(vector.expectedMarks);
    });
  }

  it("isAtLinkTrailingEdge is true only at the outer end of a contiguous link range", () => {
    const link = { type: "link", href: "https://example.com/a" } as const;
    const ast: ContentAst = [
      { type: "text", text: "see " },
      { type: "text", text: "the ", marks: [link] },
      { type: "text", text: "API", marks: ["bold", link] },
      { type: "text", text: " guide", marks: [link] },
      { type: "text", text: " now" },
    ];
    expect(isAtLinkTrailingEdge(ast, 4)).toBe(false);   // link start
    expect(isAtLinkTrailingEdge(ast, 8)).toBe(false);   // internal boundary between link runs
    expect(isAtLinkTrailingEdge(ast, 11)).toBe(false);  // internal boundary between link runs
    expect(isAtLinkTrailingEdge(ast, 17)).toBe(true);   // outer end of "the API guide" link
    expect(isAtLinkTrailingEdge(ast, 21)).toBe(false);  // plain prose end
  });
});
