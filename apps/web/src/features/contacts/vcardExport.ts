/**
 * vcardExport — the web adapter for the package-side vCard 4.0 serializer
 * (contacts-management slice 4): it builds the export contacts from the
 * workspace (the same reads the hub renders) and serializes them.
 *
 * Bounded batch, documented: the export is ONE pass over the agent-family
 * member list — per contact, one effective-properties read (the hub's own
 * read shape), no recursion and no per-property round-trips, so the cost is
 * linear in the contact count; the hub exports the contacts it lists.
 */

import { SYSTEM_PROPERTY_UUIDS } from "@notees/domain";
import { VCARD_REF_PREFIX } from "@notees/export/vcard";
import {
  serializeVCard,
  type VCardExportContact,
  type VCardExportResult,
} from "@notees/export/vcard";

import type { AnyClient } from "../collection/types.js";
import { titleOf } from "../../ui/dateDisplay.js";
import { channelValues, contactKindOf, listContactRows } from "./contactsModel.js";

/** Build the export contacts for the listed agent-family nodes (one pass). */
export function buildExportContacts(client: AnyClient): VCardExportContact[] {
  const scalar = (nodeId: string, propertySchemaId: string): string | null => {
    for (const row of client.getEffectiveProperties(nodeId)) {
      if (row.propertySchemaId !== propertySchemaId) continue;
      if (row.source !== "authored" || typeof row.value !== "string") continue;
      if (row.value.trim() !== "") return row.value;
    }
    return null;
  };
  return listContactRows(client).map((row) => {
    const node = client.getNode(row.id);
    const orgs: string[] = [];
    for (const prop of client.getEffectiveProperties(row.id)) {
      if (prop.propertySchemaId !== SYSTEM_PROPERTY_UUIDS.worksAt) continue;
      if (prop.source !== "authored" || prop.value === null) continue;
      const ref =
        typeof prop.value === "object" ? (prop.value as { nodeId?: unknown }).nodeId : prop.value;
      if (typeof ref !== "string") continue;
      orgs.push(titleOf(client, ref, { read: "fallback", empty: "untitled" }) ?? ref);
    }
    const externalKey =
      client
        .externalRefsOf(row.id)
        .find((ref) => ref.startsWith(VCARD_REF_PREFIX))
        ?.slice(VCARD_REF_PREFIX.length) ?? null;
    return {
      nodeId: row.id,
      title: row.title,
      kind: node !== undefined ? contactKindOf(node.classIds) : row.kind,
      givenName: scalar(row.id, SYSTEM_PROPERTY_UUIDS.givenName),
      familyName: scalar(row.id, SYSTEM_PROPERTY_UUIDS.familyName),
      jobTitle: scalar(row.id, SYSTEM_PROPERTY_UUIDS.jobTitle),
      orgs,
      website: scalar(row.id, SYSTEM_PROPERTY_UUIDS.website),
      emails: channelValues(client, row.id, SYSTEM_PROPERTY_UUIDS.email).map((value) => ({
        value: value.text,
        kind: value.kind,
      })),
      phones: channelValues(client, row.id, SYSTEM_PROPERTY_UUIDS.phone).map((value) => ({
        value: value.text,
        kind: value.kind,
      })),
      addresses: channelValues(client, row.id, SYSTEM_PROPERTY_UUIDS.address).map((value) => ({
        value: value.text,
        kind: value.kind,
      })),
      externalKey,
    };
  });
}

/** Serialize the workspace's contacts to one vCard 4.0 document. */
export function exportContactsVCard(client: AnyClient): VCardExportResult {
  return serializeVCard(buildExportContacts(client), { now: new Date().toISOString() });
}
