/**
 * Incremental SQLite projection of the per-node RGA sequence CRDT
 * (`SCHEMA.md` "Concurrent text editing").
 *
 * Elements live one row per `(node_id, elem_key)` in `node_text_crdt` and the
 * Lamport clock + last LWW `baseAst`/`baseAnchors` live in
 * `node_text_crdt_state`. Writes touch only changed rows, tombstones drop
 * their `atom_json`, and materialization reads live rows plus only the
 * ancestor rows their origin chains reference — so a 10k-op LWW replay never
 * re-serializes or re-sorts the full tombstone history per operation.
 */

import {
  applyMarkRegistersToElement,
  compareMarkVersions,
  effectiveAtomOf,
  contentAstToAtoms,
  diffMarkOps,
  elementKey,
  materializeOrderedElements,
  mergeMarkRegisters,
  orderTextElements,
  sameAtomContent,
  sameMarks,
  seedTextState,
  serializeMarkRegisters,
  SPLICE_LAMPORT_BASE,
  type MarkRegisterMap,
  type MarkVersion,
  type TextCrdtState,
  type TextElement,
} from "@notees/domain";
import type { ContentAst, MarkEditOp, OpPayload, TextAtom, TextEdit, TextElementId, TextSplice } from "@notees/protocol";

import type { StoreDatabase } from "./types.js";

interface HeaderRow {
  lamport: number;
  base_ast: string;
  base_anchors: string;
  pending_marks: string | null;
}

interface ElementRow {
  elem_key: string;
  lamport: number;
  replica: string;
  idx: number;
  origin_key: string | null;
  atom_json: string | null;
  deleted: number;
  origin_known: number;
  mark_regs: string | null;
}

export function parseElementKey(key: string): TextElementId {
  const first = key.indexOf(":");
  const last = key.lastIndexOf(":");
  return [Number(key.slice(0, first)), key.slice(first + 1, last), Number(key.slice(last + 1))];
}

export function readTextCrdtHeader(db: StoreDatabase, nodeId: string): TextCrdtState | null {
  const row = db
    .prepare("SELECT lamport, base_ast, base_anchors, pending_marks FROM node_text_crdt_state WHERE node_id = ?")
    .get(nodeId) as HeaderRow | undefined;
  if (row === undefined) return null;
  return {
    v: 1,
    lamport: row.lamport,
    baseAst: JSON.parse(row.base_ast) as ContentAst,
    baseAnchors: JSON.parse(row.base_anchors) as TextElementId[],
    elements: [],
    ...(row.pending_marks !== null ? { pendingMarks: JSON.parse(row.pending_marks) as Record<string, MarkRegisterMap> } : {}),
  };
}

function writeTextCrdtHeader(
  db: StoreDatabase,
  nodeId: string,
  lamport: number,
  baseAst: ContentAst,
  baseAnchors: readonly TextElementId[],
  pendingMarks?: Record<string, MarkRegisterMap>,
): void {
  const serialized = pendingMarks !== undefined && Object.keys(pendingMarks).length > 0
    ? JSON.stringify(Object.fromEntries(Object.keys(pendingMarks).sort().map((k) => [k, JSON.parse(serializeMarkRegisters(pendingMarks[k]!)) as MarkRegisterMap])))
    : null;
  db.prepare(
    `INSERT INTO node_text_crdt_state (node_id, lamport, base_ast, base_anchors, pending_marks) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET lamport = excluded.lamport, base_ast = excluded.base_ast, base_anchors = excluded.base_anchors, pending_marks = excluded.pending_marks`,
  ).run(nodeId, lamport, JSON.stringify(baseAst), JSON.stringify(baseAnchors), serialized);
}

function insertElementRow(
  db: StoreDatabase,
  nodeId: string,
  id: TextElementId,
  origin: TextElementId | null,
  atom: TextAtom,
  deleted: boolean,
  markRegs?: MarkRegisterMap,
): void {
  db.prepare(
    `INSERT INTO node_text_crdt (node_id, elem_key, lamport, replica, idx, origin_key, atom_json, deleted, origin_known, mark_regs)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(node_id, elem_key) DO UPDATE SET
       origin_key = excluded.origin_key,
       origin_known = 1,
       deleted = CASE WHEN node_text_crdt.origin_known = 0 THEN node_text_crdt.deleted ELSE excluded.deleted END,
       atom_json = CASE WHEN node_text_crdt.origin_known = 0 THEN NULL ELSE excluded.atom_json END,
       mark_regs = CASE WHEN node_text_crdt.origin_known = 0 THEN NULL ELSE excluded.mark_regs END`,
  ).run(
    nodeId,
    elementKey(id),
    id[0],
    id[1],
    id[2],
    origin === null ? null : elementKey(origin),
    deleted ? null : JSON.stringify(atom),
    deleted ? 1 : 0,
    !deleted && markRegs !== undefined ? serializeMarkRegisters(markRegs) : null,
  );
}

export function seedTextCrdtIfMissing(db: StoreDatabase, nodeId: string, currentAst: ContentAst): void {
  if (readTextCrdtHeader(db, nodeId) !== null) return;
  const seeded = seedTextState(currentAst);
  writeTextCrdtHeader(db, nodeId, seeded.lamport, seeded.baseAst, seeded.baseAnchors);
  for (const el of seeded.elements) insertElementRow(db, nodeId, el.id, el.origin, el.atom, false);
}

function tombstoneElement(db: StoreDatabase, nodeId: string, target: TextElementId): void {
  const key = elementKey(target);
  const updated = db
    .prepare("UPDATE node_text_crdt SET deleted = 1, atom_json = NULL, mark_regs = NULL WHERE node_id = ? AND elem_key = ?")
    .run(nodeId, key);
  if (updated.changes === 0) {
    db.prepare(
      `INSERT OR IGNORE INTO node_text_crdt (node_id, elem_key, lamport, replica, idx, origin_key, atom_json, deleted, origin_known)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, 0)`,
    ).run(nodeId, key, target[0], target[1], target[2]);
  }
}

/** Live elements in RGA order, resolving only the ancestor rows their origin chains touch. */
export function readLiveOrderedElements(db: StoreDatabase, nodeId: string): TextElement[] {
  const liveRows = db
    .prepare("SELECT elem_key, lamport, replica, idx, origin_key, atom_json, mark_regs FROM node_text_crdt WHERE node_id = ? AND deleted = 0")
    .all(nodeId) as ElementRow[];
  if (liveRows.length === 0) return [];

  const byKey = new Map<string, TextElement>();
  for (const row of liveRows) {
    byKey.set(row.elem_key, {
      id: [row.lamport, row.replica, row.idx],
      origin: row.origin_key === null ? null : parseElementKey(row.origin_key),
      atom: JSON.parse(row.atom_json!) as TextAtom,
      deleted: false,
      ...(row.mark_regs !== null ? { markRegs: JSON.parse(row.mark_regs) as MarkRegisterMap } : {}),
    });
  }

  const ancestorStmt = db.prepare(
    "SELECT lamport, replica, idx, origin_key FROM node_text_crdt WHERE node_id = ? AND elem_key = ?",
  );
  for (const row of liveRows) {
    let originKey = row.origin_key;
    const seen = new Set<string>();
    while (originKey !== null && !byKey.has(originKey) && !seen.has(originKey)) {
      seen.add(originKey);
      const ancestor = ancestorStmt.get(nodeId, originKey) as
        | Pick<ElementRow, "lamport" | "replica" | "idx" | "origin_key">
        | undefined;
      if (ancestor === undefined) break;
      byKey.set(originKey, {
        id: [ancestor.lamport, ancestor.replica, ancestor.idx],
        origin: ancestor.origin_key === null ? null : parseElementKey(ancestor.origin_key),
        atom: { kind: "text", char: "" },
        deleted: true,
      });
      originKey = ancestor.origin_key;
    }
  }

  return orderTextElements([...byKey.values()]).filter((el) => !el.deleted);
}

export function materializeNodeText(db: StoreDatabase, nodeId: string): ContentAst {
  return materializeOrderedElements(readLiveOrderedElements(db, nodeId));
}

export function applyTextMergeToStore(
  db: StoreDatabase,
  nodeId: string,
  currentAst: ContentAst,
  payload: OpPayload<"object.text.merge">,
  replicaId: string,
  hlc: { physical: number; logical: number } = { physical: 0, logical: 0 },
): ContentAst {
  seedTextCrdtIfMissing(db, nodeId, currentAst);
  const header = readTextCrdtHeader(db, nodeId)!;
  const pendingMarks: Record<string, MarkRegisterMap> = { ...(header.pendingMarks ?? {}) };
  const version: MarkVersion = [hlc.physical, hlc.logical, replicaId];
  const regStmt = db.prepare("SELECT mark_regs, deleted FROM node_text_crdt WHERE node_id = ? AND elem_key = ?");
  const writeRegStmt = db.prepare("UPDATE node_text_crdt SET mark_regs = ? WHERE node_id = ? AND elem_key = ?");
  for (const edit of payload.edits) {
    if (edit.type === "delete") {
      for (const target of edit.targets) tombstoneElement(db, nodeId, target);
      continue;
    }
    if (edit.type === "mark") {
      for (const target of edit.targets) {
        const key = elementKey(target);
        const row = regStmt.get(nodeId, key) as { mark_regs: string | null; deleted: number } | undefined;
        if (row === undefined) {
          const regs: MarkRegisterMap = { ...(pendingMarks[key] ?? {}) };
          for (const op of edit.ops) {
            if (compareMarkVersions(version, regs[op.key]?.version) > 0) {
              regs[op.key] = { value: op.value as never, version };
            }
          }
          pendingMarks[key] = regs;
        } else if (row.deleted === 0) {
          const el: TextElement = {
            id: target,
            origin: null,
            atom: { kind: "text", char: "" },
            deleted: false,
            ...(row.mark_regs !== null ? { markRegs: JSON.parse(row.mark_regs) as MarkRegisterMap } : {}),
          };
          applyMarkRegistersToElement(el, edit.ops, version);
          writeRegStmt.run(el.markRegs !== undefined ? serializeMarkRegisters(el.markRegs) : null, nodeId, key);
        }
      }
      continue;
    }
    let origin = edit.after;
    for (const [index, atom] of edit.atoms.entries()) {
      const id: TextElementId = [payload.lamport, replicaId, index];
      const key = elementKey(id);
      const queued = pendingMarks[key];
      if (queued !== undefined) delete pendingMarks[key];
      insertElementRow(db, nodeId, id, origin, atom, false, queued);
      origin = id;
    }
  }
  writeTextCrdtHeader(db, nodeId, Math.max(header.lamport, payload.lamport), header.baseAst, header.baseAnchors, pendingMarks);
  return materializeNodeText(db, nodeId);
}

export function spliceTextUpdateToStore(
  db: StoreDatabase,
  nodeId: string,
  currentAst: ContentAst,
  nextAst: ContentAst,
  replicaId: string,
  hlc: { physical: number; logical: number },
  textSplice?: TextSplice,
): ContentAst {
  seedTextCrdtIfMissing(db, nodeId, currentAst);
  const header = readTextCrdtHeader(db, nodeId)!;
  const lamport = SPLICE_LAMPORT_BASE + hlc.physical * 1000 + hlc.logical;
  let nextAnchors: TextElementId[];

  if (textSplice !== undefined) {
    for (const target of textSplice.delete) tombstoneElement(db, nodeId, target);
    const insertedIds: TextElementId[] = [];
    let origin: TextElementId | null = textSplice.after;
    for (const [offset, atom] of textSplice.atoms.entries()) {
      const id: TextElementId = [lamport, replicaId, offset];
      insertElementRow(db, nodeId, id, origin, atom, false);
      insertedIds.push(id);
      origin = id;
    }
    nextAnchors = [...textSplice.prefixAnchors, ...insertedIds, ...textSplice.suffixAnchors];
  } else {
    const baseAtoms = contentAstToAtoms(header.baseAst);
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
      tombstoneElement(db, nodeId, header.baseAnchors[i]!);
    }

    const insertedIds: TextElementId[] = [];
    let origin: TextElementId | null = prefix > 0 ? header.baseAnchors[prefix - 1]! : null;
    for (const [offset, atom] of nextAtoms.slice(prefix, nextAtoms.length - suffix).entries()) {
      const id: TextElementId = [lamport, replicaId, offset];
      insertElementRow(db, nodeId, id, origin, atom, false);
      insertedIds.push(id);
      origin = id;
    }

    nextAnchors = [
      ...header.baseAnchors.slice(0, prefix),
      ...insertedIds,
      ...header.baseAnchors.slice(baseAtoms.length - suffix),
    ];
  }

  writeTextCrdtHeader(db, nodeId, header.lamport, nextAst, nextAnchors);
  return materializeNodeText(db, nodeId);
}

function liveElementsOrSeed(db: StoreDatabase, nodeId: string, currentAst: ContentAst): TextElement[] {
  if (readTextCrdtHeader(db, nodeId) === null) {
    return seedTextState(currentAst).elements.map((el) => ({ id: el.id, origin: el.origin, atom: el.atom, deleted: false }));
  }
  return readLiveOrderedElements(db, nodeId);
}

/** Build the author-observed RGA splice from live text to `nextAst` for `object.update` (pure read). */
export function buildStoredTextSplice(
  db: StoreDatabase,
  nodeId: string,
  currentAst: ContentAst,
  nextAst: ContentAst,
): TextSplice {
  const live = liveElementsOrSeed(db, nodeId, currentAst);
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

/** Author minimal `object.text.merge` edits against the live SQL projection (pure read). */
export function buildStoredTextMergeEdits(
  db: StoreDatabase,
  nodeId: string,
  currentAst: ContentAst,
  nextAst: ContentAst,
): { lamport: number; edits: TextEdit[] } {
  const header = readTextCrdtHeader(db, nodeId);
  const live = liveElementsOrSeed(db, nodeId, currentAst);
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
    edits.push({
      type: "insert",
      after: lastAnchor,
      atoms: insertAtoms as Extract<TextEdit, { type: "insert" }>["atoms"],
    });
  }
  return { lamport: (header?.lamport ?? 0) + 1, edits };
}

function sameAtom(a: TextAtom, b: TextAtom): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "text" && b.kind === "text") return a.char === b.char && sameMarks(a.marks, b.marks);
  if (a.kind === "token" && b.kind === "token") return JSON.stringify(a.token) === JSON.stringify(b.token);
  return false;
}
