/**
 * Deterministic RGA (Replicated Growable Array) sequence CRDT over inline
 * content atoms: Unicode code points (with marks) + atomic rich tokens
 * (mentions, class links, embeds, math, breaks, islands).
 *
 * Convergence contract (normative: SCHEMA.md "Concurrent text editing"):
 * - Every element carries a globally unique id `[lamport, replica, index]`
 *   and an `origin` pointer (the element it was inserted after; `null` = head).
 * - Sibling insertions at the same origin order by DESCENDING id
 *   `(lamport, replica, index)`; descendants always follow their ancestor.
 *   This tree-path order is a strict total order independent of delivery
 *   order, so any permutation of the same operation set materializes the
 *   exact same token stream.
 * - Deletes tombstone elements in place so concurrent inserts anchored after
 *   a deleted character keep a stable origin.
 * - Structural `object.update { contentAst }` writes splice against the last
 *   LWW-written `baseAst` and its per-atom `baseAnchors` (never a live
 *   concurrent insertion), so `object.update` and `object.text.merge`
 *   commute in either arrival order.
 */

import type { ContentAst, ContentToken, Mark, OpPayload, TextAtom, TextEdit, TextElementId, TextSplice } from "@notees/protocol";

export const TEXT_CRDT_STATE_VERSION = 1;
/** Fixed seed replica id for elements derived from a pre-CRDT `contentAst` (sorts before any UUID). */
export const SEED_REPLICA_ID = "00000000-0000-0000-0000-000000000000";
/**
 * Reserved Lamport base for structural `object.update` LWW splices
 * (`SPLICE_LAMPORT_BASE + hlc.physical * 1000 + hlc.logical`). Monotonic with
 * the row-LWW gate and arrival-order independent; merge Lamports stay <= 1e12.
 */
export const SPLICE_LAMPORT_BASE = 1_000_000_000_000_000;

export interface TextElement {
  id: TextElementId;
  origin: TextElementId | null;
  atom: TextAtom;
  deleted: boolean;
}

export interface TextCrdtState {
  v: typeof TEXT_CRDT_STATE_VERSION;
  lamport: number;
  /** Last LWW-written full `contentAst` (the comparison space for structural `object.update` splices). */
  baseAst: ContentAst;
  /** One RGA anchor id per atom of `baseAst` — structural splices anchor here, never on concurrent inserts. */
  baseAnchors: TextElementId[];
  elements: TextElement[];
}

export function elementKey(id: TextElementId): string {
  return `${id[0]}:${id[1]}:${id[2]}`;
}

export function compareElementIds(a: TextElementId, b: TextElementId): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

function sameMarks(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameAtom(a: TextAtom, b: TextAtom): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "text" && b.kind === "text") {
    return a.char === b.char && sameMarks(a.marks, b.marks);
  }
  if (a.kind === "token" && b.kind === "token") {
    return JSON.stringify(a.token) === JSON.stringify(b.token);
  }
  return false;
}

/** Flatten a `ContentAst` into inline atoms (code points + atomic rich tokens). */
export function contentAstToAtoms(ast: ContentAst): TextAtom[] {
  const atoms: TextAtom[] = [];
  for (const token of ast) {
    if (token.type === "text") {
      for (const char of token.text) {
        atoms.push(token.marks !== undefined && token.marks.length > 0
          ? { kind: "text", char, marks: [...token.marks] }
          : { kind: "text", char });
      }
    } else {
      atoms.push({ kind: "token", token: token as unknown as Record<string, unknown> });
    }
  }
  return atoms;
}

/** Build a fresh RGA state from an AST using deterministic seed ids `[0, SEED_REPLICA_ID, index]`. */
export function seedTextState(ast: ContentAst): TextCrdtState {
  const elements: TextElement[] = [];
  const baseAnchors: TextElementId[] = [];
  let origin: TextElementId | null = null;
  for (const [index, atom] of contentAstToAtoms(ast).entries()) {
    const id: TextElementId = [0, SEED_REPLICA_ID, index];
    elements.push({ id, origin, atom, deleted: false });
    baseAnchors.push(id);
    origin = id;
  }
  return { v: TEXT_CRDT_STATE_VERSION, lamport: 0, baseAst: ast, baseAnchors, elements };
}

function buildIndex(elements: readonly TextElement[]): Map<string, TextElement> {
  const byId = new Map<string, TextElement>();
  for (const el of elements) byId.set(elementKey(el.id), el);
  return byId;
}

/**
 * Linearize elements in deterministic RGA order (including tombstones) in
 * O(N log N): sibling buckets under each known origin (and a root bucket for
 * `origin: null` or missing origins) sort by descending id, then an iterative
 * pre-order DFS visits each ancestor before its descendants. Identical to
 * comparing root-to-element origin paths, without O(N^2) path materialization.
 */
export function orderTextElements(elements: readonly TextElement[]): TextElement[] {
  const byId = buildIndex(elements);
  const roots: TextElement[] = [];
  const children = new Map<string, TextElement[]>();
  for (const el of elements) {
    const originKey = el.origin === null ? null : elementKey(el.origin);
    if (originKey === null || !byId.has(originKey)) {
      roots.push(el);
    } else {
      const list = children.get(originKey);
      if (list === undefined) children.set(originKey, [el]);
      else list.push(el);
    }
  }
  const byDescendingId = (a: TextElement, b: TextElement): number => -compareElementIds(a.id, b.id);
  roots.sort(byDescendingId);
  for (const list of children.values()) list.sort(byDescendingId);

  const out: TextElement[] = [];
  const visited = new Set<string>();
  const stack: TextElement[] = [];
  for (let i = roots.length - 1; i >= 0; i -= 1) stack.push(roots[i]!);
  while (stack.length > 0) {
    const el = stack.pop()!;
    const key = elementKey(el.id);
    if (visited.has(key)) continue;
    visited.add(key);
    out.push(el);
    const kids = children.get(key);
    if (kids !== undefined) {
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!);
    }
  }
  if (out.length < elements.length) {
    const cyclic = elements.filter((el) => !visited.has(elementKey(el.id))).sort(byDescendingId);
    for (const el of cyclic) {
      const key = elementKey(el.id);
      if (visited.has(key)) continue;
      visited.add(key);
      out.push(el);
    }
  }
  return out;
}

/** Materialize the live (non-tombstoned) `ContentAst`, coalescing adjacent code points with equal marks. */
export function materializeText(state: TextCrdtState): ContentAst {
  return materializeOrderedElements(orderTextElements(state.elements));
}

/** Coalesce already-RGA-ordered live elements into a `ContentAst` (shared by the SQL projections). */
export function materializeOrderedElements(orderedLive: readonly TextElement[]): ContentAst {
  const out: ContentAst = [];
  for (const el of orderedLive) {
    if (el.deleted) continue;
    if (el.atom.kind === "token") {
      out.push(el.atom.token as unknown as ContentToken);
      continue;
    }
    const marks = el.atom.marks !== undefined && el.atom.marks.length > 0 ? el.atom.marks : undefined;
    const last = out[out.length - 1];
    if (last !== undefined && last.type === "text" && sameMarks(last.marks, marks)) {
      last.text += el.atom.char;
    } else {
      out.push({ type: "text", text: el.atom.char, ...(marks !== undefined ? { marks: [...marks] } : {}) });
    }
  }
  return out;
}

function ensureState(state: TextCrdtState | null, currentAst: ContentAst): TextCrdtState {
  return state ?? seedTextState(currentAst);
}

/** Apply `object.text.merge` edits; commutative, associative, and idempotent over the element set. */
export function applyTextMerge(
  existing: TextCrdtState | null,
  currentAst: ContentAst,
  payload: OpPayload<"object.text.merge">,
  replicaId: string,
): TextCrdtState {
  const state = ensureState(existing, currentAst);
  const byId = buildIndex(state.elements);
  let lamport = Math.max(state.lamport, payload.lamport);
  for (const edit of payload.edits) {
    if (edit.type === "delete") {
      for (const target of edit.targets) {
        const el = byId.get(elementKey(target));
        if (el !== undefined) el.deleted = true;
      }
      continue;
    }
    let origin = edit.after;
    for (const [index, atom] of edit.atoms.entries()) {
      const id: TextElementId = [payload.lamport, replicaId, index];
      const key = elementKey(id);
      lamport = Math.max(lamport, payload.lamport);
      if (!byId.has(key)) {
        const el: TextElement = { id, origin, atom, deleted: false };
        state.elements.push(el);
        byId.set(key, el);
      }
      origin = id;
    }
  }
  return {
    v: TEXT_CRDT_STATE_VERSION,
    lamport,
    baseAst: state.baseAst,
    baseAnchors: state.baseAnchors,
    elements: orderTextElements(state.elements),
  };
}

/**
 * Splice a winning LWW `object.update { contentAst }` so concurrent
 * `object.text.merge` inserts commute identically in either arrival order.
 * When `textSplice` is present (authored by an RGA-aware client), its exact
 * author-observed `delete` ids are tombstoned and `atoms` are inserted after
 * `after`; unseen concurrent merges survive. Without `textSplice`, the diff
 * falls back to the last LWW `baseAst`/`baseAnchors`.
 */
export function spliceTextUpdate(
  existing: TextCrdtState | null,
  currentAst: ContentAst,
  nextAst: ContentAst,
  replicaId: string,
  hlc: { physical: number; logical: number },
  textSplice?: TextSplice,
): TextCrdtState {
  const state = ensureState(existing, currentAst);
  const byId = buildIndex(state.elements);
  const lamport = SPLICE_LAMPORT_BASE + hlc.physical * 1000 + hlc.logical;
  let insertedIds: TextElementId[];
  let nextAnchors: TextElementId[];

  if (textSplice !== undefined) {
    for (const target of textSplice.delete) {
      const el = byId.get(elementKey(target));
      if (el !== undefined) el.deleted = true;
    }
    insertedIds = [];
    let origin: TextElementId | null = textSplice.after;
    for (const [offset, atom] of textSplice.atoms.entries()) {
      const id: TextElementId = [lamport, replicaId, offset];
      const key = elementKey(id);
      if (!byId.has(key)) {
        const el: TextElement = { id, origin, atom, deleted: false };
        state.elements.push(el);
        byId.set(key, el);
      }
      insertedIds.push(id);
      origin = id;
    }
    nextAnchors = [...textSplice.prefixAnchors, ...insertedIds, ...textSplice.suffixAnchors];
  } else {
    const baseAtoms = contentAstToAtoms(state.baseAst);
    const nextAtoms = contentAstToAtoms(nextAst);

    let prefix = 0;
    while (prefix < baseAtoms.length && prefix < nextAtoms.length && sameAtom(baseAtoms[prefix]!, nextAtoms[prefix]!)) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < baseAtoms.length - prefix &&
      suffix < nextAtoms.length - prefix &&
      sameAtom(baseAtoms[baseAtoms.length - 1 - suffix]!, nextAtoms[nextAtoms.length - 1 - suffix]!)
    ) {
      suffix += 1;
    }

    for (let i = prefix; i < baseAtoms.length - suffix; i += 1) {
      const el = byId.get(elementKey(state.baseAnchors[i]!));
      if (el !== undefined) el.deleted = true;
    }

    insertedIds = [];
    let origin: TextElementId | null = prefix > 0 ? state.baseAnchors[prefix - 1]! : null;
    for (const [offset, atom] of nextAtoms.slice(prefix, nextAtoms.length - suffix).entries()) {
      const id: TextElementId = [lamport, replicaId, offset];
      const key = elementKey(id);
      if (!byId.has(key)) {
        const el: TextElement = { id, origin, atom, deleted: false };
        state.elements.push(el);
        byId.set(key, el);
      }
      insertedIds.push(id);
      origin = id;
    }

    nextAnchors = [
      ...state.baseAnchors.slice(0, prefix),
      ...insertedIds,
      ...state.baseAnchors.slice(baseAtoms.length - suffix),
    ];
  }

  return {
    v: TEXT_CRDT_STATE_VERSION,
    lamport: state.lamport,
    baseAst: nextAst,
    baseAnchors: nextAnchors,
    elements: orderTextElements(state.elements),
  };
}

/** Build the author-observed RGA splice from `state`'s live text to `nextAst` for `object.update`. */
export function buildTextSplice(state: TextCrdtState, nextAst: ContentAst): TextSplice {
  const live = orderTextElements(state.elements).filter((el) => !el.deleted);
  const nextAtoms = contentAstToAtoms(nextAst);

  let prefix = 0;
  while (prefix < live.length && prefix < nextAtoms.length && sameAtom(live[prefix]!.atom, nextAtoms[prefix]!)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < live.length - prefix &&
    suffix < nextAtoms.length - prefix &&
    sameAtom(live[live.length - 1 - suffix]!.atom, nextAtoms[nextAtoms.length - 1 - suffix]!)
  ) {
    suffix += 1;
  }
  return {
    prefixAnchors: live.slice(0, prefix).map((el) => el.id),
    delete: live.slice(prefix, live.length - suffix).map((el) => el.id),
    after: prefix > 0 ? live[prefix - 1]!.id : null,
    atoms: nextAtoms.slice(prefix, nextAtoms.length - suffix),
    suffixAnchors: suffix > 0 ? live.slice(live.length - suffix).map((el) => el.id) : [],
  };
}

/**
 * Author minimal `object.text.merge` edits transforming the live `currentAst`
 * into `nextAst` (common prefix/suffix trim over live atoms; removed live
 * elements are tombstoned and new atoms inserted after the live prefix anchor).
 */
export function buildTextMergeEdits(
  state: TextCrdtState,
  nextAst: ContentAst,
): { lamport: number; edits: TextEdit[] } {
  const live = orderTextElements(state.elements).filter((el) => !el.deleted);
  const nextAtoms = contentAstToAtoms(nextAst);

  let prefix = 0;
  while (prefix < live.length && prefix < nextAtoms.length && sameAtom(live[prefix]!.atom, nextAtoms[prefix]!)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < live.length - prefix &&
    suffix < nextAtoms.length - prefix &&
    sameAtom(live[live.length - 1 - suffix]!.atom, nextAtoms[nextAtoms.length - 1 - suffix]!)
  ) {
    suffix += 1;
  }

  const edits: TextEdit[] = [];
  const removed = live.slice(prefix, live.length - suffix);
  if (removed.length > 0) {
    edits.push({ type: "delete", targets: removed.map((el) => el.id) });
  }
  const inserted = nextAtoms.slice(prefix, nextAtoms.length - suffix);
  if (inserted.length > 0) {
    const anchor = prefix > 0 ? live[prefix - 1]!.id : null;
    edits.push({ type: "insert", after: anchor, atoms: inserted as Extract<TextEdit, { type: "insert" }>["atoms"] });
  }
  return { lamport: state.lamport + 1, edits };
}
