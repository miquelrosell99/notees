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
  input: {
    blob: Blob;
    mimeType: string;
    nodeId: string;
    bookmarks: Array<{ seconds: number; label?: string | undefined }>;
  },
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
      // Flag markers land as the asset node's embedded bookmark blocks —
      // the strict "⚑ m:ss [label]" convention the player parses back
      // (slice 3). Editable content like everything else in the outline.
      ...input.bookmarks.map((bookmark) => ({
        kind: "create" as const,
        input: {
          parentId: assetNodeId,
          contentAst: [
            {
              type: "text" as const,
              text: `⚑ ${formatBookmarkTime(bookmark.seconds)}${bookmark.label !== undefined && bookmark.label !== "" ? ` ${bookmark.label}` : ""}`,
            },
          ],
        },
      })),
    ],
    { verb: "save recording" },
  );
}

export function formatBookmarkTime(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

/** Compose the convention text (the sheet's rename path round-trips it). */
export function bookmarkText(bookmark: { seconds: number; label?: string | undefined }): string {
  return `⚑ ${formatBookmarkTime(bookmark.seconds)}${bookmark.label !== undefined && bookmark.label !== "" ? ` ${bookmark.label}` : ""}`;
}

/** Parse the bookmark convention back: "⚑ 12:34 Key point" → {seconds, label}. */
export function parseBookmarkText(
  text: string,
): { seconds: number; label?: string } | null {
  const match = /^⚑ (\d{1,2}):(\d{2})(?:\s+(.*))?$/.exec(text);
  if (match === null) return null;
  const seconds = Number(match[1]) * 60 + Number(match[2]);
  const label = match[3]?.trim();
  return label === "" || label === undefined
    ? { seconds }
    : { seconds, label };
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
