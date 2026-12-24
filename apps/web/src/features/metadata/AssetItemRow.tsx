import { useEffect, useState } from "react";

import { titleOf } from "../../ui/dateDisplay.js";
import { assetImageUrl } from "../collection/assetThumbs.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import { downloadBlob } from "../modals/download.js";
import { slugifyName } from "../export/exportSubtree.js";
import { assetDownloadName } from "./assetDownloadName.js";
import type { AnyClient } from "./shared.js";

/**
 * One linked asset in the asset property list: the thumbnail (image bytes
 * through the session cache; a kind icon otherwise) + the file name
 * (clicking opens the bytes in a new tab) + the hover-only action pair —
 * Download (saves the bytes under the derived download name: citekey naming
 * on a citation family's attachments, the original filename otherwise —
 * see assetDownloadName.ts) and Remove (unlinks the slot). A value whose
 * target is gone renders the broken-reference id honestly (the dashed
 * broken-mention policy), never a silent void.
 */
export function AssetItemRow({
  client,
  assetRef,
  dimmed,
  removable,
  onRemove,
  citekey = null,
  ordinal = 0,
}: {
  client: AnyClient;
  assetRef: string;
  dimmed: boolean;
  removable: boolean;
  onRemove: () => void;
  /** Citekey naming for the download (the source's effective citekey); null = original filename. */
  citekey?: string | null;
  /** The attachment's 0-based list position (the citekey naming's ordinal suffix). */
  ordinal?: number;
}) {
  const info = client.getAssetInfo(assetRef);
  const name = info?.originalName ?? titleOf(client, assetRef, { read: "fallback", empty: "untitled" }) ?? "Untitled";
  const isImage = info !== undefined && info.mimeType.startsWith("image/");
  const [url, setUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!isImage) return;
    let alive = true;
    void assetImageUrl(client, assetRef).then((resolved) => {
      if (alive) setUrl(resolved);
    });
    return () => {
      alive = false;
    };
  }, [client, assetRef, isImage]);

  const linkedNode = client.getNode(assetRef);
  const broken = linkedNode === undefined;
  const openInTab = () => {
    if (info !== undefined) void client.downloadAsset(info.assetId);
  };

  const saveAs = async (): Promise<void> => {
    if (info === undefined || saving) return;
    setSaving(true);
    try {
      const blob = await client.fetchAssetBytes(info.assetId);
      downloadBlob(
        blob,
        assetDownloadName({
          originalName: info.originalName,
          hash: info.hash,
          mimeType: info.mimeType,
          citekey,
          ordinal,
          fallbackSlug: slugifyName(name),
        }),
      );
    } catch (error) {
      // Sealed-without-key and decrypt failures name themselves (the
      // AssetView download's contract), never a corrupted save.
      const note =
        error instanceof Error && error.message !== "" ? ` — ${error.message}` : "";
      notificationStore.error(`Couldn't download asset${note}`, name);
    } finally {
      setSaving(false);
    }
  };

  return (
    <li
      className={
        dimmed
          ? "nt-asset-item nt-asset-item--default"
          : broken
            ? "nt-asset-item nt-asset-item--broken"
            : "nt-asset-item"
      }
      title={broken ? `Broken reference: ${assetRef}` : undefined}
    >
      {broken ? (
        <span className="nt-asset-item__thumb nt-asset-item__thumb--broken" aria-hidden="true">
          <Icon path="mdi-file-question-outline" size={0.8} />
        </span>
      ) : isImage ? (
        url !== null ? (
          <img className="nt-asset-item__thumb" src={url} alt="" draggable="false" />
        ) : (
          <span className="nt-asset-item__thumb" aria-hidden="true">
            <Icon path="mdi-image-outline" size={0.8} />
          </span>
        )
      ) : (
        <span className="nt-asset-item__thumb" aria-hidden="true">
          <Icon
            path={
              info !== undefined && info.mimeType.startsWith("audio/")
                ? "mdi-music-note-outline"
                : "mdi-file-outline"
            }
            size={0.8}
          />
        </span>
      )}
      {broken ? (
        <span className="nt-asset-item__name nt-asset-item__name--broken">
          <code>{assetRef}</code>
        </span>
      ) : (
        <button
          type="button"
          className="nt-asset-item__name"
          title="Open in a new tab"
          onClick={openInTab}
        >
          {name}
        </button>
      )}
      {!broken && (info !== undefined || removable) && (
        <span className="nt-asset-item__actions">
          {info !== undefined && (
            <button
              type="button"
              className="nt-asset-item__action"
              aria-label={`Download ${name}`}
              disabled={saving}
              onClick={() => void saveAs()}
            >
              <Icon path="mdi-download-outline" size={0.7} />
            </button>
          )}
          {removable && (
            <button
              type="button"
              className="nt-asset-item__action"
              aria-label={`Remove ${name}`}
              onClick={onRemove}
            >
              <Icon path="mdi-close" size={0.7} />
            </button>
          )}
        </span>
      )}
    </li>
  );
}
