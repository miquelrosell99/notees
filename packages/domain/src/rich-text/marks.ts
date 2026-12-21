/**
 * Parameterized text-mark comparison and canonicalization shared by the RGA
 * CRDT, the editor mark kernel, and the Markdown/HTML codecs.
 */

import { MARKS, type Mark, type TextMark } from "@notees/protocol";

function isBuiltinMark(mark: TextMark): mark is Mark {
  return typeof mark === "string";
}

/** Structural equality for one mark (parameterized marks compare by payload, never object identity). */
export function sameTextMark(a: TextMark, b: TextMark): boolean {
  if (isBuiltinMark(a) || isBuiltinMark(b)) return a === b;
  if (a.type !== b.type) return false;
  if (a.type === "link" && b.type === "link") return a.href === b.href;
  if (a.type === "verb" && b.type === "verb") {
    const leftVerb = typeof a.verb === "string" ? a.verb : `schema:${a.verb.propertySchemaId}`;
    const rightVerb = typeof b.verb === "string" ? b.verb : `schema:${b.verb.propertySchemaId}`;
    return leftVerb === rightVerb && JSON.stringify(a.metadata ?? null) === JSON.stringify(b.metadata ?? null);
  }
  return false;
}

function markSortRank(mark: TextMark): number {
  if (isBuiltinMark(mark)) return MARKS.indexOf(mark);
  return MARKS.length + (mark.type === "link" ? 0 : 1);
}

/** Canonical run mark order (builtins in `MARKS` order, then link, then verb); drops exact duplicates. */
export function normalizeTextMarks(marks: readonly TextMark[] | undefined): TextMark[] | undefined {
  if (marks === undefined || marks.length === 0) return undefined;
  const sorted = [...marks].sort((a, b) => markSortRank(a) - markSortRank(b));
  const out: TextMark[] = [];
  for (const mark of sorted) {
    if (out.length === 0 || !sameTextMark(out[out.length - 1]!, mark)) out.push(mark);
  }
  return out.length > 0 ? out : undefined;
}

/** Order-independent set equality over a run's marks. */
export function sameMarks(a: readonly TextMark[] | undefined, b: readonly TextMark[] | undefined): boolean {
  const left = normalizeTextMarks(a) ?? [];
  const right = normalizeTextMarks(b) ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (!sameTextMark(left[i]!, right[i]!)) return false;
  }
  return true;
}
