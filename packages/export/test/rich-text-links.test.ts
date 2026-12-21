import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import type { ContentAst } from "@notees/protocol";

import {
  buildExportDocument,
  nodeToMarkdown,
  renderExportDocumentToDocx,
  renderExportDocumentToHtml,
  renderExportDocumentToLatex,
  resolveExportOptions,
  type ExportContext,
  type ExportNode,
} from "../src/index.js";

const PAGE_ID = "aaaaaaaa-0000-4000-8000-0000000000d1";

function makeNode(contentAst: ContentAst): ExportNode {
  return {
    id: PAGE_ID,
    isClass: 0,
    isEmbedded: 0,
    contentAst,
    classIds: [],
    parentId: null,
    name: "Links",
    properties: [],
  } as unknown as ExportNode;
}

const CTX: ExportContext = { nameOf: () => undefined, childrenOf: () => [] };

describe("semantic link and verb marks in export formats", () => {
  const ast: ContentAst = [
    { type: "text", text: "Read " },
    {
      type: "text",
      text: "the API docs",
      marks: ["bold", { type: "link", href: "https://example.com/docs?a=1&b=2" }],
    },
    { type: "text", text: " or " },
    {
      type: "text",
      text: "supports",
      marks: [{ type: "verb", verb: "supports", metadata: { locator: "p. 9" } }],
    },
  ];

  it("Markdown encodes link-marked runs as [label](href) and verb marks via the verb convention", () => {
    const md = nodeToMarkdown(makeNode(ast), CTX, {});
    expect(md).toContain("[**the API docs**](https://example.com/docs?a=1&b=2)");
    expect(md).toContain("**supports** supports (p. 9)");
  });

  it("HTML wraps the formatted label in one real anchor with a safe href", () => {
    const html = renderExportDocumentToHtml(buildExportDocument(makeNode(ast), CTX, resolveExportOptions({})), resolveExportOptions({}));
    expect(html).toContain('<a href="https://example.com/docs?a=1&amp;b=2" rel="noreferrer"><strong>the API docs</strong></a>');
    expect(html).toContain('class="verb"');
  });

  it("LaTeX emits hyperref href and verb styling", () => {
    const tex = renderExportDocumentToLatex(buildExportDocument(makeNode(ast), CTX, resolveExportOptions({})), resolveExportOptions({}));
    expect(tex).toContain("\\href{https://example.com/docs?a=1\\&b=2}{");
    expect(tex).toContain("\\textbf{the API docs}");
  });

  it("DOCX emits a real w:hyperlink relationship for a link mark", async () => {
    const resolved = resolveExportOptions({});
    const bytes = await renderExportDocumentToDocx(buildExportDocument(makeNode(ast), CTX, resolved), resolved);
    const files = unzipSync(bytes);
    const documentXml = new TextDecoder().decode(files["word/document.xml"]);
    const relsXml = new TextDecoder().decode(files["word/_rels/document.xml.rels"]);
    expect(documentXml).toContain("<w:hyperlink ");
    expect(relsXml).toContain('Target="https://example.com/docs?a=1&amp;b=2"');
  });
});
