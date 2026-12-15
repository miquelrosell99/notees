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
  contentAstToAtoms,
  elementKey,
  materializeOrderedElements,
  orderTextElements,
  seedTextState,
  SPLICE_LAMPORT_BASE,
  type TextCrdtState,
  type TextElement,
} from "@notees/domain";
import type { ContentAst, OpPayload, TextAtom, TextEdit, TextElementId, TextSplice } from "@notees/protocol";

import type { StoreDatabase } from "./types.js";

interface HeaderRow {
  lamport: number;
  base_ast: string;
  base_anchors: string;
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
}

export function parseElementKey(key: string): TextElementId {
  const first = key.indexOf(":");
  const last = key.lastIndexOf(":");
  return [Number(key.slice(0, first)), key.slice(first + 1, last), Number(key.slice(last + 1))];
}

export function readTextCrdtHeader(db: StoreDatabase, nodeId: string): TextCrdtState | null {
  const row = db
    .prepare("SELECT lamport, base_ast, base_anchors FROM node_text_crdt_state WHERE node_id = ?")
    .get(nodeId) as HeaderRow | undefined;
  if (row === undefined) return null;
  return {
    v: 1,
    lamport: row.lamport,
    baseAst: JSON.parse(row.base_ast) as ContentAst,
    baseAnchors: JSON.parse(row.base_anchors) as TextElementId[],
    elements: [],
  };
}

function writeTextCrdtHeader(
  db: StoreDatabase,
  nodeId: string,
  lamport: number,
  baseAst: ContentAst,
  baseAnchors: readonly TextElementId[],
): void {
  db.prepare(
    `INSERT INTO node_text_crdt_state (node_id, lamport, base_ast, base_anchors) VALUES (?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET lamport = excluded.lamport, base_ast = excluded.base_ast, base_anchors = excluded.base_anchors`,
  ).run(nodeId, lamport, JSON.stringify(baseAst), JSON.stringify(baseAnchors));
}

function insertElementRow(
  db: StoreDatabase,
  nodeId: string,
  id: TextElementId,
  origin: TextElementId | null,
  atom: TextAtom,
  deleted: boolean,
): void {
  db.prepare(
    `INSERT INTO node_text_crdt (node_id, elem_key, lamport, replica, idx, origin_key, atom_json, deleted, origin_known)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT(node_id, elem_key) DO UPDATE SET
       origin_key = excluded.origin_key,
       origin_known = 1,
       deleted = CASE WHEN node_text_crdt.origin_known = 0 THEN node_text_crdt.deleted ELSE excluded.deleted END,
       atom_json = CASE WHEN node_text_crdt.origin_known = 0 THEN NULL ELSE excluded.atom_json END`,
  ).run(
    nodeId,
    elementKey(id),
    id[0],
    id[1],
    id[2],
    origin === null ? null : elementKey(origin),
    deleted ? null : JSON.stringify(atom),
    deleted ? 1 : 0,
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
    .prepare("UPDATE node_text_crdt SET deleted = 1, atom_json = NULL WHERE node_id = ? AND elem_key = ?")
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
    .prepare("SELECT elem_key, lamport, replica, idx, origin_key, atom_json FROM node_text_crdt WHERE node_id = ? AND deleted = 0")
    .all(nodeId) as ElementRow[];
  if (liveRows.length === 0) return [];

  const byKey = new Map<string, TextElement>();
  for (const row of liveRows) {
    byKey.set(row.elem_key, {
      id: [row.lamport, row.replica, row.idx],
      origin: row.origin_key === null ? null : parseElementKey(row.origin_key),
      atom: JSON.parse(row.atom_json!) as TextAtom,
      deleted: false,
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
): ContentAst {
  seedTextCrdtIfMissing(db, nodeId, currentAst);
  const header = readTextCrdtHeader(db, nodeId)!;
  for (const edit of payload.edits) {
    if (edit.type === "delete") {
      for (const target of edit.targets) tombstoneElement(db, nodeId, target);
      continue;
    }
    let origin = edit.after;
    for (const [index, atom] of edit.atoms.entries()) {
      const id: TextElementId = [payload.lamport, replicaId, index];
      insertElementRow(db, nodeId, id, origin, atom, false);
      origin = id;
    }
  }
  writeTextCrdtHeader(db, nodeId, Math.max(header.lamport, payload.lamport), header.baseAst, header.baseAnchors);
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
  if (removed.length > 0) edits.push({ type: "delete", targets: removed.map((el) => el.id) });
  const inserted = nextAtoms.slice(prefix, nextAtoms.length - suffix);
  if (inserted.length > 0) {
    edits.push({
      type: "insert",
      after: prefix > 0 ? live[prefix - 1]!.id : null,
      atoms: inserted as Extract<TextEdit, { type: "insert" }>["atoms"],
    });
  }
  return { lamport: (header?.lamport ?? 0) + 1, edits };
}

function sameMarks(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((m, i) => m === right[i]);
}

function sameAtom(a: TextAtom, b: TextAtom): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "text" && b.kind === "text") return a.char === b.char && sameMarks(a.marks, b.marks);
  if (a.kind === "token" && b.kind === "token") return JSON.stringify(a.token) === JSON.stringify(b.token);
  return false;
}
