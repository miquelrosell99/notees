import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ContentAst } from "@notees/protocol";

import { InlineTokens } from "../src/ui/InlineTokens.js";
import { applyTextEdit } from "../src/editor/edit-apply.js";
import { applyMarkToRange, marksOnRange, removeMarkFromRange } from "../src/editor/marks.js";
import { htmlToInlineMarkdown } from "../src/editor/paste.js";

const LINK = { type: "link", href: "https://example.com/api" } as const;

describe("semantic link marks in web editor and renderer", () => {
  it("renders a link mark as one anchor with its label formatting and safe href", () => {
    const ast: ContentAst = [
      { type: "text", text: "the " },
      { type: "text", text: "API docs", marks: ["bold", LINK] },
    ];
    const { container } = render(<InlineTokens tokens={ast} />);
    const anchor = container.querySelector("a.nt-hyperlink");
    expect(anchor?.getAttribute("href")).toBe("https://example.com/api");
    expect(anchor?.textContent).toBe("API docs");
    expect(anchor?.querySelector("strong")?.textContent).toBe("API docs");
    expect(container.textContent).toBe("the API docs");
  });

  it("keeps javascript: link marks unlinked and renders verb marks with the verb title", () => {
    const unsafe = render(
      <InlineTokens tokens={[{ type: "text", text: "bad", marks: [{ type: "link", href: "javascript:alert(1)" }] }]} />,
    );
    expect(unsafe.container.querySelector("a")).toBeNull();
    expect(unsafe.container.textContent).toBe("bad");

    const verb = render(
      <InlineTokens tokens={[{ type: "text", text: "contradicts", marks: [{ type: "verb", verb: "contradicts" }] }]} />,
    );
    expect(verb.container.querySelector(".nt-typed-link")?.getAttribute("title")).toBe("contradicts");
    expect(verb.container.textContent).toBe("contradicts");
  });

  it("inherits the link when typing inside or at the trailing edge, and exits with storedLinkExit", () => {
    const base: ContentAst = [
      { type: "text", text: "see " },
      { type: "text", text: "docs", marks: [LINK] },
    ];
    const inside = applyTextEdit(base, "see doXcs");
    expect(inside).toEqual([
      { type: "text", text: "see " },
      { type: "text", text: "doXcs", marks: [LINK] },
    ]);
    const atEnd = applyTextEdit(base, "see docs!");
    expect(atEnd).toEqual([
      { type: "text", text: "see " },
      { type: "text", text: "docs!", marks: [LINK] },
    ]);
    const exited = applyTextEdit(base, "see docs!", undefined, undefined, { storedLinkExit: true });
    expect(exited).toEqual([
      { type: "text", text: "see " },
      { type: "text", text: "docs", marks: [LINK] },
      { type: "text", text: "!" },
    ]);
  });

  it("boolean mark toggles preserve link marks on covered text runs", () => {
    const base: ContentAst = [{ type: "text", text: "label", marks: [LINK] }];
    const toggled = applyMarkToRange(base, 0, 5, "bold");
    expect(marksOnRange(toggled, 0, 5).has("bold")).toBe(true);
    expect(toggled).toEqual([{ type: "text", text: "label", marks: ["bold", LINK] }]);
    expect(removeMarkFromRange(toggled, 0, 5, "link")).toEqual([{ type: "text", text: "label", marks: ["bold"] }]);
  });

  it("converts pasted HTML anchors and formatting to inline Markdown without scripts or styles", () => {
    expect(htmlToInlineMarkdown('<p>See <a href="https://example.com/x">docs</a></p><script>evil()</script>')).toBe(
      "See [docs](https://example.com/x)",
    );
  });
});
