/**
 * vcardImport — the web adapter for the package-side vCard import planner
 * (contacts-management slice 3): it implements the planner's read context
 * over the workspace client, translates the plan's abstract ops 1:1 into
 * client write ops, and applies the batch through `applyOps` — ONE undo
 * entry for the whole import ("Undo import").
 *
 * The flow is strictly plan-then-apply: the modal renders the SAME plan the
 * apply executes, so the dry-run preview and the writes can never disagree.
 * The contact family is ensured before the plan reads (the schemas must
 * exist for the fills to land), and a second identical import plans zero
 * ops (the idempotence contract — pinned by the e2e test).
 */

import { uuidv7 } from "uuidv7";

import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";
import { VCARD_REF_PREFIX } from "@notees/export/vcard";
import { parseVCard } from "@notees/export/vcard";
import {
  planVCardImport,
  type VCardExistingContact,
  type VCardImportContext,
  type VCardImportPlan,
  type VCardPlanOp,
} from "@notees/export/vcard";

import type { ClientWriteOp } from "@/core/workspace-client/index.js";

import type { AnyClient } from "../collection/types.js";
import { titleOf } from "../../ui/dateDisplay.js";
import { channelValues, contactKindOf } from "./contactsModel.js";
import { ensureContactFamily } from "./contactFamily.js";

/** The planner's read context over the live client. */
export function vcardImportContext(client: AnyClient): VCardImportContext {
  const scalar = (nodeId: string, propertySchemaId: string): string | null => {
    for (const row of client.getEffectiveProperties(nodeId)) {
      if (row.propertySchemaId !== propertySchemaId) continue;
      if (row.source !== "authored" || typeof row.value !== "string") continue;
      if (row.value.trim() !== "") return row.value;
    }
    return null;
  };
  const channels = (nodeId: string, propertySchemaId: string) =>
    channelValues(client, nodeId, propertySchemaId).map((value) => ({
      value: value.text,
      kind: value.kind,
      idx: value.idx,
    }));
  return {
    resolveRef: (ref) => client.resolveExternalRef(ref),
    getContact: (nodeId): VCardExistingContact | null => {
      const node = client.getNode(nodeId);
      if (node === undefined) return null;
      const worksAt: Array<{ id: string; title: string }> = [];
      for (const row of client.getEffectiveProperties(nodeId)) {
        if (row.propertySchemaId !== SYSTEM_PROPERTY_UUIDS.worksAt) continue;
        if (row.source !== "authored" || row.value === null) continue;
        const ref =
          typeof row.value === "object" ? (row.value as { nodeId?: unknown }).nodeId : row.value;
        if (typeof ref !== "string") continue;
        worksAt.push({
          id: ref,
          title: titleOf(client, ref, { read: "fallback", empty: "untitled" }) ?? ref,
        });
      }
      return {
        nodeId,
        title: titleOf(client, nodeId, { read: "fallback", empty: "untitled" }) ?? "Untitled",
        kind: contactKindOf(node.classIds),
        givenName: scalar(nodeId, SYSTEM_PROPERTY_UUIDS.givenName),
        familyName: scalar(nodeId, SYSTEM_PROPERTY_UUIDS.familyName),
        jobTitle: scalar(nodeId, SYSTEM_PROPERTY_UUIDS.jobTitle),
        website: scalar(nodeId, SYSTEM_PROPERTY_UUIDS.website),
        emails: channels(nodeId, SYSTEM_PROPERTY_UUIDS.email),
        phones: channels(nodeId, SYSTEM_PROPERTY_UUIDS.phone),
        addresses: channels(nodeId, SYSTEM_PROPERTY_UUIDS.address),
        worksAt,
      };
    },
    listImportedRefs: () => client.externalRefsByPrefix(VCARD_REF_PREFIX),
    findOrganizationByName: (name) => {
      const needle = name.trim().toLowerCase();
      if (needle === "") return null;
      for (const node of client.getClassMembers(SYSTEM_CLASS_UUIDS.organization)) {
        const title = titleOf(client, node.id, { read: "fallback", empty: "untitled" }) ?? "";
        if (title.trim().toLowerCase() === needle) return node.id;
      }
      return null;
    },
  };
}

const CLASS_ID: Record<"person" | "organization" | "agent", string> = {
  person: SYSTEM_CLASS_UUIDS.person,
  organization: SYSTEM_CLASS_UUIDS.organization,
  agent: SYSTEM_CLASS_UUIDS.agent,
};

/** Translate the plan's abstract ops into the client write-union. */
export function toClientOps(ops: VCardPlanOp[]): ClientWriteOp[] {
  return ops.map((op): ClientWriteOp => {
    switch (op.kind) {
      case "create":
        return {
          kind: "create",
          input: {
            id: op.id,
            isEmbedded: false,
            classIds: [CLASS_ID[op.classKind]],
            name: op.title,
          },
        };
      case "updateTitle":
        return {
          kind: "update",
          id: op.nodeId,
          fields: { contentAst: [{ type: "text", text: op.title }] },
        };
      case "setProperty":
        return {
          kind: "setProperty",
          objectId: op.nodeId,
          propertySchemaId: op.propertySchemaId,
          value: op.value,
          idx: op.idx,
          ...(op.metadata !== undefined ? { metadata: op.metadata } : {}),
          ...(op.elementId !== undefined ? { elementId: op.elementId } : {}),
        };
      case "unsetProperty":
        return {
          kind: "unsetProperty",
          objectId: op.nodeId,
          propertySchemaId: op.propertySchemaId,
          idx: op.idx,
        };
      case "setExternalRef":
        return { kind: "setExternalRef", ref: op.ref, nodeId: op.nodeId };
    }
  });
}

/**
 * Plan an import against the live workspace (the dry run — no writes). The
 * contact family is ensured FIRST so the fills land on real schemas.
 */
export async function planVCardImportForClient(
  client: AnyClient,
  text: string,
  options: { onConflict?: "notees" | "source" } = {},
): Promise<VCardImportPlan> {
  await ensureContactFamily(client);
  const { cards, errors } = parseVCard(text);
  return planVCardImport(cards, errors, vcardImportContext(client), {
    mintId: uuidv7,
    ...(options.onConflict !== undefined ? { onConflict: options.onConflict } : {}),
  });
}

/**
 * Apply a planned import as ONE undo batch ("Undo import"). Re-planning is
 * the caller's job (the modal plans on file pick and on option change, and
 * applies the plan it displayed).
 */
export async function applyVCardImport(
  client: AnyClient,
  plan: VCardImportPlan,
): Promise<void> {
  if (plan.ops.length === 0) return;
  await client.applyOps(toClientOps(plan.ops), { verb: "import" });
}
