import { describe, expect, it } from "vitest";

import {
  normalizeExternalHref,
  normalizeTextMarks,
  sameMarks,
  sameTextMark,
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
