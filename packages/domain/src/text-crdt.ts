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

import { MARKS, type ContentAst, type ContentToken, type Mark, type MarkEditOp, type OpPayload, type TextAtom, type TextEdit, type TextElementId, type TextMark, type TextSplice } from "@notees/protocol";

import { linkMarkOf, removeTextMark, upsertTextMark, verbMarkOf } from "./rich-text/ast.js";
import { normalizeTextMarks, sameMarks } from "./rich-text/marks.js";

export const TEXT_CRDT_STATE_VERSION = 1;
/** Fixed seed replica id for elements derived from a pre-CRDT `contentAst` (sorts before any UUID). */
export const SEED_REPLICA_ID = "00000000-0000-0000-0000-000000000000";
/**
 * Reserved Lamport base for structural `object.update` LWW splices
 * (`SPLICE_LAMPORT_BASE + hlc.physical * 1000 + hlc.logical`). Monotonic with
 * the row-LWW gate and arrival-order independent; merge Lamports stay <= 1e12.
 */
export const SPLICE_LAMPORT_BASE = 1_000_000_000_000_000;

export type MarkVersion = [number, number, string];

export interface MarkRegisterEntry {
  value: TextMark | boolean | null;
  version: MarkVersion;
}

export type MarkRegisterMap = Record<string, MarkRegisterEntry>;

export interface TextElement {
  id: TextElementId;
  origin: TextElementId | null;
  atom: TextAtom;
  deleted: boolean;
  /** Per-mark-family LWW registers layered over the atom's insert-time marks. */
  markRegs?: MarkRegisterMap;
}

export interface TextCrdtState {
  v: typeof TEXT_CRDT_STATE_VERSION;
  lamport: number;
  /** Last LWW-written full `contentAst` (the comparison space for structural `object.update` splices). */
  baseAst: ContentAst;
  /** One RGA anchor id per atom of `baseAst` — structural splices anchor here, never on concurrent inserts. */
  baseAnchors: TextElementId[];
  elements: TextElement[];
  /** Mark edits that arrived before their target atom's insert, keyed by elementKey. */
  pendingMarks?: Record<string, MarkRegisterMap>;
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

/** Identity comparison ignoring marks: same character or same atomic token. */
export function sameAtomContent(a: TextAtom, b: TextAtom): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "text" && b.kind === "text") return a.char === b.char;
  if (a.kind === "token" && b.kind === "token") return JSON.stringify(a.token) === JSON.stringify(b.token);
  return false;
}

export function compareMarkVersions(a: MarkVersion, b: MarkVersion | undefined): number {
  if (b === undefined) return 1;
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

/** Merge register entries per key, keeping the strictly newer `(hlc, replicaId)` version. */
export function mergeMarkRegisters(base: MarkRegisterMap | undefined, incoming: MarkRegisterMap | undefined): MarkRegisterMap | undefined {
  if (incoming === undefined) return base;
  const out: MarkRegisterMap = { ...(base ?? {}) };
  for (const [key, entry] of Object.entries(incoming)) {
    if (compareMarkVersions(entry.version, out[key]?.version) > 0) out[key] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Deterministic register serialization (sorted keys) so SQL dumps are byte-identical across delivery permutations. */
export function serializeMarkRegisters(regs: MarkRegisterMap): string {
  const sorted: MarkRegisterMap = {};
  for (const key of Object.keys(regs).sort()) sorted[key] = regs[key]!;
  return JSON.stringify(sorted);
}

/** Resolve an atom's effective marks by layering its LWW mark registers over its insert-time marks. */
export function effectiveTextMarks(baseMarks: readonly TextMark[] | undefined, regs: MarkRegisterMap | undefined): TextMark[] | undefined {
  if (regs === undefined) return normalizeTextMarks(baseMarks);
  let out: TextMark[] = [...(baseMarks ?? [])];
  for (const [key, entry] of Object.entries(regs)) {
    if (key === "link" || key === "verb") {
      out = entry.value === null
        ? removeTextMark(out, key)
        : upsertTextMark(out, { type: key, ...(entry.value as Record<string, unknown>) } as TextMark);
    } else {
      out = entry.value === false || entry.value === null ? removeTextMark(out, key as Mark) : upsertTextMark(out, key as Mark);
    }
  }
  return normalizeTextMarks(out);
}

/** Compute the per-key LWW register updates transforming `from` marks into `to` marks. */
export function diffMarkOps(from: readonly TextMark[] | undefined, to: readonly TextMark[] | undefined): MarkEditOp[] {
  const ops: MarkEditOp[] = [];
  for (const mark of MARKS) {
    const before = from?.includes(mark) ?? false;
    const after = to?.includes(mark) ?? false;
    if (before !== after) ops.push({ key: mark, value: after });
  }
  const fromLink = linkMarkOf(from);
  const toLink = linkMarkOf(to);
  if (fromLink?.href !== toLink?.href) {
    ops.push({ key: "link", value: toLink === undefined ? null : { href: toLink.href } });
  }
  const fromVerb = verbMarkOf(from);
  const toVerb = verbMarkOf(to);
  if (JSON.stringify(fromVerb ?? null) !== JSON.stringify(toVerb ?? null)) {
    ops.push({
      key: "verb",
      value: toVerb === undefined ? null : { verb: toVerb.verb, ...(toVerb.metadata !== undefined ? { metadata: toVerb.metadata } : {}) },
    });
  }
  return ops;
}

/** Atom with its current LWW mark registers resolved (what callers comparing live text must diff against). */
export function effectiveAtomOf(el: TextElement): TextAtom {
  if (el.atom.kind !== "text") return el.atom;
  const marks = effectiveTextMarks(el.atom.marks, el.markRegs);
  return { kind: "text", char: el.atom.char, ...(marks !== undefined ? { marks } : {}) };
}

/** Apply a `mark` edit's ops + any queued pending registers to one element under strict per-key LWW. */
export function applyMarkRegistersToElement(el: TextElement, ops: readonly MarkEditOp[], version: MarkVersion): void {
  if (el.atom.kind !== "text") return;
  const regs: MarkRegisterMap = { ...(el.markRegs ?? {}) };
  for (const op of ops) {
    if (compareMarkVersions(version, regs[op.key]?.version) > 0) {
      regs[op.key] = { value: op.value as TextMark | boolean | null, version };
    }
  }
  if (Object.keys(regs).length > 0) el.markRegs = regs;
  else delete el.markRegs;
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
    const marks = effectiveTextMarks(el.atom.marks, el.markRegs);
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
  hlc: { physical: number; logical: number } = { physical: 0, logical: 0 },
): TextCrdtState {
  const state = ensureState(existing, currentAst);
  const byId = buildIndex(state.elements);
  const pendingMarks: Record<string, MarkRegisterMap> = { ...(state.pendingMarks ?? {}) };
  const version: MarkVersion = [hlc.physical, hlc.logical, replicaId];
  let lamport = Math.max(state.lamport, payload.lamport);
  for (const edit of payload.edits) {
    if (edit.type === "delete") {
      for (const target of edit.targets) {
        const el = byId.get(elementKey(target));
        if (el !== undefined) el.deleted = true;
      }
      continue;
    }
    if (edit.type === "mark") {
      for (const target of edit.targets) {
        const key = elementKey(target);
        const el = byId.get(key);
        if (el !== undefined) {
          applyMarkRegistersToElement(el, edit.ops, version);
        } else {
          const regs: MarkRegisterMap = { ...(pendingMarks[key] ?? {}) };
          for (const op of edit.ops) {
            if (compareMarkVersions(version, regs[op.key]?.version) > 0) {
              regs[op.key] = { value: op.value as TextMark | boolean | null, version };
            }
          }
          pendingMarks[key] = regs;
        }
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
        const queued = pendingMarks[key];
        if (queued !== undefined) {
          const merged = mergeMarkRegisters(el.markRegs, queued);
          if (merged !== undefined) el.markRegs = merged;
          delete pendingMarks[key];
        }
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
    ...(Object.keys(pendingMarks).length > 0 ? { pendingMarks } : {}),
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
  while (prefix < live.length && prefix < nextAtoms.length && sameAtom(effectiveAtomOf(live[prefix]!), nextAtoms[prefix]!)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < live.length - prefix &&
    suffix < nextAtoms.length - prefix &&
    sameAtom(effectiveAtomOf(live[live.length - 1 - suffix]!), nextAtoms[nextAtoms.length - 1 - suffix]!)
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
  while (prefix < live.length && prefix < nextAtoms.length && sameAtom(effectiveAtomOf(live[prefix]!), nextAtoms[prefix]!)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < live.length - prefix &&
    suffix < nextAtoms.length - prefix &&
    sameAtom(effectiveAtomOf(live[live.length - 1 - suffix]!), nextAtoms[nextAtoms.length - 1 - suffix]!)
  ) {
    suffix += 1;
  }

  const edits: TextEdit[] = [];
  const removed = live.slice(prefix, live.length - suffix);
  const inserted = nextAtoms.slice(prefix, nextAtoms.length - suffix);
  let paired = 0;
  let lastAnchor: TextElementId | null = prefix > 0 ? live[prefix - 1]!.id : null;
  let pendingTargets: TextElementId[] = [];
  let pendingOps: MarkEditOp[] | null = null;
  const flushMarks = (): void => {
    if (pendingTargets.length > 0 && pendingOps !== null) edits.push({ type: "mark", targets: pendingTargets, ops: pendingOps });
    pendingTargets = [];
    pendingOps = null;
  };
  while (paired < removed.length && paired < inserted.length) {
    const fromAtom = effectiveAtomOf(removed[paired]!);
    const toAtom = inserted[paired]!;
    if (!sameAtomContent(fromAtom, toAtom) || fromAtom.kind !== "text" || toAtom.kind !== "text") {
      flushMarks();
      break;
    }
    const ops = diffMarkOps(fromAtom.marks, toAtom.marks);
    const signature = JSON.stringify(ops);
    if (ops.length > 0 && pendingOps !== null && JSON.stringify(pendingOps) === signature) {
      pendingTargets.push(removed[paired]!.id);
    } else {
      flushMarks();
      if (ops.length > 0) {
        pendingTargets = [removed[paired]!.id];
        pendingOps = ops;
      }
    }
    lastAnchor = removed[paired]!.id;
    paired += 1;
  }
  flushMarks();
  const deleteTargets = removed.slice(paired).map((el) => el.id);
  if (deleteTargets.length > 0) edits.push({ type: "delete", targets: deleteTargets });
  const insertAtoms = inserted.slice(paired);
  if (insertAtoms.length > 0) {
    edits.push({ type: "insert", after: lastAnchor, atoms: insertAtoms as Extract<TextEdit, { type: "insert" }>["atoms"] });
  }
  return { lamport: state.lamport + 1, edits };
}
