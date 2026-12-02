/**
 * attachFilesToNode — the file-drop attach pipeline: OS files dropped on a
 * node become its `attachments` property values (the seeded property is
 * GLOBAL since 2026-12-02, so every node is eligible). Per accepted file the
 * pipeline runs the AssetUploadModal's exact chain — CAS upload (sealed at
 * the boundary on keyed workspaces) → asset-classed node named by the
 * upload's original name → asset.attach — then links the asset node at the
 * next free attachments slot. All graph writes land as ONE applyOps batch:
 * one undo restores the whole drop gesture.
 *
 * Validation is the upload modal's (one path for pick/drop/paste): the
 * accept list and the media/document size caps reject BEFORE any upload,
 * and a rejected or failed file joins the honest per-file failure list —
 * the rest of the drop still lands.
 */

import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";
import { uuidv7 } from "uuidv7";

import type { ClientWriteOp } from "@/core/workspace-client/index.js";

import {
  ASSET_UPLOAD_ACCEPT,
  capFor,
  categoryOf,
  fileMatchesAccept,
  formatSize,
} from "../modals/AssetUploadModal.js";
import type { AnyClient } from "./shared.js";

export interface AttachFilesOutcome {
  /** Asset node ids linked, in drop order. */
  attached: string[];
  /** Per-file honest failures (validation rejects + upload errors). */
  failures: Array<{ name: string; message: string }>;
}

/** The next free attachments slot (0 shadows a default — the panel's rule). */
function nextAttachmentIdx(client: AnyClient, nodeId: string): number {
  const authored = (client.getEffectiveProperties?.(nodeId) ?? [])
    .filter(
      (row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.attachments && row.source === "authored",
    )
    .map((row) => row.idx);
  return authored.length > 0 ? Math.max(...authored) + 1 : 0;
}

export async function attachFilesToNode(
  client: AnyClient,
  nodeId: string,
  files: readonly File[],
): Promise<AttachFilesOutcome> {
  const failures: AttachFilesOutcome["failures"] = [];
  const accepted: File[] = [];
  for (const file of files) {
    if (!fileMatchesAccept(file, ASSET_UPLOAD_ACCEPT)) {
      failures.push({ name: file.name, message: `${file.name} is not an accepted type` });
      continue;
    }
    if (file.size > capFor(file)) {
      failures.push({
        name: file.name,
        message: `${file.name} exceeds the ${categoryOf(file)} size cap (${formatSize(capFor(file))})`,
      });
      continue;
    }
    accepted.push(file);
  }

  // Uploads ride the REST channel OUTSIDE the undo batch (bytes are not
  // undoable state); a failed upload drops that file, never the batch.
  const uploaded: Array<{ file: File; result: Awaited<ReturnType<AnyClient["uploadAsset"]>> }> = [];
  for (const file of accepted) {
    try {
      uploaded.push({ file, result: await client.uploadAsset(file, file.name) });
    } catch (error) {
      failures.push({
        name: file.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (uploaded.length === 0) return { attached: [], failures };

  // ONE undo batch: per file the asset node (caller-minted id) + the
  // asset.attach record + the property.set at the next free slot.
  const baseIdx = nextAttachmentIdx(client, nodeId);
  const ops: ClientWriteOp[] = [];
  const attached: string[] = [];
  uploaded.forEach(({ result }, index) => {
    const assetNodeId = uuidv7();
    attached.push(assetNodeId);
    ops.push(
      {
        kind: "create",
        input: {
          id: assetNodeId,
          isEmbedded: false,
          name: result.originalName,
          classIds: [SYSTEM_CLASS_UUIDS.asset],
        },
      },
      { kind: "attachAsset", nodeId: assetNodeId, asset: result },
      {
        kind: "setProperty",
        objectId: nodeId,
        propertySchemaId: SYSTEM_PROPERTY_UUIDS.attachments,
        value: { nodeId: assetNodeId },
        idx: baseIdx + index,
      },
    );
  });
  await client.applyOps(ops, {
    verb: attached.length === 1 ? "attach file" : "attach files",
  });
  return { attached, failures };
}
