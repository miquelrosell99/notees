/**
 * Download naming for asset bytes (the asset property row's download
 * button — the bytes on disk are content-addressed by hash, so the saved
 * filename is a pure read-time derivation, never stored):
 *
 *  - **Citekey naming** on a citation family's `attachments` property (the
 *    Zotero convention): the first file saves as `<citekey>.<ext>`, the
 *    extra files as `<citekey>-2.<ext>`, `<citekey>-3.<ext>`… by the
 *    attachment list's order.
 *  - **Original filename** everywhere else (the upload's `originalName`).
 *  - **`<slug>-<hash8>.<ext>`** when the original name is empty (the asset
 *    node's title slug + the content hash's first 8 hex chars — the export
 *    zip's naming precedent).
 *
 * The extension always prefers the original name's (sanitized to a short
 * alphanumeric token), then the sniffed-mime mapping, then `bin` — the same
 * resolution the export zip uses (its `assetZipFileName` rides this table).
 * Pure functions — the row composes them with the node_asset read.
 */

/** Extension fallback for asset filenames without a usable original one. */
export const ASSET_MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "application/epub+zip": "epub",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
};

/** The file extension: the original name's when usable, else the mime's, else "bin". */
export function assetFileExtension(originalName: string, mimeType: string): string {
  const dot = originalName.lastIndexOf(".");
  const rawExt = dot > 0 ? originalName.slice(dot + 1).toLowerCase() : "";
  return /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : (ASSET_MIME_EXTENSIONS[mimeType] ?? "bin");
}

/** Strip the characters filesystems reject (path separators, control chars). */
function safeFileText(text: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control chars is the point.
  return text.replace(/[\\\/:*?"<>|\u0000-\u001f]/g, "-").trim();
}

export function assetDownloadName(options: {
  originalName: string;
  hash: string;
  mimeType: string;
  /** Citekey naming: the source's effective citekey (null/"" = original-name naming). */
  citekey?: string | null;
  /** The attachment's 0-based position in the list (ordinals `-2`, `-3`… past the first). */
  ordinal?: number;
  /** Slug fallback base when the original name is empty (the asset node's title slug). */
  fallbackSlug?: string;
}): string {
  const ext = assetFileExtension(options.originalName, options.mimeType);
  const citekey = safeFileText(options.citekey ?? "");
  if (citekey !== "") {
    const ordinal = options.ordinal ?? 0;
    return `${ordinal > 0 ? `${citekey}-${ordinal + 1}` : citekey}.${ext}`;
  }
  const original = safeFileText(options.originalName);
  if (original !== "") return original;
  const slug = safeFileText(options.fallbackSlug ?? "");
  return `${slug.length > 0 ? `${slug}-` : ""}${options.hash.slice(0, 8)}.${ext}`;
}
