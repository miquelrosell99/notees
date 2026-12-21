/**
 * Semantic rich-text AST helpers: mark-family lookup, per-key upsert/remove,
 * and whole-stream canonicalization.
 */

import type { ContentAst, ContentToken, InlineToken, LinkMark, Mark, TextMark, VerbMark } from "@notees/protocol";

import { normalizeTextMarks, sameMarks } from "./marks.js";

export function isLinkMark(mark: TextMark): mark is LinkMark {
  return typeof mark === "object" && mark !== null && mark.type === "link";
}

export function isVerbMark(mark: TextMark): mark is VerbMark {
  return typeof mark === "object" && mark !== null && mark.type === "verb";
}

export function linkMarkOf(marks: readonly TextMark[] | undefined): LinkMark | undefined {
  return marks?.find(isLinkMark);
}

export function verbMarkOf(marks: readonly TextMark[] | undefined): VerbMark | undefined {
  return marks?.find(isVerbMark);
}

export function sameMarkKey(a: TextMark, b: TextMark): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.type === b.type;
}

/** Add or replace a mark in its family (boolean name, `link`, or `verb`), returning canonical order. */
export function upsertTextMark(marks: readonly TextMark[] | undefined, mark: TextMark): TextMark[] {
  const next = (marks ?? []).filter((m) => !sameMarkKey(m, mark));
  next.push(mark);
  return normalizeTextMarks(next) ?? [];
}

export function removeTextMark(marks: readonly TextMark[] | undefined, key: Mark | "link" | "verb"): TextMark[] {
  return (marks ?? []).filter((m) => (typeof m === "string" ? m !== key : m.type !== key));
}

/** Canonicalize a content stream: normalize run marks, drop empty runs, and coalesce equal-mark neighbours. */
export function normalizeAst(ast: InlineToken[]): InlineToken[];
export function normalizeAst(ast: ContentAst): ContentAst;
export function normalizeAst(ast: ContentAst): ContentAst {
  const out: ContentToken[] = [];
  for (const token of ast) {
    if (token.type === "text") {
      if (token.text === "") continue;
      const marks = normalizeTextMarks(token.marks);
      const last = out[out.length - 1];
      if (last !== undefined && last.type === "text" && sameMarks(last.marks, marks)) {
        out[out.length - 1] = {
          type: "text",
          text: last.text + token.text,
          ...(marks !== undefined ? { marks } : {}),
        };
      } else {
        out.push(marks !== undefined ? { type: "text", text: token.text, marks } : { type: "text", text: token.text });
      }
      continue;
    }
    if (token.type === "quote" || token.type === "heading") {
      out.push({ ...token, children: normalizeAst(token.children) });
      continue;
    }
    out.push(token);
  }
  return out;
}
