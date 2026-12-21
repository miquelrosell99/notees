/**
 * Capture-slice helpers — typed_link candidateSpans (record-don't-resolve).
 *
 * SCHEMA.md says candidateSpans is an "ordered nearest-first token id list",
 * but the flat content grammar has no token ids (the protocol amendment on
 * the typed_link row, decided). The pragmatic interpretation,
 * computed on every block save: each typed_link mark's candidateSpans is the
 * list of targetNodeIds of the MENTION tokens in the same block, ordered by
 * prose distance from the mark's start to the mention's start, deduped,
 * capped at 8. Top-level stream only — mentions nested inside quote children
 * are out of scope for the capture slice.
 */

import { proseSpans } from "@/editor/prose.js";

const CANDIDATE_SPANS_CAP = 8;

/**
 * candidateSpans for every typed_link in the stream, as targetNodeId lists
 * (nearest-first by prose distance, deduped, cap 8). Returns a map from
 * token index to list; empty when there is nothing to record.
 * NOTE: distances ride the RESOLVER-FREE projection (chips invisible) — this
 * metadata is stored on every writer's save (editor, CLI, server), so the
 * computation basis must stay writer-agnostic; only the editor's interactive
 * offset math resolves chip labels.
 */
export function computeCandidateSpans(ast: readonly unknown[]): Map<number, string[]> {
  const result = new Map<number, string[]>();
  const spans = proseSpans(ast);
  const mentionSpans: { index: number; start: number; target: string }[] = [];
  ast.forEach((token, index) => {
    if (typeof token !== "object" || token === null) return;
    const t = token as Record<string, unknown>;
    if (t.type === "mention" && typeof t.targetNodeId === "string") {
      mentionSpans.push({ index, start: spans[index]!.start, target: t.targetNodeId });
    }
  });
  if (mentionSpans.length === 0) return result;
  ast.forEach((token, index) => {
    if (typeof token !== "object" || token === null) return;
    const t = token as Record<string, unknown>;
    const isVerbToken =
      t.type === "typed_link" ||
      (t.type === "text" && Array.isArray(t.marks) && t.marks.some((m) => typeof m === "object" && m !== null && (m as { type?: unknown }).type === "verb"));
    if (!isVerbToken) return;
    const markStart = spans[index]!.start;
    const nearest = [...mentionSpans]
      .sort((a, b) => Math.abs(a.start - markStart) - Math.abs(b.start - markStart) || a.start - b.start)
      .map((mention) => mention.target)
      .filter((target, position, list) => list.indexOf(target) === position)
      .slice(0, CANDIDATE_SPANS_CAP);
    result.set(index, nearest);
  });
  return result;
}

/**
 * Return the stream with every typed_link's metadata.candidateSpans set to
 * the computed list. Non-mutating; returns the input reference when nothing
 * changes (no typed_links, or spans already current).
 */
export function withCandidateSpans<T extends readonly unknown[]>(ast: T): T {
  const spans = proseSpans(ast);
  const mentionSpans: { start: number; target: string }[] = [];
  ast.forEach((token, index) => {
    if (typeof token !== "object" || token === null) return;
    const t = token as Record<string, unknown>;
    if (t.type === "mention" && typeof t.targetNodeId === "string") {
      mentionSpans.push({ start: spans[index]!.start, target: t.targetNodeId });
    }
  });
  const nearestFor = (start: number): string[] =>
    mentionSpans
      .slice()
      .sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start) || a.start - b.start)
      .map((m) => m.target)
      .filter((target, position, list) => list.indexOf(target) === position)
      .slice(0, CANDIDATE_SPANS_CAP);

  const hasVerbTokens = ast.some((token) => {
    if (typeof token !== "object" || token === null) return false;
    const t = token as Record<string, unknown>;
    if (t.type === "typed_link") return true;
    return t.type === "text" && Array.isArray(t.marks) && t.marks.some((m) => typeof m === "object" && m !== null && (m as { type?: unknown }).type === "verb");
  });
  if (!hasVerbTokens) return ast;

  const sameList = (a: unknown, b: string[]): boolean =>
    Array.isArray(a) && a.length === b.length && a.every((id, i) => id === b[i]);

  let changed = false;
  const next = ast.map((token, index) => {
    if (typeof token !== "object" || token === null) return token;
    const t = token as Record<string, unknown>;
    if (t.type === "typed_link") {
      const metadata = (typeof t.metadata === "object" && t.metadata !== null ? t.metadata : {}) as Record<string, unknown>;
      const nearest = nearestFor(spans[index]!.start);
      if (sameList(metadata.candidateSpans, nearest)) return token;
      changed = true;
      return { ...t, metadata: { ...metadata, candidateSpans: nearest } };
    }
    if (t.type === "text" && Array.isArray(t.marks)) {
      let marksChanged = false;
      const marks = t.marks.map((mark) => {
        if (typeof mark !== "object" || mark === null || (mark as { type?: unknown }).type !== "verb") return mark;
        const m = mark as Record<string, unknown>;
        const metadata = (typeof m.metadata === "object" && m.metadata !== null ? m.metadata : {}) as Record<string, unknown>;
        const nearest = nearestFor(spans[index]!.start);
        if (sameList(metadata.candidateSpans, nearest)) return mark;
        marksChanged = true;
        return { ...m, metadata: { ...metadata, candidateSpans: nearest } };
      });
      if (!marksChanged) return token;
      changed = true;
      return { ...t, marks };
    }
    return token;
  });
  return (changed ? next : ast) as T;
}
