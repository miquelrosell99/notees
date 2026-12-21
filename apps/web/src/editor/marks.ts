/**
 * Mark commands over prose offsets — pure token-range operations over
 * parameterized `TextMark`s. Toggling a boolean mark never drops a run's
 * `link` or `verb` marks, and link/verb marks themselves apply and clear over
 * arbitrary text ranges without breaking label formatting.
 */

import type { ContentAst, ContentToken, Mark, TextMark } from "@notees/protocol";
import {
  markProseSpans,
  removeMark as domainRemoveMark,
  applyMark as domainApplyMark,
  sameMarks,
} from "@notees/domain";
import type { ClassNameResolver, MentionNameResolver } from "@/editor/prose.js";

export function applyMarkToRange(
  ast: readonly unknown[],
  start: number,
  end: number,
  mark: TextMark,
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): ContentAst {
  return domainApplyMark(ast, start, end, mark, resolveClassName, resolveMentionName);
}

export function removeMarkFromRange(
  ast: readonly unknown[],
  start: number,
  end: number,
  mark: Mark | "link" | "verb",
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): ContentAst {
  return domainRemoveMark(ast, start, end, mark, resolveClassName, resolveMentionName);
}

/** Boolean marks shared by EVERY text run the range covers. */
export function marksOnRange(
  ast: readonly unknown[],
  start: number,
  end: number,
  resolveClassName?: ClassNameResolver,
  resolveMentionName?: MentionNameResolver,
): Set<Mark> {
  const shared = new Set<Mark>(["bold", "italic", "strike", "highlight", "code"]);
  if (start >= end) return shared.clear(), shared;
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
