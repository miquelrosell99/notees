/**
 * The vCard import planner (contacts-management slice 3) — the dry-run
 * preview AND the executable batch, from one pure function. Given the
 * parsed cards and a read context over the workspace, the plan lists
 * creates / fills / conflicts / duplicates / losses / vanished entries
 * BEFORE any op is written; `ops` is the batch the apply step executes
 * verbatim (the preview and the writes can never disagree).
 *
 * The identity and conflict contract (the proposal's, normative here):
 *
 *  - Node identity stays UUIDv7 (minted through the injected `mintId`);
 *    `external_ref` maps `(workspace, "vcard:contact:<externalKey>", node)`
 *    where externalKey is the card's UID, else the documented fingerprint
 *    (fingerprint.ts).
 *  - Re-import is idempotent by external_ref: a mapped card reconciles
 *    against its node; an identical file plans ZERO ops on the second run.
 *  - Default reconciliation is Notees-wins / fills-empty: only EMPTY fields
 *    take the source value; a differing populated field is a reported
 *    conflict that keeps the Notees value. `onConflict: "source"` is the
 *    explicit per-import override — the preview shows the replacement
 *    before it is applied. A card's REV is report context only and NEVER
 *    authorizes a silent overwrite (it is never stored).
 *  - A changed fingerprint (a UID-less card whose identity fields moved)
 *    is a NEW externalKey: the import creates a new candidate and reports
 *    a possible duplicate — never a silent merge.
 *  - Vanished cards (previously imported refs absent from this file)
 *    NEVER delete nodes; they are reported.
 */

import { SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import type { VCardChannel, VCardContact } from "./contact.js";
import { cardToContact } from "./contact.js";
import { normalizeFingerprintField, vcardRefFor, VCARD_REF_PREFIX } from "./fingerprint.js";
import type { CardParseError, ParsedCard } from "./parse.js";

// --- the read context (the web adapter implements it over the client) ---------

/** An existing channel value with its positional slot (the source-wins
 *  replace addresses removes by idx). */
export type VCardExistingChannel = VCardChannel & { idx: number };

/** The workspace-side contact the reconciliation compares against. */
export interface VCardExistingContact {
  nodeId: string;
  title: string;
  kind: "person" | "organization" | "agent";
  givenName: string | null;
  familyName: string | null;
  jobTitle: string | null;
  website: string | null;
  emails: VCardExistingChannel[];
  phones: VCardExistingChannel[];
  addresses: VCardExistingChannel[];
  /** worksAt targets with their titles (org-name comparison). */
  worksAt: Array<{ id: string; title: string }>;
}

export interface VCardImportContext {
  /** external_ref resolution (null = unmapped/tombstoned). */
  resolveRef(ref: string): string | null;
  /** The mapped node's current contact state (null = hard-deleted). */
  getContact(nodeId: string): VCardExistingContact | null;
  /** Every live `vcard:contact:` ref (the importer's ledger — vanished
   *  detection + the possible-duplicate scan). */
  listImportedRefs(): Array<{ ref: string; nodeId: string }>;
  /** An organization node id by exact case-insensitive title, else null. */
  findOrganizationByName(name: string): string | null;
}

export interface VCardImportOptions {
  /** Notees-wins/fills-empty (default) or the explicit source-wins. */
  onConflict?: "notees" | "source";
  /** UUIDv7 mint for new node ids and PG5 element ids. */
  mintId: () => string;
}

// --- the plan shape -------------------------------------------------------------

/** One executable write (the web adapter translates 1:1 to client ops). */
export type VCardPlanOp =
  | { kind: "create"; id: string; classKind: "person" | "organization" | "agent"; title: string }
  | { kind: "updateTitle"; nodeId: string; title: string }
  | {
      kind: "setProperty";
      nodeId: string;
      propertySchemaId: string;
      value: unknown;
      idx: number;
      metadata?: Record<string, unknown>;
      elementId?: string;
    }
  | { kind: "unsetProperty"; nodeId: string; propertySchemaId: string; idx: number }
  | { kind: "setExternalRef"; ref: string; nodeId: string };

export interface PlannedCreate {
  nodeId: string;
  title: string;
  kind: VCardContact["kind"];
  ref: string;
  rev: string | null;
}

export interface PlannedFill {
  nodeId: string;
  title: string;
  /** The filled field labels (the preview's summary line). */
  fields: string[];
  rev: string | null;
}

export interface PlannedConflict {
  nodeId: string;
  title: string;
  field: string;
  current: string;
  incoming: string;
  /** "kept" (Notees wins — the default) or "replaced" (source wins). */
  resolution: "kept" | "replaced";
  rev: string | null;
}

export interface PossibleDuplicate {
  incomingTitle: string;
  existingNodeId: string;
  existingTitle: string;
  reason: string;
}

export interface VanishedEntry {
  ref: string;
  nodeId: string;
  title: string;
}

export interface VCardImportPlan {
  creates: PlannedCreate[];
  fills: PlannedFill[];
  conflicts: PlannedConflict[];
  duplicates: PossibleDuplicate[];
  /** Per-card loss lists (unsupported properties, dropped components). */
  losses: Array<{ title: string; entries: string[] }>;
  vanished: VanishedEntry[];
  malformed: CardParseError[];
  ops: VCardPlanOp[];
}

// --- comparisons ------------------------------------------------------------------

function channelKey(channel: VCardChannel, digitsOnly: boolean): string {
  const text = digitsOnly
    ? channel.value.replace(/\D/g, "")
    : normalizeFingerprintField(channel.value);
  return `${text}${channel.kind ?? ""}`;
}

function channelSetsEqual(a: VCardChannel[], b: VCardChannel[], digitsOnly: boolean): boolean {
  if (a.length !== b.length) return false;
  const keysA = a.map((channel) => channelKey(channel, digitsOnly)).sort();
  const keysB = b.map((channel) => channelKey(channel, digitsOnly)).sort();
  return keysA.every((key, index) => key === keysB[index]);
}

function summarizeChannels(channels: VCardChannel[]): string {
  return channels
    .map((channel) => (channel.kind !== null ? `${channel.value} (${channel.kind})` : channel.value))
    .join(", ");
}

// --- the planner ------------------------------------------------------------------

const FIELD_SCHEMA: Record<string, string> = {
  givenName: SYSTEM_PROPERTY_UUIDS.givenName,
  familyName: SYSTEM_PROPERTY_UUIDS.familyName,
  jobTitle: SYSTEM_PROPERTY_UUIDS.jobTitle,
  website: SYSTEM_PROPERTY_UUIDS.website,
  email: SYSTEM_PROPERTY_UUIDS.email,
  phone: SYSTEM_PROPERTY_UUIDS.phone,
  address: SYSTEM_PROPERTY_UUIDS.address,
  worksAt: SYSTEM_PROPERTY_UUIDS.worksAt,
};

export function planVCardImport(
  cards: ParsedCard[],
  parseErrors: CardParseError[],
  ctx: VCardImportContext,
  options: VCardImportOptions,
): VCardImportPlan {
  const onConflict = options.onConflict ?? "notees";
  const plan: VCardImportPlan = {
    creates: [],
    fills: [],
    conflicts: [],
    duplicates: [],
    losses: [],
    vanished: [],
    malformed: [...parseErrors],
    ops: [],
  };

  /** The externalKey → nodeId map this import resolves/creates (in-file
   *  duplicate UIDs reconcile against the first occurrence). */
  const resolved = new Map<string, string>();
  /** Organizations created for ORG names during this import (shared). */
  const orgByName = new Map<string, string>();
  /** Title material for the possible-duplicate scan: every imported node's
   *  normalized title + emails, existing and created. */
  const duplicateIndex: Array<{ nodeId: string; title: string; normTitle: string; emails: Set<string> }> = [];
  for (const entry of ctx.listImportedRefs()) {
    const contact = ctx.getContact(entry.nodeId);
    if (contact === null) continue;
    duplicateIndex.push({
      nodeId: entry.nodeId,
      title: contact.title,
      normTitle: normalizeFingerprintField(contact.title),
      emails: new Set(contact.emails.map((channel) => normalizeFingerprintField(channel.value))),
    });
  }

  const seenRefs = new Set<string>();

  const reportDuplicates = (contact: VCardContact, selfId: string): void => {
    const normTitle = normalizeFingerprintField(contact.title);
    const emailSet = new Set(contact.emails.map((channel) => normalizeFingerprintField(channel.value)));
    for (const candidate of duplicateIndex) {
      if (candidate.nodeId === selfId) continue;
      if (normTitle !== "" && candidate.normTitle === normTitle) {
        plan.duplicates.push({
          incomingTitle: contact.title,
          existingNodeId: candidate.nodeId,
          existingTitle: candidate.title,
          reason: "same display name",
        });
        return;
      }
      const shared = [...emailSet].find((email) => candidate.emails.has(email));
      if (shared !== undefined) {
        plan.duplicates.push({
          incomingTitle: contact.title,
          existingNodeId: candidate.nodeId,
          existingTitle: candidate.title,
          reason: `shared email ${shared}`,
        });
        return;
      }
    }
  };

  const resolveOrg = (name: string): { id: string; created: boolean } => {
    const norm = normalizeFingerprintField(name);
    const pending = orgByName.get(norm);
    if (pending !== undefined) return { id: pending, created: false };
    const existing = ctx.findOrganizationByName(name);
    if (existing !== null) {
      orgByName.set(norm, existing);
      return { id: existing, created: false };
    }
    const id = options.mintId();
    orgByName.set(norm, id);
    plan.creates.push({ nodeId: id, title: name, kind: "organization", ref: "", rev: null });
    plan.ops.push({ kind: "create", id, classKind: "organization", title: name });
    duplicateIndex.push({ nodeId: id, title: name, normTitle: norm, emails: new Set() });
    return { id, created: true };
  };

  /** Write a channel list onto a node (fresh elements from idx 0). */
  const writeChannels = (
    nodeId: string,
    schemaId: string,
    channels: VCardChannel[],
    startIdx: number,
  ): void => {
    channels.forEach((channel, offset) => {
      plan.ops.push({
        kind: "setProperty",
        nodeId,
        propertySchemaId: schemaId,
        value: channel.value,
        idx: startIdx + offset,
        ...(channel.kind !== null ? { metadata: { kind: channel.kind } } : {}),
        elementId: options.mintId(),
      });
    });
  };

  const fillFields = (
    nodeId: string,
    contact: VCardContact,
    target: { fields: string[] },
    fill: {
      scalar: (field: "givenName" | "familyName" | "jobTitle" | "website", value: string) => void;
    },
  ): void => {
    for (const field of ["givenName", "familyName", "jobTitle", "website"] as const) {
      const value = contact[field];
      if (value === null) continue;
      fill.scalar(field, value);
      target.fields.push(field);
    }
    if (contact.emails.length > 0) {
      writeChannels(nodeId, FIELD_SCHEMA["email"]!, contact.emails, 0);
      target.fields.push(`email ×${contact.emails.length}`);
    }
    if (contact.phones.length > 0) {
      writeChannels(nodeId, FIELD_SCHEMA["phone"]!, contact.phones, 0);
      target.fields.push(`phone ×${contact.phones.length}`);
    }
    if (contact.addresses.length > 0) {
      writeChannels(nodeId, FIELD_SCHEMA["address"]!, contact.addresses, 0);
      target.fields.push(`address ×${contact.addresses.length}`);
    }
    if (contact.org !== null) {
      const org = resolveOrg(contact.org);
      plan.ops.push({
        kind: "setProperty",
        nodeId,
        propertySchemaId: FIELD_SCHEMA["worksAt"]!,
        value: { nodeId: org.id },
        idx: 0,
        elementId: options.mintId(),
      });
      target.fields.push(`worksAt ${contact.org}`);
    }
  };

  for (const card of cards) {
    const contact = cardToContact(card);
    const ref = vcardRefFor(contact);
    seenRefs.add(ref);
    if (contact.losses.length > 0) {
      plan.losses.push({ title: contact.title || `card ${card.index}`, entries: contact.losses });
    }

    // In-file duplicate externalKey: reconcile against the first occurrence.
    const priorInFile = resolved.get(ref);
    const mappedNodeId = priorInFile ?? ctx.resolveRef(ref);
    const existing = mappedNodeId !== null ? ctx.getContact(mappedNodeId) : null;

    if (mappedNodeId !== null && existing !== null) {
      resolved.set(ref, mappedNodeId);
      if (priorInFile !== undefined) {
        plan.duplicates.push({
          incomingTitle: contact.title,
          existingNodeId: mappedNodeId,
          existingTitle: existing.title,
          reason: "duplicate card in the same file",
        });
      }
      reconcile(card, contact, existing, ref, plan, onConflict, options, resolveOrg, fillFields);
      continue;
    }

    // A urn:uuid UID naming an EXISTING node (the exporter's native-contact
    // shape): reconcile onto that node and map the ref — an export→import
    // round-trip updates instead of duplicating.
    if (mappedNodeId === null && contact.uid !== null) {
      const selfMatch = /^urn:uuid:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
        contact.uid,
      );
      if (selfMatch !== null) {
        const selfContact = ctx.getContact(selfMatch[1]!);
        if (selfContact !== null) {
          resolved.set(ref, selfContact.nodeId);
          plan.ops.push({ kind: "setExternalRef", ref, nodeId: selfContact.nodeId });
          reconcile(card, contact, selfContact, ref, plan, onConflict, options, resolveOrg, fillFields);
          continue;
        }
      }
    }

    // Unmapped (or the mapping names a hard-deleted node): CREATE —
    // except an ORGANIZATION card, which first resolves by name (the
    // documented ORG semantics: organizations are found-or-created by
    // title, so the org's own card reconciles onto the node an earlier
    // card's ORG reference created, and onto a pre-existing workspace
    // organization — the ref maps, the card's fields fill).
    if (contact.kind === "organization" && contact.title !== "") {
      const norm = normalizeFingerprintField(contact.title);
      const byName = orgByName.get(norm) ?? ctx.findOrganizationByName(contact.title);
      if (byName !== null && byName !== undefined) {
        resolved.set(ref, byName);
        plan.ops.push({ kind: "setExternalRef", ref, nodeId: byName });
        const existing =
          ctx.getContact(byName) ??
          ({
            nodeId: byName,
            title: contact.title,
            kind: "organization",
            givenName: null,
            familyName: null,
            jobTitle: null,
            website: null,
            emails: [],
            phones: [],
            addresses: [],
            worksAt: [],
          } satisfies VCardExistingContact);
        reconcile(card, contact, existing, ref, plan, onConflict, options, resolveOrg, fillFields);
        continue;
      }
    }
    if (contact.title === "") {
      plan.malformed.push({ index: card.index, message: "no usable title (FN/N/email all empty) — skipped" });
      continue;
    }
    const nodeId = options.mintId();
    resolved.set(ref, nodeId);
    plan.creates.push({ nodeId, title: contact.title, kind: contact.kind, ref, rev: contact.rev });
    plan.ops.push({ kind: "create", id: nodeId, classKind: contact.kind, title: contact.title });
    const fill = { fields: [] as string[] };
    fillFields(nodeId, contact, fill, {
      scalar: (field, value) =>
        plan.ops.push({
          kind: "setProperty",
          nodeId,
          propertySchemaId: FIELD_SCHEMA[field]!,
          value,
          idx: 0,
        }),
    });
    if (fill.fields.length > 0) {
      plan.fills.push({ nodeId, title: contact.title, fields: fill.fields, rev: contact.rev });
    }
    plan.ops.push({ kind: "setExternalRef", ref, nodeId });
    reportDuplicates(contact, nodeId);
    duplicateIndex.push({
      nodeId,
      title: contact.title,
      normTitle: normalizeFingerprintField(contact.title),
      emails: new Set(contact.emails.map((channel) => normalizeFingerprintField(channel.value))),
    });
  }

  // Vanished: previously imported refs absent from this file — reported,
  // NEVER deleted.
  for (const entry of ctx.listImportedRefs()) {
    if (seenRefs.has(entry.ref)) continue;
    const contact = ctx.getContact(entry.nodeId);
    plan.vanished.push({
      ref: entry.ref,
      nodeId: entry.nodeId,
      title: contact?.title ?? entry.nodeId,
    });
  }

  return plan;
}

/** The mapped-card reconciliation (fills-empty / conflicts / source-wins). */
function reconcile(
  card: ParsedCard,
  contact: VCardContact,
  existing: VCardExistingContact,
  ref: string,
  plan: VCardImportPlan,
  onConflict: "notees" | "source",
  options: VCardImportOptions,
  resolveOrg: (name: string) => { id: string; created: boolean },
  fillFields: (
    nodeId: string,
    contact: VCardContact,
    target: { fields: string[] },
    fill: { scalar: (field: "givenName" | "familyName" | "jobTitle" | "website", value: string) => void },
  ) => void,
): void {
  void card;
  void ref;
  const nodeId = existing.nodeId;
  const filled = { fields: [] as string[] };
  const sourceWins = onConflict === "source";

  const conflict = (field: string, current: string, incoming: string, replace: () => void): void => {
    plan.conflicts.push({
      nodeId,
      title: existing.title,
      field,
      current,
      incoming,
      resolution: sourceWins ? "replaced" : "kept",
      rev: contact.rev,
    });
    if (sourceWins) replace();
  };

  // Class drift (a person imported, the card now KIND:org, …) is reported,
  // never re-classed.
  if (contact.kind !== "agent" && existing.kind !== "agent" && contact.kind !== existing.kind) {
    plan.losses.push({
      title: contact.title,
      entries: [`card kind "${contact.kind}" disagrees with the node's class "${existing.kind}" — class left unchanged`],
    });
  }

  // Title: fills an empty one; a differing pair is a conflict.
  if (contact.title !== "") {
    if (existing.title === "" || existing.title === "Untitled") {
      plan.ops.push({ kind: "updateTitle", nodeId, title: contact.title });
      filled.fields.push("title");
    } else if (normalizeFingerprintField(existing.title) !== normalizeFingerprintField(contact.title)) {
      conflict("title", existing.title, contact.title, () =>
        plan.ops.push({ kind: "updateTitle", nodeId, title: contact.title }),
      );
    }
  }

  // Scalars: fill-empty / conflict.
  for (const field of ["givenName", "familyName", "jobTitle", "website"] as const) {
    const incoming = contact[field];
    if (incoming === null) continue;
    const current = existing[field];
    if (current === null || current.trim() === "") {
      plan.ops.push({
        kind: "setProperty",
        nodeId,
        propertySchemaId: FIELD_SCHEMA[field]!,
        value: incoming,
        idx: 0,
      });
      filled.fields.push(field);
    } else if (normalizeFingerprintField(current) !== normalizeFingerprintField(incoming)) {
      conflict(field, current, incoming, () =>
        plan.ops.push({
          kind: "setProperty",
          nodeId,
          propertySchemaId: FIELD_SCHEMA[field]!,
          value: incoming,
          idx: 0,
        }),
      );
    }
  }

  // Channels: fill-empty / set-compare / conflict.
  const channelField = (
    field: "email" | "phone" | "address",
    current: VCardExistingChannel[],
    incoming: VCardChannel[],
    digitsOnly: boolean,
  ): void => {
    if (incoming.length === 0) return;
    const schemaId = FIELD_SCHEMA[field]!;
    if (current.length === 0) {
      incoming.forEach((channel, idx) => {
        plan.ops.push({
          kind: "setProperty",
          nodeId,
          propertySchemaId: schemaId,
          value: channel.value,
          idx,
          ...(channel.kind !== null ? { metadata: { kind: channel.kind } } : {}),
          elementId: options.mintId(),
        });
      });
      filled.fields.push(`${field} ×${incoming.length}`);
      return;
    }
    if (channelSetsEqual(current, incoming, digitsOnly)) return; // idempotent re-import
    conflict(field, summarizeChannels(current), summarizeChannels(incoming), () => {
      for (const row of current) {
        plan.ops.push({ kind: "unsetProperty", nodeId, propertySchemaId: schemaId, idx: row.idx });
      }
      incoming.forEach((channel, idx) => {
        plan.ops.push({
          kind: "setProperty",
          nodeId,
          propertySchemaId: schemaId,
          value: channel.value,
          idx,
          ...(channel.kind !== null ? { metadata: { kind: channel.kind } } : {}),
          elementId: options.mintId(),
        });
      });
    });
  };
  channelField("email", existing.emails, contact.emails, false);
  channelField("phone", existing.phones, contact.phones, true);
  channelField("address", existing.addresses, contact.addresses, false);

  // worksAt: fill-empty / title-compare / conflict.
  if (contact.org !== null) {
    if (existing.worksAt.length === 0) {
      const org = resolveOrg(contact.org);
      plan.ops.push({
        kind: "setProperty",
        nodeId,
        propertySchemaId: FIELD_SCHEMA["worksAt"]!,
        value: { nodeId: org.id },
        idx: 0,
        elementId: options.mintId(),
      });
      filled.fields.push(`worksAt ${contact.org}`);
    } else {
      const currentTitles = existing.worksAt.map((org) => org.title).join(", ");
      const matches = existing.worksAt.some(
        (org) => normalizeFingerprintField(org.title) === normalizeFingerprintField(contact.org!),
      );
      if (!matches) {
        conflict("worksAt", currentTitles, contact.org, () => {
          const org = resolveOrg(contact.org!);
          plan.ops.push({
            kind: "setProperty",
            nodeId,
            propertySchemaId: FIELD_SCHEMA["worksAt"]!,
            value: { nodeId: org.id },
            idx: existing.worksAt.length,
            elementId: options.mintId(),
          });
        });
      }
    }
  }

  if (filled.fields.length > 0) {
    plan.fills.push({ nodeId, title: existing.title, fields: filled.fields, rev: contact.rev });
  }
}
