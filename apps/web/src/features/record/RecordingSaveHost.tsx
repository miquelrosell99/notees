/**
 * RecordingSaveHost — mounts where the workspace client lives (AppBody) and
 * watches the recorderStore's pendingSave: uploads the take through the
 * asset pipeline, lands it as an embedded asset_ref block on the take's
 * node (one undo batch for the graph writes; the bytes ride outside it,
 * the attachFiles precedent), and reports through the notification store.
 */

import { useEffect } from "react";

import { SYSTEM_CLASS_UUIDS } from "@notees/domain";
import { uuidv7 } from "uuidv7";

import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import type { AnyClient } from "../metadata/shared.js";
import { recorderStore, useRecorder } from "./recorder-store.js";

function extensionFor(mimeType: string): string {
  return mimeType.includes("mp4") || mimeType.includes("aac")
    ? "m4a"
    : "webm";
}

export async function saveRecording(
  client: AnyClient,
  input: { blob: Blob; mimeType: string; nodeId: string },
): Promise<void> {
  const stamp = new Date()
    .toISOString()
    .slice(0, 16)
    .replace("T", " ")
    .replace(":", "h");
  const filename = `Recording — ${stamp}.${extensionFor(input.mimeType)}`;
  const result = await client.uploadAsset(input.blob, filename);
  const assetNodeId = uuidv7();
  await client.applyOps(
    [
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
        kind: "create",
        input: {
          parentId: input.nodeId,
          contentAst: [{ type: "asset_ref", assetId: assetNodeId }],
        },
      },
    ],
    { verb: "save recording" },
  );
}

export function RecordingSaveHost({ client }: { client: AnyClient }) {
  const { pendingSave } = useRecorder();

  useEffect(() => {
    if (pendingSave === null) return;
    let cancelled = false;
    (async () => {
      try {
        await saveRecording(client, pendingSave);
        if (!cancelled) notificationStore.success("Recording saved");
      } catch (error) {
        if (!cancelled) {
          notificationStore.error(
            "Could not save recording",
            error instanceof Error ? error.message : String(error),
          );
        }
      } finally {
        if (!cancelled) recorderStore.clearPendingSave();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, pendingSave]);

  return null;
}
