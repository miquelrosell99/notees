/**
 * ExportPageModal — export one node or a batch of nodes
 * (modelling decision 3: the Capacities structure, composed from kit
 * primitives only).
 *
 * Format cards come from the web-side registry (registerExportFormats),
 * which delegates to @notees/export's package catalog: available formats
 * render as selectable cards, unavailable ones as disabled cards carrying
 * the registry's reason — never stub-message tabs. The collapsible Options
 * section renders the selected format's registry option specs as checkbox
 * rows (defaults from the package catalog), including the modal's own
 * "Include child pages" subtree toggle for markdown.
 *
 * The preview and the markdown export run through the local export engine
 * (exportSubtree): a single node downloads one concatenated Markdown file; a
 * batch collects every node's subtree bundle into ONE zip (slug filenames +
 * `notees-manifest.json`, the E5 server-zip conventions). The markdown
 * registry's "Include asset files" option (E7) scans the exported subtrees
 * for asset_ref tokens, fetches the bytes concurrency-limited, and switches
 * delivery to the same zip shape — single node included — with the refs
 * rewritten to relative `assets/` paths.
 *
 * Format routing (task W): the other available cards (html/latex/docx) no
 * longer download markdown bytes under a foreign extension — the Export
 * button dispatches on the selected card and delivers that format's own
 * bytes (single node) or one zip of per-root rendered files (batch).
 *
 * The live preview is the selected card's OWN plaintext projection
 * (exportSubtreeTextPreview) for every text-serializable format
 * (markdown/html/latex, the JSON archive, BibTeX, CSL JSON) — the textarea
 * doubles as the Copy source, so what you see is exactly what downloads.
 * PDF keeps its blob-URL iframe; docx (a binary OOXML package) shows a
 * short static note.
 *
 * JSON archive: the registry's sixth card — a node-set format
 * (verbatim contentAst/classIds/properties/child ids/edges in the
 * versioned notees-json-archive envelope), delivered as ONE document for
 * the whole selection (batch included — no per-root zip).
 *
 * Bibliography (source-library slices 3–6 task 2): the BibTeX and CSL JSON
 * cards — also node-set formats, projected from the selected subtree's
 * nodes through the package's nodeToCsl (the dual-track read contract:
 * `authors` rows first, `linkedAuthors` agent derivation when empty).
 * Like the archive, each delivers ONE document for the whole selection —
 * a .bib of `@entry` blocks or the CSL-JSON item array — with only the
 * "Include child pages" subtree option.
 *
 * PDF: the card is web-available with `delivery: "client-pdf"` —
 * the package serializer stays a throwing skeleton while the web client
 * renders PDFs through the lazily imported ui/export-pdf engine (react-pdf,
 * the OFL Gentium bundle, and the layout themes live in that async chunk;
 * the modal only ever `await import()`s it, on the first PDF export or
 * preview). Selecting PDF surfaces two extra rows inside the collapsible
 * Options section, alongside the checkbox rows (one settings surface, no
 * separate chrome): a kit Radio group for the layout (Notes/Essay/Academic,
 * modelling decision 2) and a kit Dropdown for the A4/Letter page size. The
 * preview pane
 * renders the PDF into a blob URL iframe, and Export downloads
 * `<slug>-<YYYYMMDDHHmm>.pdf` (a batch zips one PDF per root, the task-W
 * convention; the local timestamp keeps repeated exports from overwriting
 * each other).
 */
import { useState, useCallback, useEffect, useMemo } from "react";
import type { ExportOptions } from "@notees/export/options";

import { useCopiedState } from "../modals/useCopiedState.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import { copyToClipboard } from "../modals/clipboard.js";
import { Button } from "../../components/ui/kit/Button.js";
import { Card } from "../../components/ui/kit/Card.js";
import { Checkbox } from "../../components/ui/kit/Checkbox.js";
import { Radio, RadioGroup } from "../../components/ui/kit/Radio.js";
import { Dropdown } from "../../components/ui/kit/Dropdown.js";
import { Spinner } from "../../components/ui/kit/Spinner.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { downloadBlob } from "../modals/download.js";
import {
  exportSubtreeBundle,
  exportSubtreeFile,
  exportSubtreeBatchFile,
  exportSubtreeJsonArchive,
  exportSubtreeBibliography,
  exportSubtreeTextPreview,
  exportZipFileName,
  freshSubtreeSurface,
  zipExportBundle,
  collectSubtreeAssetRefIds,
  fetchSubtreeAssets,
  type ExportClient,
} from "./exportSubtree.js";
import {
  availableExportFormats,
  defaultOptionValues,
  getExportFormat,
  getRegisteredExportFormats,
  INCLUDE_CHILD_PAGES_KEY,
  webSelectOption,
  type WebExportFormatDefinition,
  type WebExportFormatId,
} from "./registerExportFormats.js";
import "./ExportPageModal.css";

type PdfLayout = NonNullable<ExportOptions["layout"]>;
type PdfPageFormat = NonNullable<ExportOptions["pageFormat"]>;

/** Layout card icons (MDI, keyed by the registry's layout option values). */
const LAYOUT_ICONS: Record<PdfLayout, string> = {
  notes: "notebook-outline",
  essay: "text-long",
  academic: "school-outline",
};

export interface ExportPageModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** The workspace data surface the export reads from. */
  client: ExportClient;
  /** Single node UUID */
  nodeUuid?: string;
  /** Multiple node UUIDs for batch export */
  nodeUuids?: string[];
  /** Optional node name for the modal title */
  nodeName?: string;
  /** Optional node names for batch export */
  nodeNames?: string[];
}

/** The first available format — markdown today; the registry decides. */
function firstAvailableFormat(): WebExportFormatDefinition {
  const first = availableExportFormats()[0];
  if (first === undefined) {
    throw new Error("ExportPageModal: the export registry has no available format");
  }
  return first;
}

export function ExportPageModal({ isOpen, onClose, client, nodeUuid, nodeUuids, nodeName }: ExportPageModalProps) {
  const formats = useMemo(() => getRegisteredExportFormats(), []);
  const [formatId, setFormatId] = useState<WebExportFormatId>(() => firstAvailableFormat().id);
  const [optionValues, setOptionValues] = useState<Record<string, boolean>>(() =>
    defaultOptionValues(firstAvailableFormat()),
  );
  const [optionsOpen, setOptionsOpen] = useState(true);

  // PDF-only selects (P1) — defaults from the package catalog's select
  // specs (layout is also gated to docx/html/latex, but only PDF renders
  // the dedicated cards today).
  const layoutSpec = useMemo(() => webSelectOption("pdf", "layout"), []);
  const pageFormatSpec = useMemo(() => webSelectOption("pdf", "pageFormat"), []);
  const [layout, setLayout] = useState<PdfLayout>(
    () => (layoutSpec?.defaultValue as PdfLayout | undefined) ?? "notes",
  );
  const [pageFormat, setPageFormat] = useState<PdfPageFormat>(
    () => (pageFormatSpec?.defaultValue as PdfPageFormat | undefined) ?? "a4",
  );

  const [previewContent, setPreviewContent] = useState<string>("");
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, triggerCopy] = useCopiedState();
  const [exporting, setExporting] = useState(false);

  const effectiveNodeUuids = useMemo(() => {
    if (nodeUuids && nodeUuids.length > 0) return nodeUuids;
    if (nodeUuid) return [nodeUuid];
    return [];
  }, [nodeUuid, nodeUuids]);

  const isBatch = effectiveNodeUuids.length > 1;

  // formatId only ever holds a registry id (initialized from the registry,
  // set from clickable cards), but the registry is the authority.
  const format = getExportFormat(formatId);

  const includeChildPages = optionValues[INCLUDE_CHILD_PAGES_KEY] ?? true;
  const includeEmbedded = optionValues["includeEmbedded"] ?? false;
  const hideEmptyProperties = optionValues["hideEmptyProperties"] ?? true;
  const showTypeLabels = optionValues["showTypeLabels"] ?? false;

  /**
   * Engine options the checkbox rows reach (single-node and batch paths).
   * The child outline is UNCONDITIONAL: child blocks are
   * part of the content — they ride recursively in every export, with main
   * nodes excluded from the block zone by the engine's childrenOf contract
   * (they are child pages: files / the PDF end list). The retired
   * "Include child outline" toggle only ever hid the content's own children
   * and made no sense.
   */
  const engineOptions = useMemo(
    () => ({ includeChildPages, includeEmbedded, includeOutline: true, hideEmptyProperties, showTypeLabels }),
    [includeChildPages, includeEmbedded, hideEmptyProperties, showTypeLabels],
  );

  /**
   * Recompute the preview whenever the options change. The export engine is
   * synchronous and local ONCE its read surface is at hand; the debounce
   * keeps rapid setting changes from re-rendering the world per keystroke.
   * The surface itself is gathered fresh per run (freshSubtreeSurface — the
   * *Fresh client reads), so a folded or off-screen subtree renders in the
   * preview exactly like a rendered one, and no client-notification re-run
   * is needed: the render-cache race the dataVersion bump used to paper over
   * cannot happen when the composition never reads the cache. The preview is
   * the selected card's own plaintext projection (exportSubtreeTextPreview)
   * for every text-serializable format; pdf rides its own iframe effect
   * below and docx shows the static note.
   */
  useEffect(() => {
    if (!isOpen || effectiveNodeUuids.length === 0) {
      return;
    }
    if (format === undefined || format.preview !== "text") {
      setPreviewContent("");
      setLoading(false);
      return;
    }

    let cancelled = false;
    const debounceTimer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      void (async () => {
        try {
          const surface = await freshSubtreeSurface(client, effectiveNodeUuids);
          if (!cancelled) {
            setPreviewContent(
              exportSubtreeTextPreview(surface, effectiveNodeUuids, formatId, engineOptions),
            );
          }
        } catch (e: unknown) {
          if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load preview");
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(debounceTimer);
    };
  }, [isOpen, effectiveNodeUuids, engineOptions, client, formatId, format]);

  /** The PDF engine's bag — the checkbox options + the two PDF-only selects. */
  const pdfEngineOptions = useMemo(
    () => ({ ...engineOptions, layout, pageFormat }),
    [engineOptions, layout, pageFormat],
  );

  // PDF preview (P1): render the selected subtree to a blob and show it in
  // an iframe. The engine module is lazily imported (the first import pays
  // the react-pdf + font cost — exactly the code-split boundary); failures
  // fall back to the static note instead of surfacing an error, since the
  // Export button itself reports real render errors. The engine reads the
  // same fresh surface as every other format (folded subtrees included).
  useEffect(() => {
    if (!isOpen || formatId !== "pdf" || effectiveNodeUuids.length !== 1) {
      setPdfPreviewUrl(null);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    const debounceTimer = window.setTimeout(() => {
      void (async () => {
        try {
          const pdfModule = await import("@/ui/export-pdf/renderPdf.js");
          const surface = await freshSubtreeSurface(client, effectiveNodeUuids);
          const pdfClient = {
            ...surface,
            getAssetDataUrl: (refId: string) => client.getAssetDataUrl(refId),
          };
          const { blob } = await pdfModule.renderSubtreePdf(
            pdfClient,
            effectiveNodeUuids[0]!,
            pdfEngineOptions,
          );
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          setPdfPreviewUrl(objectUrl);
        } catch {
          if (!cancelled) setPdfPreviewUrl(null);
        }
      })();
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(debounceTimer);
      if (objectUrl !== null && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [isOpen, effectiveNodeUuids, client, formatId, pdfEngineOptions]);

  const handleSelectFormat = useCallback((id: WebExportFormatId) => {
    const def = getExportFormat(id);
    if (def === undefined || def.availability.status !== "available") return;
    setFormatId(id);
    setOptionValues(defaultOptionValues(def));
  }, []);

  const handleCopy = useCallback(() => {
    if (!previewContent) return;
    copyToClipboard(previewContent).then(() => {
      triggerCopy();
    });
  }, [previewContent, triggerCopy]);

  const handleExport = useCallback(async () => {
    if (format === undefined || effectiveNodeUuids.length === 0) return;
    setExporting(true);
    setError(null);
    try {
      // Every subtree read below rides ONE fresh surface (the *Fresh client
      // reads) — the same contract as the clipboard copy: the render cache
      // would answer cold keys empty and drop folded/off-screen descendants.
      // Only the asset-byte fetches still reach the client itself
      // (fetchSubtreeAssets/getAssetDataUrl are uncached REST reads).
      const surface = await freshSubtreeSurface(client, effectiveNodeUuids);
      const pdfClient = {
        ...surface,
        getAssetDataUrl: (refId: string) => client.getAssetDataUrl(refId),
      };
      if (format.id === "pdf") {
        // Client-side PDF (P1): the lazy boundary — the pdf module,
        // react-pdf, and the font bundle load on this first import and
        // stay out of the main chunk.
        const pdfModule = await import("@/ui/export-pdf/renderPdf.js");
        const exported = isBatch
          ? await pdfModule.renderSubtreePdfBatch(pdfClient, effectiveNodeUuids, pdfEngineOptions)
          : await pdfModule.renderSubtreePdf(pdfClient, effectiveNodeUuids[0]!, pdfEngineOptions);
        downloadBlob(exported.blob, exported.filename);
        return;
      }
      if (format.id === "json") {
        // JSON archive: ONE notees-json-archive document over the
        // whole selection (batch included — no per-root zip), verbatim
        // node payloads with contentAst/classIds/properties/child ids/edges.
        const exported = exportSubtreeJsonArchive(surface, effectiveNodeUuids, {
          includeChildPages,
        });
        downloadBlob(exported.blob, exported.filename);
        return;
      }
      if (format.id === "bib" || format.id === "csl-json") {
        // Bibliography: ONE document over the whole selection (the archive
        // convention) — the selected subtree's nodes projected through the
        // package's nodeToCsl, serialized as .bib or the CSL-JSON array.
        const exported = exportSubtreeBibliography(surface, effectiveNodeUuids, {
          format: format.id,
          includeChildPages,
        });
        downloadBlob(exported.blob, exported.filename);
        return;
      }
      // Include asset files is a markdown-bundle delivery toggle (E7): it
      // only renders on the markdown card, and only markdown's serializers
      // have an asset-bytes path — the other formats ignore it (assets stay
      // placeholder refs), so the guard is per format here.
      const includeAssets = format.id === "markdown" && (optionValues["includeAssets"] ?? false);
      if (isBatch && format.id !== "markdown") {
        // Batch delivery for html/latex/docx (task W): ONE zip carrying each
        // root's rendered file. Markdown's batch stays the E3/E7 bundle zip.
        const exported = await exportSubtreeBatchFile(surface, effectiveNodeUuids, {
          format: format.id,
          ...engineOptions,
        });
        downloadBlob(exported.blob, exported.filename);
      } else if (isBatch || includeAssets) {
        // Zip delivery for batches (E3) and whenever asset bytes are included
        // (E7 — a single node with assets becomes a zip too); otherwise one
        // concatenated .md per the single-file convention.
        const assetFiles = includeAssets
          ? await fetchSubtreeAssets(
              client,
              collectSubtreeAssetRefIds(surface, effectiveNodeUuids, includeChildPages),
            )
          : undefined;
        const bundle = exportSubtreeBundle(surface, effectiveNodeUuids, {
          ...engineOptions,
          filenamePolicy: "slug",
          whiteboardMode: "sidecar",
          ...(assetFiles !== undefined
            ? { assetPath: (assetId: string) => assetFiles.get(assetId)?.path }
            : {}),
        });
        const blob = new Blob([zipExportBundle(bundle, assetFiles)], { type: "application/zip" });
        downloadBlob(blob, exportZipFileName(surface, effectiveNodeUuids[0]!));
      } else {
        // Format-routed single-file delivery (task W): the selected card's
        // own bytes — markdown keeps the historical concatenated document.
        const exported = await exportSubtreeFile(surface, effectiveNodeUuids[0]!, {
          format: format.id,
          ...engineOptions,
        });
        downloadBlob(exported.blob, exported.filename);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Export failed");
    } finally {
      setExporting(false);
    }
  }, [format, isBatch, client, effectiveNodeUuids, engineOptions, pdfEngineOptions, optionValues, includeChildPages]);

  const title = useMemo(() => {
    if (isBatch) {
      return `Export ${effectiveNodeUuids.length} nodes`;
    }
    const plainName = nodeName ?? "";
    return plainName ? `Export: ${plainName}` : "Export";
  }, [isBatch, effectiveNodeUuids.length, nodeName]);

  if (format === undefined) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="lg"
      footer={
        <div className="export-modal__footer">
          <Button variant="ghost" onClick={onClose} disabled={exporting}>
            Cancel
          </Button>
          <Button
            variant="ghost"
            icon={copied ? "mdi mdi-check" : "mdi mdi-content-copy"}
            onClick={handleCopy}
            disabled={loading || !previewContent || exporting}
          >
            {copied ? "Copied!" : "Copy"}
          </Button>
          <Button
            variant="primary"
            icon="mdi mdi-download"
            onClick={handleExport}
            disabled={exporting || loading || effectiveNodeUuids.length === 0}
          >
            {exporting ? <Spinner size="sm" label="Exporting…" /> : "Export"}
          </Button>
        </div>
      }
    >
      <div className="export-modal__body">
        {/* Format cards — unavailable formats are disabled cards with the
            registry's reason, not stub-message tabs. */}
        <div className="export-modal__formats" role="radiogroup" aria-label="Export format">
          {formats.map((def) => {
            const availability = def.availability;
            const available = availability.status === "available";
            const selected = def.id === formatId;
            return (
              <Card
                key={def.id}
                role="radio"
                aria-checked={selected}
                aria-disabled={available ? undefined : true}
                tabIndex={available ? 0 : undefined}
                interactive={available}
                selected={available && selected}
                className="export-modal__format-card"
                onClick={available ? () => handleSelectFormat(def.id) : undefined}
                onKeyDown={
                  available
                    ? (event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          handleSelectFormat(def.id);
                        }
                      }
                    : undefined
                }
              >
                <Icon path={`mdi mdi-${def.icon}`} className="export-modal__format-card-icon" />
                <span className="export-modal__format-card-label">{def.label}</span>
                {available ? null : (
                  <span className="export-modal__format-card-reason">{availability.reason}</span>
                )}
              </Card>
            );
          })}
        </div>

        {/* Options — the selected format's registry option specs. */}
        <div className="export-modal__options">
          <Button
            variant="ghost"
            size="sm"
            icon={`mdi mdi-chevron-${optionsOpen ? "up" : "down"}`}
            iconPosition="right"
            onClick={() => setOptionsOpen((open) => !open)}
            aria-expanded={optionsOpen}
            aria-controls="export-modal__options-rows"
          >
            Options
          </Button>
          {optionsOpen && (
            <div className="export-modal__options-rows" id="export-modal__options-rows">
              {format.options.map((spec) => (
                <Checkbox
                  key={spec.key}
                  size="sm"
                  label={spec.label}
                  checked={optionValues[spec.key] ?? spec.defaultValue}
                  onChange={(checked) =>
                    setOptionValues((prev) => ({ ...prev, [spec.key]: checked }))
                  }
                />
              ))}
              {/* Layout + page size (pdf only) — the same Options surface
                  as the checkboxes; the kit Radio group replaces the old
                  layout-card row, the kit Dropdown the SelectionButton. */}
              {format.id === "pdf" && layoutSpec !== undefined && (
                <div className="export-modal__select-row">
                  <span className="export-modal__select-label" id="export-modal__layout-label">
                    Layout
                  </span>
                  <RadioGroup
                    className="export-modal__radio-group"
                    name="export-pdf-layout"
                    value={layout}
                    onValueChange={(value) => setLayout(value as PdfLayout)}
                    aria-labelledby="export-modal__layout-label"
                  >
                    {layoutSpec.choices.map((choice) => {
                      const value = choice.value as PdfLayout;
                      return (
                        <Radio
                          key={choice.value}
                          value={value}
                          size="sm"
                          label={
                            <span className="export-modal__radio-label">
                              <Icon path={`mdi mdi-${LAYOUT_ICONS[value] ?? "file-outline"}`} size={0.8} />
                              {choice.label}
                            </span>
                          }
                        />
                      );
                    })}
                  </RadioGroup>
                </div>
              )}
              {/* Page size (pdf only) — the same Options surface as the
                  checkboxes; the kit Dropdown replaces the old standalone
                  SelectionButton chrome. */}
              {format.id === "pdf" && pageFormatSpec !== undefined && (
                <div className="export-modal__select-row">
                  <span className="export-modal__select-label" id="export-modal__page-size-label">
                    Page size
                  </span>
                  <Dropdown
                    size="sm"
                    ariaLabel="Page size"
                    value={pageFormat}
                    onChange={(value) => setPageFormat((value as PdfPageFormat | null) ?? "a4")}
                    options={pageFormatSpec.choices.map((choice) => ({
                      value: choice.value,
                      label: choice.label,
                    }))}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Live preview — the selected card's own plaintext projection in a
            read-only textarea (markdown/html/latex/json/bib/csl-json); the
            Copy button rides the same string. PDF renders its blob URL in an
            iframe; docx (binary) gets the honest static note. */}
        <div className="export-modal__preview-wrap">
          {error && (
            <div className="export-modal__error" role="alert">
              {error}
            </div>
          )}
          {format.preview === "text" ? (
            <textarea
              className={`export-modal__preview${loading ? " export-modal__preview--loading" : ""}`}
              readOnly
              value={previewContent}
              spellCheck={false}
              aria-label={`${format.label.toLowerCase()} preview`}
            />
          ) : format.preview === "pdf" && pdfPreviewUrl !== null ? (
            <iframe
              title="pdf preview"
              src={pdfPreviewUrl}
              className="export-modal__pdf-preview"
            />
          ) : (
            <p className="export-modal__preview-note">
              Preview is available for the text formats (Markdown, HTML, LaTeX, JSON, BibTeX,
              CSL&nbsp;JSON) and PDF. The {format.label} export renders the whole subtree in the
              selected format — download it to view.
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}
