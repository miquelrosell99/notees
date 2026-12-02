/**
 * The file-drop attach pipeline: OS files dropped on a node (or on one of
 * its asset-typed property rows) become property values. Per accepted file
 * the pipeline runs the AssetUploadModal's exact chain — CAS upload (sealed
 * at the boundary on keyed workspaces) → asset-classed node named by the
 * upload's original name → asset.attach — then links the asset node into
 * the property. All graph writes land as ONE applyOps batch: one undo
 * restores the whole drop gesture.
 *
 * Two write shapes (`attachFilesToProperty`):
 *
 *  - **multi** — append at the next free slot (the `attachments` gesture —
 *    the seeded property is GLOBAL since 2026-12-02, so every node is
 *    eligible; `attachFilesToNode` is the attachments-scoped wrapper).
 *  - **single** — set the one slot. An occupied slot only reaches the
 *    pipeline after the surface's replace confirmation; the set at idx 0
 *    overwrites by ordinary LWW (asset schemas never carry defaults —
 *    node-typed values reject them — so an occupied slot is always an
 *    authored row). Extra files beyond the first are reported, never
 *    silently dropped.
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
  /** Per-file honest failures (validation rejects + upload errors + single-slot skips). */
  failures: Array<{ name: string; message: string }>;
}

/** The next free slot for the property (0 shadows a default — the panel's rule). */
function nextIdxFor(client: AnyClient, nodeId: string, propertySchemaId: string): number {
  const authored = (client.getEffectiveProperties?.(nodeId) ?? [])
    .filter((row) => row.propertySchemaId === propertySchemaId && row.source === "authored")
    .map((row) => row.idx);
  return authored.length > 0 ? Math.max(...authored) + 1 : 0;
}

export async function attachFilesToProperty(
  client: AnyClient,
  nodeId: string,
  propertySchemaId: string,
  files: readonly File[],
  opts: { multi: boolean },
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
  if (!opts.multi && accepted.length > 1) {
    for (const skipped of accepted.slice(1)) {
      failures.push({ name: skipped.name, message: `${skipped.name} skipped — the property holds a single file` });
    }
    accepted.length = 1;
  }

  // Uploads ride the REST channel OUTSIDE the undo batch (bytes are not
  // undoable state); a failed upload drops that file, never the batch.
  const uploaded: Array<Awaited<ReturnType<AnyClient["uploadAsset"]>>> = [];
  for (const file of accepted) {
    try {
      uploaded.push(await client.uploadAsset(file, file.name));
    } catch (error) {
      failures.push({
        name: file.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (uploaded.length === 0) return { attached: [], failures };

  // ONE undo batch: per file the asset node (caller-minted id) + the
  // asset.attach record + the property.set (append slot, or the single
  // slot's LWW overwrite once the surface confirmed the replace).
  const baseIdx = opts.multi ? nextIdxFor(client, nodeId, propertySchemaId) : 0;
  const ops: ClientWriteOp[] = [];
  const attached: string[] = [];
  uploaded.forEach((result, index) => {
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
        propertySchemaId,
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

/** The attachments-property gesture (the page/block/hub-row drops). */
export function attachFilesToNode(
  client: AnyClient,
  nodeId: string,
  files: readonly File[],
): Promise<AttachFilesOutcome> {
  return attachFilesToProperty(client, nodeId, SYSTEM_PROPERTY_UUIDS.attachments, files, {
    multi: true,
  });
}
