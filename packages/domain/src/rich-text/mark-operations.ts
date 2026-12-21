/**
 * Pure prose-range mark operations and deterministic insertion-boundary
 * semantics shared by every editor surface.
 */

import type { ContentAst, ContentToken, Mark, TextMark } from "@notees/protocol";

import { linkMarkOf, normalizeAst, removeTextMark, upsertTextMark, verbMarkOf } from "./ast.js";
import { normalizeExternalHref } from "./links.js";
import { sameMarks } from "./marks.js";

export type ClassNameResolver = (classId: string) => string | null | undefined;
export type MentionNameResolver = (targetNodeId: string) => string | null | undefined;

export interface MarkProseSpan {
  tokenIndex: number;
  start: number;
  end: number;
}

function mentionLabel(token: Record<string, unknown>, resolveMentionName?: MentionNameResolver): string {
  if (typeof token.customLabel === "string" && token.customLabel.length > 0) return token.customLabel;
  if (typeof token.targetNodeId === "string" && token.targetNodeId.length > 0) {
    const resolved = resolveMentionName?.(token.targetNodeId);
    if (typeof resolved === "string" && resolved.length > 0) return resolved;
  }
  return resolveMentionName !== undefined && typeof token.targetNodeId === "string" ? token.targetNodeId : "";
}

function chipLabel(token: Record<string, unknown>, resolveClassName?: ClassNameResolver): string {
  if (typeof token.displayText === "string") return token.displayText;
  if (typeof token.classId === "string") return resolveClassName?.(token.classId) ?? "";
  return "";
}

/** Prose offset ranges matching the editor's plain-text projection (hard_break = 1, mentions/chips = resolved label). */
export function markProseSpans(
  ast: readonly unknown[],
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): MarkProseSpan[] {
  const spans: MarkProseSpan[] = [];
  let offset = 0;
  const measure = (tokens: readonly unknown[]): number => {
    let length = 0;
    for (const token of tokens) {
      if (typeof token !== "object" || token === null) continue;
      const t = token as Record<string, unknown>;
      switch (t.type) {
        case "text":
        case "typed_link":
          if (typeof t.text === "string") length += t.text.length;
          break;
        case "mention":
          length += mentionLabel(t, resolveMentionName).length;
          break;
        case "class_link":
          length += chipLabel(t, resolveClassName).length;
          break;
        case "math":
          if (typeof t.expression === "string") length += t.expression.length;
          break;
        case "hard_break":
          length += 1;
          break;
        case "quote":
        case "heading":
          if (Array.isArray(t.children)) length += measure(t.children);
          break;
        default:
          break;
      }
    }
    return length;
  };
  ast.forEach((token, tokenIndex) => {
    const length = measure([token]);
    spans.push({ tokenIndex, start: offset, end: offset + length });
    offset += length;
  });
  return spans;
}

function mapTextRange(
  ast: readonly unknown[],
  start: number,
  end: number,
  mapMarks: (marks: readonly TextMark[]) => TextMark[],
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): ContentAst {
  if (start >= end) return normalizeAst(ast as ContentAst);
  const spans = markProseSpans(ast, resolveClassName, resolveMentionName);
  const out: ContentToken[] = [];
  ast.forEach((raw, index) => {
    const token = raw as ContentToken;
    const span = spans[index]!;
    if (token.type !== "text" || span.end <= start || span.start >= end) {
      out.push(token);
      return;
    }
    const from = Math.max(start, span.start) - span.start;
    const to = Math.min(end, span.end) - span.start;
    const before = token.text.slice(0, from);
    const covered = token.text.slice(from, to);
    const after = token.text.slice(to);
    if (before !== "") out.push({ type: "text", text: before, ...(token.marks !== undefined ? { marks: token.marks } : {}) });
    if (covered !== "") {
      const nextMarks = mapMarks(token.marks ?? []);
      out.push({ type: "text", text: covered, ...(nextMarks.length > 0 ? { marks: nextMarks } : {}) });
    }
    if (after !== "") out.push({ type: "text", text: after, ...(token.marks !== undefined ? { marks: token.marks } : {}) });
  });
  return normalizeAst(out);
}

export function applyMark(
  ast: readonly unknown[],
  start: number,
  end: number,
  mark: TextMark,
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): ContentAst {
  return mapTextRange(ast, start, end, (marks) => upsertTextMark(marks, mark), resolveClassName, resolveMentionName);
}

export function removeMark(
  ast: readonly unknown[],
  start: number,
  end: number,
  key: Mark | "link" | "verb",
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): ContentAst {
  return mapTextRange(ast, start, end, (marks) => removeTextMark(marks, key), resolveClassName, resolveMentionName);
}

export type LinkUpdateResult = { ok: true; ast: ContentAst } | { ok: false; error: string };

/** Apply (`href` string) or clear (`href: null`) a link mark over `[start, end)`, validating via `normalizeExternalHref`. */
export function updateLink(
  ast: readonly unknown[],
  start: number,
  end: number,
  href: string | null,
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): LinkUpdateResult {
  if (href === null) return { ok: true, ast: removeMark(ast, start, end, "link", resolveClassName, resolveMentionName) };
  const normalized = normalizeExternalHref(href, "author");
  if (normalized === null) return { ok: false, error: "Enter a valid http, https, or mailto URL" };
  return { ok: true, ast: applyMark(ast, start, end, { type: "link", href: normalized }, resolveClassName, resolveMentionName) };
}

export interface InsertionMarkOptions {
  /** Explicit trailing-edge exit (Right arrow, unlink command, or caret moved outside the link). */
  storedLinkExit?: boolean;
  /** Pasted plain text / external HTML never inherits an ambient link mark. */
  isPaste?: boolean;
  resolveClassName?: ClassNameResolver;
  resolveMentionName?: MentionNameResolver;
}

/**
 * Deterministic insertion marks at `pos`:
 * - strictly inside a text run: inherit its marks (link and verb included);
 * - at a link start: never inherit `link`/`verb`; boolean marks come from the preceding run;
 * - at a link end: inherit `link` (and boolean marks) by default unless `storedLinkExit` is set;
 * - pasted content never inherits an ambient link or verb mark.
 */
export function resolveInsertionMarks(
  ast: readonly unknown[],
  pos: number,
  options: InsertionMarkOptions = {},
): TextMark[] {
  if (options.isPaste) return [];
  const spans = markProseSpans(ast, options.resolveClassName, options.resolveMentionName);
  let currentMarks: readonly TextMark[] = [];
  let previousMarks: readonly TextMark[] = [];
  let found = false;

  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    const token = ast[span.tokenIndex] as ContentToken;
    if (pos > span.start && pos < span.end) {
      return token.type === "text" ? [...(token.marks ?? [])] : [];
    }
    if (pos === span.start && token.type === "text") {
      currentMarks = token.marks ?? [];
      for (let j = i - 1; j >= 0; j -= 1) {
        const prevToken = ast[spans[j]!.tokenIndex] as ContentToken;
        if (spans[j]!.end === pos && prevToken.type === "text") {
          previousMarks = prevToken.marks ?? [];
          break;
        }
      }
      found = true;
      break;
    }
    if (pos === span.end && span.end > span.start) {
      if (token.type === "text") {
        const base = (token.marks ?? []).filter((m) => typeof m === "string" || (m.type === "link" && !options.storedLinkExit));
        return base;
      }
      return [];
    }
  }

  if (!found) {
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      const span = spans[i]!;
      const token = ast[span.tokenIndex] as ContentToken;
      if (span.end === pos && token.type === "text") return [...(token.marks ?? [])];
      if (span.start < pos && span.end > span.start) break;
    }
    return [];
  }

  if (pos === 0) {
    return currentMarks.filter((m): m is Mark => typeof m === "string");
  }
  return previousMarks.filter((m): m is Mark => typeof m === "string");
}

/** True when `pos` sits at the outer trailing edge of a contiguous link-marked range. */
export function isAtLinkTrailingEdge(
  ast: readonly unknown[],
  pos: number,
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): boolean {
  const spans = markProseSpans(ast, resolveClassName, resolveMentionName);
  let endHref: string | null = null;
  let nextHref: string | null = null;
  for (const span of spans) {
    const token = ast[span.tokenIndex] as ContentToken;
    if (token.type !== "text") continue;
    if (span.end === pos && span.end > span.start) endHref = linkMarkOf(token.marks)?.href ?? null;
    if (span.start === pos) {
      nextHref = linkMarkOf(token.marks)?.href ?? null;
      break;
    }
  }
  if (endHref === null) return false;
  return nextHref !== endHref;
}

/** Marks shared by every text run the range covers (drives toolbar active state). */
export function marksOnRange(
  ast: readonly unknown[],
  start: number,
  end: number,
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): Set<Mark> {
  const shared = new Set<Mark>(["bold", "italic", "strike", "highlight", "code"]);
  if (start >= end) return new Set();
  const spans = markProseSpans(ast, resolveClassName, resolveMentionName);
  let coveredAny = false;
  ast.forEach((raw, index) => {
    const token = raw as ContentToken;
    const span = spans[index]!;
    if (token.type !== "text" || span.end <= start || span.start >= end) return;
    coveredAny = true;
    for (const mark of [...shared]) {
      if (!sameMarks([mark], (token.marks ?? []).filter((m) => m === mark))) shared.delete(mark);
    }
  });
  return coveredAny ? shared : new Set();
}
