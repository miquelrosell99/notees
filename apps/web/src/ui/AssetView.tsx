/**
 * AssetView — the `asset_ref` token renderer (SCHEMA.md:61: renders inline
 * (chip/preview); alone in a stream = full-bleed). Injected into InlineTokens
 * by BlockRow; every other call site (read-only projections) keeps the
 * placeholder fallback.
 *
 * Variants:
 * - image-like bytes: a preview image; click opens the ImageModal lightbox
 *   (the primitive library's modal; the AssetImage pattern).
 * - anything else: a filename + size chip; click downloads the bytes.
 * - image whose bytes can't load (REST surface unconfigured, fetch failure):
 *   the chip remains as the honest fallback — it still names the file and
 *   offers the download.
 * - unknown asset (no node_asset row): the dashed placeholder box with the
 *   raw id visible (broken-mention philosophy).
 *
 * Bytes ride the client's REST read (CAS GET /api/assets/:id); the image
 * path is cached per asset for the session via the shared card-thumb cache.
 */

import { useEffect, useState } from "react";

import type { AssetInfo } from "@/core/workspace-client/index.js";

import { MdiIcon as Icon } from '../lib/MdiIcon.js';
import { ImageModal } from "../components/ui/kit/ImageModal.js";
import { AudioPlayer, type AudioBookmark } from "../components/ui/kit/AudioPlayer.js";
import { AssetBookmarksSheet } from "../features/record/AssetBookmarksSheet.js";
import type { AnyClient } from "../features/metadata/shared.js";
import { parseBookmarkText } from "../features/record/RecordingSaveHost.js";
import { useClientVersion, type VersionedClient } from "../components/ui/kit/useClientVersion.js";
import type { ClientNode } from "../core/workspace-client/types.js";
import { notificationStore } from "../components/ui/kit/notificationStore.js";
import { assetImageUrl } from "../features/collection/assetThumbs.js";

/** The minimal client surface AssetView needs (both client classes satisfy it). */
export interface AssetViewClient {
  getAssetInfo(id: string): AssetInfo | undefined;
  getAssetDataUrl(assetNodeId: string): Promise<string | null>;
  fetchAssetBytes(assetId: string): Promise<Blob>;
  /** The bookmark surface (both real clients carry it; lean test doubles
   *  may omit it — audio then renders without markers). */
  getChildren?: ((id: string) => ClientNode[]) | undefined;
  subscribe?: ((listener: () => void) => () => void) | undefined;
  /** The write seam the marker editor composes (both real clients carry
   *  it; lean test doubles omit it and the edit affordance hides). */
  applyOps?: AnyClient["applyOps"] | undefined;
}

/** Human byte sizes for the chip: 412 B / 1.9 KB / 3.1 MB. */
function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = size;
  let unit = "B";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

export function AssetView({
  assetId,
  fullBleed = false,
  client,
}: {
  assetId: string;
  /** The lone token in its stream: render at block width instead of inline. */
  fullBleed?: boolean | undefined;
  client: AssetViewClient;
}) {
  // Re-read the asset node when the cache bumps (bookmarks arrive in the
  // same save batch — the player picks them up without a reload).
  useClientVersion(client.subscribe != null ? (client as VersionedClient) : null);
  const info = client.getAssetInfo(assetId);
  const isImage = info !== undefined && info.mimeType.startsWith("image/");
  const isAudio = info !== undefined && info.mimeType.startsWith("audio/");
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [markersOpen, setMarkersOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (!isImage && !isAudio) return;
    let cancelled = false;
    if (isImage) {
      void assetImageUrl(client, assetId).then((url) => {
        if (!cancelled) setImageUrl(url);
      });
    } else {
      // Audio rides a blob URL (the data-URL cache double-encodes large
      // recordings) and the object URL is revoked on unmount.
      void client
        .fetchAssetBytes(assetId)
        .then((blob) => {
          if (cancelled) return;
          const url = URL.createObjectURL(blob);
          setAudioUrl(url);
        })
        .catch(() => {
          // Sealed-without-key and decrypt failures keep the honest chip
          // fallback, exactly like the download path.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [client, assetId, isImage, isAudio]);

  useEffect(() => {
    return () => {
      if (audioUrl !== null) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  if (info === undefined) {
    return (
      <span className="nt-placeholder" title={assetId}>
        asset
      </span>
    );
  }

  const download = async (): Promise<void> => {
    if (downloading) return;
    setDownloading(true);
    try {
      const blob = await client.fetchAssetBytes(info.assetId);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = info.originalName;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (error) {
      // Sealed-without-key and decrypt failures name themselves:
      // the chip stays as the honest fallback, never a corrupted render.
      const note =
        error instanceof Error && error.message !== "" ? ` — ${error.message}` : "";
      notificationStore.error(`Couldn't download asset${note}`, info.originalName);
    } finally {
      setDownloading(false);
    }
  };

  const fullBleedClass = fullBleed ? " nt-asset--fullbleed" : "";

  // Audio renders the in-app player (the file chip stays the fallback while
  // the bytes resolve and on decrypt failures).
  if (isAudio && audioUrl !== null) {
    // The bookmark blocks ride along with their block ids — the edit sheet
    // renames/updates the exact rows (markers are editable content, the
    // follow-up affordance).
    const bookmarks = (client.getChildren?.(assetId) ?? [])
      .map((child) => {
        const text = child.contentAst
          .filter((token) => token.type === "text")
          .map((token) => ("text" in token ? token.text : ""))
          .join("");
        const parsed = parseBookmarkText(text);
        return parsed === null ? null : { ...parsed, blockId: child.id };
      })
      .filter(
        (bookmark): bookmark is { seconds: number; label?: string; blockId: string } =>
          bookmark !== null,
      );
    return (
      <span className={`nt-asset nt-asset--audio${fullBleedClass}`}>
        <AudioPlayer
          src={audioUrl}
          title={info.originalName}
          bookmarks={bookmarks as AudioBookmark[]}
        />
        {bookmarks.length > 0 && client.applyOps !== undefined && (
          <button
            type="button"
            className="nt-asset__markers-edit"
            aria-label="Edit markers"
            title="Edit markers"
            onClick={(event) => {
              event.stopPropagation();
              setMarkersOpen(true);
            }}
          >
            <span className="mdi mdi-pencil-outline" aria-hidden="true" />
          </button>
        )}
        {markersOpen && (
          <AssetBookmarksSheet
            client={{ applyOps: client.applyOps! }}
            bookmarks={bookmarks}
            onClose={() => setMarkersOpen(false)}
          />
        )}
      </span>
    );
  }

  if (isImage && imageUrl !== null) {
    return (
      <>
        <button
          type="button"
          className={`nt-asset nt-asset--image${fullBleedClass}`}
          title={`${info.originalName} (click to view full size)`}
          onClick={(event) => {
            event.stopPropagation();
            setLightboxOpen(true);
          }}
        >
          <img src={imageUrl} alt={info.originalName} draggable="false" />
        </button>
        <ImageModal
          isOpen={lightboxOpen}
          onClose={() => setLightboxOpen(false)}
          src={imageUrl}
          filename={info.originalName}
          alt={info.originalName}
        />
      </>
    );
  }

  return (
    <button
      type="button"
      className={`nt-asset nt-asset--chip${fullBleedClass}`}
      title={`${info.originalName} — download`}
      onClick={(event) => {
        event.stopPropagation();
        void download();
      }}
    >
      <Icon path={isImage ? "mdi-image-outline" : isAudio ? "mdi-music-note" : "mdi-file-outline"} size={0.9} />
      <span className="nt-asset-name">{info.originalName}</span>
      {info.size > 0 && <span className="nt-asset-size">{formatBytes(info.size)}</span>}
    </button>
  );
}
