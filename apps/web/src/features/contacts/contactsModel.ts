/**
 * contactsModel — the contacts hub's pure read/write-derivation layer.
 *
 * Contacts are ordinary agent-family nodes (the `agent` base + its
 * `person`/`organization` extends-children — membership reads are
 * extends-aware, so one `getClassMembers(agent)` call lists every contact).
 * The channel roster is the seeded …0005- property block: multi text
 * `email`/`phone` (+ `address`, `website`) on the agent base; the hub
 * previews email/phone and edits them with their work/personal qualifiers.
 *
 * The qualifier contract (SCHEMA.md "The contacts family"): a channel
 * value's per-value `metadata` record may carry `kind` — a free-form
 * string; the documented vocabulary below covers the common vCard TYPEs
 * (the vCard import/export maps onto the same key), unknown/custom kinds
 * survive verbatim and render as their raw string.
 */

import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS, deriveDisplayName } from "@notees/domain";

import type { AnyClient } from "../collection/types.js";
import { titleOf } from "../../ui/dateDisplay.js";

/** The documented qualifier vocabulary for channel `metadata.kind`. */
export const CONTACT_KIND_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "work", label: "Work" },
  { value: "home", label: "Home" },
  { value: "mobile", label: "Mobile" },
  { value: "fax", label: "Fax" },
  { value: "pager", label: "Pager" },
];

/** The qualifier chip's label: the documented label, else the raw kind. */
export function contactKindLabel(kind: string): string {
  return CONTACT_KIND_OPTIONS.find((option) => option.value === kind)?.label ?? kind;
}

/** Read the qualifier off a value's metadata record (null = unqualified). */
export function channelKindOf(metadata: Record<string, unknown> | null): string | null {
  if (metadata === null) return null;
  const kind = metadata["kind"];
  return typeof kind === "string" && kind.trim() !== "" ? kind : null;
}

/** One channel value (an email or phone element) as the hub renders it. */
export interface ChannelValue {
  /** The PG5 element id (stable identity; React key). */
  elementId: string;
  /** The positional slot (the client's unset addresses it). */
  idx: number;
  /** The display text — a scalar string, or the carrier block's flattened
   *  content for the node-backed encoding (never a raw uuid). */
  text: string;
  /** The work/personal qualifier (metadata.kind), null = unqualified. */
  kind: string | null;
}

/**
 * The text of one property value: a scalar string rides verbatim; a
 * node-backed carrier ref ({nodeId}) resolves to the carrier block's
 * flattened content (the PB1 honest-read rule — a dead ref reads as "").
 */
function valueText(client: AnyClient, value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    const ref = (value as { nodeId?: unknown }).nodeId;
    if (typeof ref === "string") {
      const carrier = client.getNode(ref);
      if (carrier === undefined) return "";
      return deriveDisplayName(carrier);
    }
  }
  return "";
}

/**
 * A node's channel values for one schema (authored rows only — a bound-but-
 * empty virtual row or a schema default is not a channel), in visible order.
 */
export function channelValues(
  client: AnyClient,
  nodeId: string,
  propertySchemaId: string,
): ChannelValue[] {
  const values: ChannelValue[] = [];
  for (const row of client.getEffectiveProperties(nodeId)) {
    if (row.propertySchemaId !== propertySchemaId) continue;
    if (row.source !== "authored" || row.value === null) continue;
    const text = valueText(client, row.value);
    if (text.trim() === "") continue;
    values.push({
      elementId: row.elementId,
      idx: row.idx,
      text,
      kind: channelKindOf(row.metadata),
    });
  }
  values.sort((a, b) => a.idx - b.idx || a.elementId.localeCompare(b.elementId));
  return values;
}

/** The contact kind a row leads with (the icon + the quick-add vocabulary). */
export type ContactKind = "person" | "organization" | "agent";

export function contactKindOf(classIds: readonly string[]): ContactKind {
  if (classIds.includes(SYSTEM_CLASS_UUIDS.organization)) return "organization";
  if (classIds.includes(SYSTEM_CLASS_UUIDS.person)) return "person";
  return "agent";
}

/** One contacts-hub row: the agent node + its previewed channels. */
export interface ContactRow {
  id: string;
  title: string;
  kind: ContactKind;
  emails: ChannelValue[];
  phones: ChannelValue[];
}

/** Every agent-family member (extends-aware: persons + organizations + bare
 *  agents), titled and channel-previewed. Sorted by title. */
export function listContactRows(client: AnyClient): ContactRow[] {
  const rows = client.getClassMembers(SYSTEM_CLASS_UUIDS.agent).map((node) => ({
    id: node.id,
    title: titleOf(client, node.id, { read: "fallback", empty: "untitled" }) ?? "Untitled",
    kind: contactKindOf(node.classIds),
    emails: channelValues(client, node.id, SYSTEM_PROPERTY_UUIDS.email),
    phones: channelValues(client, node.id, SYSTEM_PROPERTY_UUIDS.phone),
  }));
  rows.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return rows;
}

/** The hub search: title + channel text, case-insensitive substring. */
export function filterContactRows(rows: readonly ContactRow[], query: string): ContactRow[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...rows];
  return rows.filter(
    (row) =>
      row.title.toLowerCase().includes(needle) ||
      row.emails.some((email) => email.text.toLowerCase().includes(needle)) ||
      row.phones.some((phone) => phone.text.toLowerCase().includes(needle)),
  );
}
