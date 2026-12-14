/**
 * queue-detail — the per-op detail line for the sync details modal's Queue
 * tab. The queue row already names the node and the gesture family (the undo
 * journal's verb); what it cannot say without the payload is WHICH property,
 * WHICH class, WHAT value, or WHERE a node went. This module derives that
 * one-line detail from the envelope at read time (like the verb, never
 * stored), over the same UndoCaptureSource resolvers the undo journal uses
 * plus a node-title resolver for references. Display-only chrome: every
 * resolver miss degrades to null = the row renders exactly as before.
 */

import type { Envelope } from "@notees/protocol";

import type { UndoCaptureSource, UndoPropertyValueSnapshot } from "./undo-journal.js";

/** A single-slot property edit's before/after read for the sync queue row. */
export interface QueueValueChange {
  /** Property display name. */
  label: string;
  /** Flattened prior value (null = the slot was unset). */
  before: string | null;
  /** Flattened new value (null = cleared). */
  after: string | null;
  /** True when both flatten to the same text (a no-op rewrite). */
  unchanged: boolean;
}

/**
 * Derive the before/after change of a single-slot `property.set` /
 * `property.unset` from the pre-apply row snapshot, using the same value
 * flattening as the detail line. Null for multi-element edits and other ops.
 */
export function queuePropertyChangeFor(
  envelope: Envelope,
  priorRow: UndoPropertyValueSnapshot | null,
  capture: UndoCaptureSource,
  nodeTitle: (id: string) => string | null,
): QueueValueChange | null {
  if (envelope.opType !== "property.set" && envelope.opType !== "property.unset") return null;
  const p = envelope.payload as Record<string, unknown>;
  if (p.elementId !== undefined) return null;
  if (typeof p.propertySchemaId !== "string") return null;
  const snapshot = capture.schemaSnapshot(p.propertySchemaId);
  if (snapshot === null) return null;
  const schema = { type: snapshot.type, options: snapshot.options };
  const before =
    priorRow === null ? null : propertyValueText(priorRow.value, schema, nodeTitle);
  const after =
    envelope.opType === "property.set"
      ? propertyValueText(p.value, schema, nodeTitle)
      : null;
  return {
    label: snapshot.name,
    before,
    after,
    unchanged: before !== null && after !== null && before === after,
  };
}

const DETAIL_VALUE_MAX = 48;

const clip = (text: string): string =>
  text.length > DETAIL_VALUE_MAX ? `${text.slice(0, DETAIL_VALUE_MAX)}…` : text;

const asString = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** A `{ nodeId }` reference (property value / alias / cover shapes). */
const asNodeRef = (value: unknown): string | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return asString((value as Record<string, unknown>).nodeId);
};

/** The select option label for a stored option id (options ride the schema). */
function optionLabel(options: unknown, value: string): string | null {
  if (!Array.isArray(options)) return null;
  for (const entry of options) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record.id === value && typeof record.label === "string" && record.label !== "") {
      return record.label;
    }
  }
  return null;
}

/**
 * One property value flattened for the row, schema-shape aware (one-shape-
 * per-type, SCHEMA.md "Property values"): scalars quote-trimmed, node refs
 * resolve to their display title, datetime points carry their time, ranges
 * read "a – b" with open ends "from a" / "until b", select ids resolve to
 * option labels. Null = no honest flatten (the detail falls back to the
 * schema name alone, never raw JSON in chrome).
 */
function propertyValueText(
  value: unknown,
  schema: { type: string; options: unknown } | null,
  nodeTitle: (id: string) => string | null,
): string | null {
  if (typeof value === "string") {
    const label = schema !== null ? optionLabel(schema.options, value) : null;
    return clip(label ?? value);
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map((entry) => propertyValueText(entry, schema, nodeTitle));
    if (parts.some((part) => part === null)) return null;
    return parts.join(", ");
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const point = asNodeRef(record);
    if (point !== null) {
      const title = nodeTitle(point);
      if (title === null) return null;
      const time = asString(record.time);
      return time !== null ? `${title} ${time}` : title;
    }
    // Datetime range: `{ start?: slot|null, end?: slot|null }`.
    if ("start" in record || "end" in record) {
      const boundText = (slot: unknown): string | null => {
        if (slot === null || slot === undefined) return null;
        const ref = asNodeRef(slot);
        if (ref === null) return null;
        const title = nodeTitle(ref);
        if (title === null) return null;
        const time = asString((slot as Record<string, unknown>).time);
        return time !== null ? `${title} ${time}` : title;
      };
      const startText = boundText(record.start);
      const endText = boundText(record.end);
      if (startText !== null && endText !== null) return `${startText} – ${endText}`;
      if (startText !== null) return `from ${startText}`;
      if (endText !== null) return `until ${endText}`;
      return null;
    }
  }
  return null;
}

const titledList = (titles: string[]): string =>
  titles.map((title) => `«${clip(title)}»`).join(", ");

const CLASS_ACTION_LABELS: Record<string, (title: string) => string> = {
  "class.create": (title) => `Create class «${title}»`,
  "class.update": (title) => `Update «${title}» class`,
  "class.property.set": (title) => `Update «${title}» class properties`,
  "class.property.unset": (title) => `Update «${title}» class properties`,
  "class.setExtends": (title) => `Update «${title}» class hierarchy`,
};

/**
 * The queue row's bold headline. Class-schema ops (`class.property.set`,
 * `class.create`, …) carry the CLASS node itself as `affectedNodeIds[0]`, so
 * rendering the bare node title ("Task") reads like a task block rather than
 * a schema edit — headline the operation + class instead, and flag that the
 * action is already stated so the meta line doesn't repeat the verb. Other
 * ops on a class node still get the «Class …» marker; content nodes keep
 * their plain display title.
 */
export function queueRowTitleFor(
  item: { opType: string; nodeId: string | null },
  nodeTitle: (id: string) => string | null,
  isClassNode: (id: string) => boolean,
): { text: string | null; statesAction: boolean } {
  if (item.nodeId === null) return { text: null, statesAction: false };
  const raw = nodeTitle(item.nodeId);
  const title = clip(raw ?? "Untitled");
  const actionLabel = CLASS_ACTION_LABELS[item.opType];
  if (actionLabel !== undefined) return { text: actionLabel(title), statesAction: true };
  if (isClassNode(item.nodeId)) return { text: `Class «${title}»`, statesAction: false };
  return { text: raw ?? "Untitled", statesAction: false };
}

/**
 * The detail line for one envelope ("Status → "Done"", `pinned "Location" on
 * «Meeting»`, `to «Inbox»`), or null when the op names nothing extra or a
 * resolver misses. Pure read — safe at enqueue, record, and list time.
 */
export function queueDetailFor(
  envelope: Envelope,
  capture: UndoCaptureSource,
  nodeTitle: (id: string) => string | null,
): string | null {
  const p = envelope.payload as Record<string, unknown>;
  const schemaAt = (id: unknown): { name: string; type: string; options: unknown } | null => {
    const schemaId = asString(id);
    if (schemaId === null) return null;
    const snapshot = capture.schemaSnapshot(schemaId);
    return snapshot === null ? null : { name: snapshot.name, type: snapshot.type, options: snapshot.options };
  };
  const schemaName = (id: unknown): string | null => schemaAt(id)?.name ?? null;
  const className = (id: unknown): string | null => {
    const classId = asString(id);
    return classId === null ? null : capture.classDescription(classId);
  };
  const titleOfRef = (id: unknown): string | null => {
    const ref = asString(id);
    return ref === null ? null : nodeTitle(ref);
  };

  switch (envelope.opType) {
    case "property.set": {
      const name = schemaName(p.propertySchemaId);
      if (name === null) return null;
      const valueText = propertyValueText(p.value, schemaAt(p.propertySchemaId), nodeTitle);
      return valueText === null ? name : `${name} → “${valueText}”`;
    }
    case "property.unset": {
      const name = schemaName(p.propertySchemaId);
      if (name === null) return null;
      return p.elementId !== undefined ? `removed from ${name}` : `cleared ${name}`;
    }
    case "property.empty": {
      const name = schemaName(p.propertySchemaId);
      return name === null ? null : `emptied ${name}`;
    }
    case "property.assign": {
      const name = schemaName(p.propertySchemaId);
      return name === null ? null : `assigned ${name}`;
    }
    case "property.unassign": {
      const name = schemaName(p.propertySchemaId);
      return name === null ? null : `unassigned ${name}`;
    }
    case "class.unassign": {
      const name = className(p.classId);
      return name === null ? null : `removed class ${name}`;
    }
    case "class.property.set":
    case "class.property.unset": {
      const name = schemaName(p.propertySchemaId);
      const owner = className(p.classId);
      if (name === null || owner === null) return null;
      const quoted = `“${clip(name)}”`;
      const onOwner = ` on «${clip(owner)}»`;
      if (envelope.opType === "class.property.unset") return `unbound ${quoted} from «${clip(owner)}»`;
      if (p.pinned === true) return `pinned ${quoted}${onOwner}`;
      if (p.pinned === false) return `unpinned ${quoted}${onOwner}`;
      if (p.active === false) return `unbound ${quoted} from «${clip(owner)}»`;
      if (p.showInNodeRows === true) return `preview in rows ${quoted}${onOwner}`;
      if (p.showInNodeRows === false) return `hide from rows ${quoted}${onOwner}`;
      return `bound ${quoted}${onOwner}`;
    }
    case "object.move": {
      if (p.parentId === null || p.parentId === undefined) return "to the workspace root";
      const title = titleOfRef(p.parentId);
      return title === null ? null : `to «${clip(title)}»`;
    }
    case "object.create": {
      const parts: string[] = [];
      const parent = p.parentId;
      if (typeof parent === "string") {
        const title = titleOfRef(parent);
        if (title !== null) parts.push(`under «${clip(title)}»`);
      } else if (parent === null) {
        parts.push("at the workspace root");
      }
      if (Array.isArray(p.classIds)) {
        const names = p.classIds
          .map((id) => className(id))
          .filter((name): name is string => name !== null);
        if (names.length > 0) parts.push(`as ${titledList(names)}`);
      }
      return parts.length === 0 ? null : parts.join(" ");
    }
    case "object.delete":
      return p.permanent === true ? "permanently" : null;
    case "object.restore":
      return "from trash";
    case "collection.member.add":
    case "collection.member.remove": {
      const title = titleOfRef(p.collectionId);
      if (title === null) return null;
      return envelope.opType === "collection.member.add"
        ? `added to «${clip(title)}»`
        : `removed from «${clip(title)}»`;
    }
    case "asset.attach":
    case "asset.detach": {
      const assetId = asNodeRef(p.assetId) ?? asString(p.assetId);
      if (assetId === null) return null;
      const snapshot = capture.assetSnapshot(asString(p.objectId) ?? "", assetId);
      const file = snapshot?.originalName ?? null;
      if (file === null) return null;
      return envelope.opType === "asset.attach" ? `attached “${clip(file)}”` : `detached “${clip(file)}”`;
    }
    case "class.setExtends": {
      if (!Array.isArray(p.parentClassIds)) return null;
      const titles = p.parentClassIds
        .map((id) => className(id))
        .filter((name): name is string => name !== null);
      if (titles.length === 0) return null;
      return `extends ${titledList(titles)}`;
    }
    default:
      return null;
  }
}
