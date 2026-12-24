/**
 * Pure AST migration from legacy Markdown `[label](href)` spans and atomic
 * `typed_link` tokens to semantic `link` and `verb` marks on text runs.
 *
 * Scope is strict by design:
 * - explicit `[label](href)` spans with safe hrefs only (bare URLs on existing
 *   nodes are never linkified);
 * - legacy `typed_link` tokens become `verb` marks on their word's text.
 *
 * Idempotent: `migrate(migrate(ast)) === migrate(ast)`. Labels containing
 * `[` or `]` are left literal so a label can never re-parse as a new link.
 */

import type { ContentAst, ContentToken, TextMark } from "@notees/protocol";

import { normalizeAst, upsertTextMark } from "./ast.js";
import { normalizeExternalHref } from "./links.js";

function findUnescaped(text: string, needle: string, from: number): number {
  let idx = text.indexOf(needle, from);
  while (idx !== -1) {
    let backslashes = 0;
    for (let i = idx - 1; i >= 0 && text[i] === "\\"; i -= 1) backslashes += 1;
    if (backslashes % 2 === 0) return idx;
    idx = text.indexOf(needle, idx + 1);
  }
  return -1;
}

function unescapeLabel(raw: string): string {
  return raw.replace(/\\([\\[\]])/g, "$1");
}

function parseSpanAt(text: string, openBracket: number): { end: number; href: string; label: string } | null {
  const closeBracket = findUnescaped(text, "]", openBracket + 1);
  if (closeBracket === -1 || closeBracket + 1 >= text.length || text[closeBracket + 1] !== "(") return null;
  const rawLabel = text.slice(openBracket + 1, closeBracket);
  if (rawLabel.length === 0 || rawLabel.includes("\n") || rawLabel.includes("[") || rawLabel.includes("]")) return null;
  const label = unescapeLabel(rawLabel);

  let cursor = closeBracket + 2;
  let destination: string;
  if (text[cursor] === "<") {
    const closeAngle = findUnescaped(text, ">", cursor + 1);
    if (closeAngle === -1 || text[closeAngle + 1] !== ")") return null;
    destination = text.slice(cursor + 1, closeAngle);
    cursor = closeAngle + 2;
  } else {
    let depth = 1;
    let i = cursor;
    for (; i < text.length; i += 1) {
      const ch = text[i]!;
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "\n") return null;
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) return null;
    destination = text.slice(cursor, i).replace(/\\([\\()])/g, "$1");
    cursor = i + 1;
  }
  const href = normalizeExternalHref(destination, "parse");
  return href === null ? null : { end: cursor, href, label };
}

function convertTextRuns(text: string, marks: readonly TextMark[] | undefined): ContentToken[] {
  const out: ContentToken[] = [];
  let plainStart = 0;
  let cursor = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      out.push({ type: "text", text: text.slice(plainStart, end), ...(marks !== undefined ? { marks: [...marks] } : {}) });
    }
  };
  while (cursor < text.length) {
    if (text[cursor] !== "[") {
      cursor += 1;
      continue;
    }
    const span = parseSpanAt(text, cursor);
    if (span === null) {
      cursor += 1;
      continue;
    }
    flushPlain(cursor);
    out.push({
      type: "text",
      text: span.label,
      marks: upsertTextMark(marks, { type: "link", href: span.href }),
    });
    cursor = span.end;
    plainStart = cursor;
  }
  flushPlain(text.length);
  return out;
}

function convertToken(token: ContentToken | Record<string, unknown>): ContentToken[] {
  if (token.type === "text" && typeof (token as { text?: unknown }).text === "string") {
    const t = token as Extract<ContentToken, { type: "text" }>;
    return convertTextRuns(t.text, t.marks);
  }
  if ((token as { type: string }).type === "typed_link") {
    const legacy = token as { verb?: unknown } & Record<string, unknown>;
    const verb = legacy.verb;
    const metadata = legacy.metadata as { locator?: string; candidateSpans?: string[] } | undefined;
    const text = typeof legacy.text === "string" && legacy.text !== "" ? legacy.text : " ";
    return [
      {
        type: "text",
        text,
        marks: [
          {
            type: "verb",
            verb: (typeof verb === "string" || typeof verb === "object" ? verb : "link") as never,
            ...(metadata !== undefined ? { metadata } : {}),
          },
        ],
      },
    ];
  }
  if (token.type === "quote" || token.type === "heading") {
    const kids = (token as { children: Parameters<typeof migrateAstToRichTextMarks>[0] }).children;
    return [{ ...token, children: migrateAstToRichTextMarks(kids) } as ContentToken];
  }
  return [token as ContentToken];
}

/** Migrate one content stream to semantic link/verb marks (idempotent, pure, non-mutating). */
export function migrateAstToRichTextMarks(ast: readonly unknown[]): ContentAst {
  const out: ContentToken[] = [];
  for (const raw of ast) {
    if (typeof raw !== "object" || raw === null) continue;
    out.push(...convertToken(raw as ContentToken));
  }
  return normalizeAst(out);
}

/** True when the stream contains anything `migrateAstToRichTextMarks` would rewrite. */
export function needsRichTextMarkMigration(ast: readonly unknown[]): boolean {
  return JSON.stringify(migrateAstToRichTextMarks(ast)) !== JSON.stringify(normalizeAst(ast as ContentAst));
}
