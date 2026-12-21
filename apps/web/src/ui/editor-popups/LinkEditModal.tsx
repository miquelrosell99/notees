/**
 * LinkEditModal — modal for editing inline NODE links.
 *
 * The modal is for node links ONLY. The target section hosts ONE kit
 * SelectTrigger whose anchored NodeSelector dropdown (portaled below the
 * trigger) picks the target — click opens the dropdown, a pick replaces the
 * selection in place. The picker renders its Main/Blocks scope tabs (the
 * page-vs-block choice is the TABS' job — the modal carries no mode toggle),
 * opening on the tab matching the current target's role. The Display Label
 * field sets an optional per-link `customLabel` override (empty = resolve
 * the target's name). Verb mode edits a typed_link mark: the verb field
 * live-matches the workspace's property schemas (an exact name hit saves
 * bound to the existing schema; an unknown name offers "Create property
 * '…' and bind") plus the optional locator. External links are NOT edited
 * here: they navigate in read mode, are authored directly by the slash
 * "Add URL" command (which writes a markdown [href](href) text token at the
 * caret), and carry labels through markdown [label](url) pasting. When
 * the mention's target id resolves to no node, the target section offers
 * the "create page with this id" heal (the caller-id create path — the
 * mention heals in place, no retarget write). Enter inside the modal saves
 * (capture phase, so it beats button activation); the anchored picker owns
 * Enter/Escape for its rows. Esc/backdrop close ride the kit Modal's
 * overlay stack.
 *
 * The shell composes the kit primitives (Modal for the backdrop/card/
 * header/footer + Esc handling, Button for every action) — all chrome comes
 * from components/ui/, and LinkEditModal.css carries only the namespaced
 * `link-edit-modal__*` field styles.
 *
 * LinkEditModalHost (below) renders the modal at the page level and exposes
 * an opener through context: the block editor's node-link context menu and
 * typed-link verb flow land here.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { uuidv7 } from "uuidv7";


import { withCandidateSpans } from "@/editor/capture.js";
import type { WorkerClient } from "@/core/worker-client.js";
import type { ClientNode, WorkspaceClient } from "@/core/workspace-client/index.js";

import { titleOf } from "../dateDisplay.js";
import { rendersAsInlineBlockOf } from "../renderStateLabel.js";
import { NodeSelector } from "../../features/pickers/NodeSelector.js";
import { requestPropertyCreate } from "../../features/metadata/PropertyCreateHost.js";
import { Button, Checkbox, Modal, SelectTrigger } from "../../components/ui/kit/index.js";
import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import "./LinkEditModal.css";

export type LinkMode = "node" | "block" | "verb";

export interface LinkEditResult {
  /** Link mode — node, block, or verb. */
  mode: LinkMode;
  /**
   * Node/block modes: the newly picked target id — null when the user did
   * not pick (a label-only edit of the current link).
   */
  nodeId?: string | null;
  /**
   * Verb mode (PG1): the mark's new verb — a free string or the bound
   * `{ propertySchemaId }` shape the create-and-bind row produces.
   */
  verb?: string | { propertySchemaId: string } | undefined;
  /** Verb mode: the mark's locator (empty string clears it). */
  locator?: string | undefined;
  /**
   * Verb mode — target resolution (SCHEMA.md, decided): the
   * confirmed candidate. The host lowers it to an ordinary property write
   * over the bound verb schema; the mark itself is never rewritten.
   */
  resolvedTargetId?: string | undefined;
  /** Custom label (null to clear). */
  label: string | null;
  /**
   * Node/block modes: the link's manual embedding flag — true writes `isEmbedded` on the mention token, false/omitted
   * leaves an ordinary inline link.
   */
  embedded?: boolean | undefined;
}

/** Minimal schema shape the verb row matches against (PG1). */
interface VerbSchemaOption {
  id: string;
  name: string;
}

interface LinkEditModalProps {
  /** Whether the modal is open. */
  isOpen: boolean;
  /** Workspace client driving the anchored target picker. */
  client: WorkspaceClient | WorkerClient;
  /** Current link target (node/block modes) — pre-fills the destination line. */
  currentNodeId?: string | null | undefined;
  /** Node id the picker must not offer (the block being edited). */
  excludeNodeId?: string | undefined;
  /** Current custom label (from the AST token's text). */
  currentLabel?: string | null;
  /** Node/block modes: the link's current embedding flag (default false). */
  currentEmbedded?: boolean | undefined;
  /** Verb mode (PG1): the mark's current verb (schema name for bound verbs). */
  currentVerb?: string | undefined;
  /** Verb mode (PG1): the mark's current locator. */
  currentLocator?: string | undefined;
  /** Verb mode: the mark's recorded candidateSpans, in their recorded
   *  nearest-first order (the order IS the scoring — never re-ranked). */
  currentCandidates?: readonly string[] | undefined;
  /** Modal title — defaults to "Edit Link". */
  title?: string;
  /** Override the initial link mode (default: node). */
  initialMode?: LinkMode;
  /** Called when saving changes. */
  onSave: (result: LinkEditResult) => void;
  /** Called when closing without saving. */
  onClose: () => void;
}

export function LinkEditModal({
  isOpen,
  client,
  currentNodeId,
  excludeNodeId,
  currentLabel,
  currentVerb,
  currentLocator,
  currentCandidates,
  title = "Edit Link",
  initialMode = "node",
  currentEmbedded = false,
  onSave,
  onClose,
}: LinkEditModalProps) {
  const [linkMode, setLinkMode] = useState<LinkMode>(initialMode);
  /** Node/block modes: the link's manual embedding flag (default false —
   * an ordinary inline link; embedding is the user's per-link choice). */
  const [embedded, setEmbedded] = useState(currentEmbedded);
  const [label, setLabel] = useState(currentLabel ?? "");
  /** Verb mode (PG1): the mark's verb + optional locator. */
  const [verb, setVerb] = useState("");
  const [verbLocator, setVerbLocator] = useState("");
  const [verbError, setVerbError] = useState<string | null>(null);
  /** Newly picked destination (node/block modes); null = keep the current target. */
  const [pickedNode, setPickedNode] = useState<ClientNode | null>(null);
  /** The anchored target picker dropdown (node/block modes). */
  const [targetPickerOpen, setTargetPickerOpen] = useState(false);
  const targetTriggerRef = useRef<HTMLDivElement>(null);
  /** Verb mode: the "choose another node" resolution picker. */
  const [resolvePickerOpen, setResolvePickerOpen] = useState(false);
  const resolveTriggerRef = useRef<HTMLDivElement>(null);
  const verbInputRef = useRef<HTMLInputElement>(null);

  /**
   * Broken-link heal: the mention's target id resolves to no node —
   * offer creating the page AT that id (the caller-id create path), so the
   * mention heals in place instead of being retargeted.
   */
  const brokenTargetId =
    currentNodeId != null &&
    currentNodeId !== "" &&
    client.getNode(currentNodeId) === undefined
      ? currentNodeId
      : null;
  const createBrokenTarget = () => {
    if (brokenTargetId === null) return;
    void client
      .createObject({ id: brokenTargetId, isEmbedded: false })
      .catch((error: unknown) => {
        console.warn("[link-edit] create-with-uuid failed:", error);
        notificationStore.error("Couldn't create the page", "The id may already be taken.");
      });
    // The modal closes; the mention token keeps its targetNodeId and now
    // resolves — no retarget write needed.
    onClose();
  };

  useEffect(() => {
    if (isOpen) {
      setLinkMode(initialMode);
      setLabel(currentLabel ?? "");
      setPickedNode(null);
      setTargetPickerOpen(false);
      setVerb(currentVerb ?? "");
      setVerbLocator(currentLocator ?? "");
      setVerbError(null);
      setResolvePickerOpen(false);
    }
  }, [isOpen, currentLabel, initialMode, currentVerb, currentLocator]);

  useEffect(() => {
    if (isOpen && linkMode === "verb") {
      verbInputRef.current?.focus();
    }
  }, [isOpen, linkMode]);

  // PG1 schema-at-capture: live-match the verb field against the workspace's
  // property schemas — an exact (case-insensitive) name hit binds to the
  // existing schema; a miss offers "Create property '…' and bind" (the same
  // row shape as the broken-link create flow below).
  const verbTrimmed = verb.trim();
  const verbMatch =
    verbTrimmed === ""
      ? null
      : (client
          .listPropertySchemas()
          .find((schema) => schema.name.toLowerCase() === verbTrimmed.toLowerCase()) ?? null);

  const runCreateAndBind = () => {
    if (verbTrimmed === "" || verbMatch !== null) return;
    // creation opens the pre-creation modal
    // (no instant minimal create) — the typed verb carries in as the name,
    // object/multi pre-select. After the create lands, the typed-link mark
    // binds the new schema id (the same save the direct bind row produces).
    requestPropertyCreate({
      initialName: verbTrimmed,
      initialType: "object",
      initialMulti: true,
      onCreated: (schemaId) => {
        onSave({ mode: "verb", verb: { propertySchemaId: schemaId }, locator: verbLocator.trim(), label: null });
        onClose();
      },
    });
  };

  const handleSave = useCallback(() => {
    if (linkMode === "verb") {
      if (verbTrimmed === "") {
        onClose();
        return;
      }
      // An exact schema-name hit binds (the note under the field promises
      // it); a miss saves the free-text verb (the create-and-bind row is the
      // explicit bound path for new names).
      onSave({
        mode: "verb",
        verb: verbMatch !== null ? { propertySchemaId: verbMatch.id } : verbTrimmed,
        locator: verbLocator.trim(),
        label: null,
      });
      return;
    }
    const trimmedLabel = label.trim();
    onSave({
      mode: linkMode,
      nodeId: pickedNode?.id ?? null,
      label: trimmedLabel || null,
      embedded,
    });
  }, [linkMode, label, pickedNode, verbTrimmed, verbLocator, verbMatch, onSave, onClose]);

  // Escape + backdrop dismissal ride the kit Modal (the overlay stack).
  // Enter anywhere inside the modal = save (capture phase to beat button
  // activation).
  useEffect(() => {
    if (!isOpen) return;

    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.isComposing) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const target = e.target as HTMLElement;
      if (!target.closest(".link-edit-modal")) return;
      // The anchored node picker owns Enter (pick row) and Escape (close) —
      // it portals to the body, outside the modal subtree, but the guard
      // stays for either mounting; the broken-link heal row and the verb
      // create-and-bind row's buttons activate normally (click), they must
      // not fall into the save path.
      if (target.closest(".node-selector") || target.closest(".link-edit-modal__broken") || target.closest(".link-edit-modal__verb-bind") || target.closest(".link-edit-modal__resolve")) return;

      e.preventDefault();
      e.stopPropagation();
      handleSave();
    };

    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, [isOpen, handleSave]);

  if (!isOpen) return null;

  const footer = (
    <div className="link-edit-modal__footer">
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" onClick={handleSave}>
        Save
      </Button>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      className="link-edit-modal"
      footer={footer}
    >
      <div className="link-edit-modal__body" data-editor-companion>
            {/* Verb section (PG1): edit a typed-link mark's verb with the
                same schema binding + create-and-bind row as the capture
                popover. */}
            {linkMode === "verb" ? (
              <div className="link-edit-modal__section">
                <label className="link-edit-modal__label" htmlFor="link-verb-input">
                  Verb
                </label>
                <input
                  id="link-verb-input"
                  ref={verbInputRef}
                  type="text"
                  className="link-edit-modal__input"
                  placeholder="cites, contradicts…"
                  aria-label="Verb"
                  value={verb}
                  onChange={(e) => {
                    setVerb(e.target.value);
                    setVerbError(null);
                  }}
                  autoComplete="off"
                />
                <label className="link-edit-modal__label" htmlFor="link-verb-locator-input">
                  Locator (optional)
                </label>
                <input
                  id="link-verb-locator-input"
                  type="text"
                  className="link-edit-modal__input"
                  placeholder="p. 12"
                  aria-label="Locator"
                  value={verbLocator}
                  onChange={(e) => setVerbLocator(e.target.value)}
                  autoComplete="off"
                />
                {(verbMatch !== null || verbTrimmed !== "") && (
                  <div className="link-edit-modal__verb-bind">
                    {verbMatch !== null ? (
                      <span className="link-edit-modal__verb-bind-note">
                        Saves bound to the "{verbMatch.name}" property.
                      </span>
                    ) : (
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={runCreateAndBind}
                      >
                        Create property "{verbTrimmed}" and bind
                      </Button>
                    )}
                  </div>
                )}
                {verbError !== null && (
                  <div className="link-edit-modal__verb-bind-error" role="alert">
                    {verbError}
                  </div>
                )}
                {/* Target resolution (SCHEMA.md, decided 2026-12-02): the
                    recorded candidateSpans in their recorded nearest-first
                    order — never re-ranked, never auto-targeted. Confirming
                    lowers to an ordinary property write over the bound verb
                    schema; the mark stays targetless and its recorded
                    candidates never change. */}
                {verbMatch !== null ? (
                  <div className="link-edit-modal__resolve">
                    <span className="link-edit-modal__label">Target</span>
                    {currentCandidates !== undefined && currentCandidates.length > 0 ? (
                      <ul className="link-edit-modal__candidates">
                        {currentCandidates.map((candidateId) => {
                          const candidateNode = client.getNode(candidateId);
                          const missing = candidateNode === undefined;
                          const trashed = candidateNode !== undefined && !candidateNode.isActive;
                          const candidateName = missing
                            ? candidateId
                            : (titleOf(client, candidateId, { read: "fallback", empty: "untitled" }) ?? "Untitled");
                          return (
                            <li key={candidateId} className="link-edit-modal__candidate">
                              <span
                                className={
                                  missing
                                    ? "link-edit-modal__candidate-name link-edit-modal__candidate-name--broken"
                                    : "link-edit-modal__candidate-name"
                                }
                              >
                                {candidateName}
                                {missing ? " (missing)" : trashed ? " (trashed)" : ""}
                              </span>
                              <Button
                                variant="primary"
                                size="sm"
                                onClick={() =>
                                  onSave({
                                    mode: "verb",
                                    verb: { propertySchemaId: verbMatch.id },
                                    locator: verbLocator.trim(),
                                    label: null,
                                    resolvedTargetId: candidateId,
                                  })
                                }
                              >
                                Confirm
                              </Button>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <span className="link-edit-modal__hint">
                        No recorded candidates for this mark — choose a node explicitly.
                      </span>
                    )}
                    <div className="link-edit-modal__target" ref={resolveTriggerRef}>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setResolvePickerOpen((open) => !open)}
                      >
                        Choose another node…
                      </Button>
                    </div>
                    {resolvePickerOpen && resolveTriggerRef.current !== null && (
                      <NodeSelector
                        client={client}
                        anchorEl={resolveTriggerRef.current}
                        searchMode="all"
                        scopeTabs
                        excludeNodeId={excludeNodeId}
                        searchPlaceholder="Search nodes…"
                        onClose={() => setResolvePickerOpen(false)}
                        onAdd={(node) => {
                          setResolvePickerOpen(false);
                          onSave({
                            mode: "verb",
                            verb: { propertySchemaId: verbMatch.id },
                            locator: verbLocator.trim(),
                            label: null,
                            resolvedTargetId: node.id,
                          });
                        }}
                      />
                    )}
                    <span className="link-edit-modal__hint">
                      Confirming records the target as a "{verbMatch.name}" value on this
                      block — the mark itself stays a mark. Remove the value in the
                      properties panel to un-resolve.
                    </span>
                  </div>
                ) : verbTrimmed !== "" ? (
                  <span className="link-edit-modal__hint">
                    Bind the verb to a property to resolve its target.
                  </span>
                ) : null}
                <span className="link-edit-modal__hint">
                  Save keeps a free-text verb unless the property bind row is used.
                </span>
              </div>
            ) : (
            <>
            {/* Link target section — the page-vs-block choice lives in the
                anchored picker's Main/Blocks scope tabs (the standard
                NodeSelector surface), not in a modal-local toggle. */}
            <div className="link-edit-modal__section">
              <label className="link-edit-modal__label">
                Target
              </label>
                <>
                  {/* ONE target control: the kit SelectTrigger shows the
                      current selection; clicking it anchors the picker
                      dropdown (portaled), and a pick replaces the selection
                      in place. */}
                  <div className="link-edit-modal__target" ref={targetTriggerRef}>
                    <SelectTrigger
                      isOpen={targetPickerOpen}
                      onClick={() => setTargetPickerOpen((open) => !open)}
                      ariaLabel="Link target"
                    >
                      <span
                        className={
                          pickedNode === null &&
                          (currentNodeId === null || currentNodeId === undefined)
                            ? "select-trigger__placeholder"
                            : undefined
                        }
                      >
                        {pickedNode !== null
                          ? titleOf(client, pickedNode.id, { read: "fallback", empty: "untitled" }) ?? "Untitled"
                          : currentNodeId !== null && currentNodeId !== undefined
                            ? (titleOf(client, currentNodeId, { read: "fallback", empty: "untitled" }) ?? "Untitled")
                            : "No target selected"}
                      </span>
                    </SelectTrigger>
                  </div>
                  {brokenTargetId !== null && (
                    <div className="link-edit-modal__broken">
                      <span className="link-edit-modal__broken-text">
                        This page doesn't exist yet.
                      </span>
                      <Button variant="primary" size="sm" onClick={createBrokenTarget}>
                        Create page with this id
                      </Button>
                    </div>
                  )}
                  {targetPickerOpen && targetTriggerRef.current !== null && (
                    <NodeSelector
                      client={client}
                      anchorEl={targetTriggerRef.current}
                      searchMode="all"
                      scopeTabs
                      initialScope={linkMode === "block" ? "blocks" : "main"}
                      excludeNodeId={excludeNodeId}
                      searchPlaceholder="Search nodes…"
                      onClose={() => setTargetPickerOpen(false)}
                      onAdd={(node) => {
                        setPickedNode(node);
                        setTargetPickerOpen(false);
                      }}
                    />
                  )}
                </>
            </div>

            {/* Embed toggle — the manual per-link embedding choice: an embedded link whose block carries only
                the link presents the target's content in place; the default
                link stays an ordinary inline chip. */}
            <div className="link-edit-modal__section">
              <Checkbox
                checked={embedded}
                onChange={(checked) => setEmbedded(checked)}
                label="Embed this link"
              />
              <span className="link-edit-modal__hint">
                An embedded link whose block carries only the link shows the
                target's content in place; otherwise it stays an ordinary link.
              </span>
            </div>

            {/* Custom label section */}
            <div className="link-edit-modal__section">
              <label className="link-edit-modal__label" htmlFor="link-label-input">
                Display Label
              </label>
              <input
                id="link-label-input"
                type="text"
                className="link-edit-modal__input"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                autoComplete="off"
              />
              <span className="link-edit-modal__hint">
                Leave empty to use the node name
              </span>
            </div>
            </>
            )}
      </div>
    </Modal>
  );
}

export default LinkEditModal;

// ─── Host + opener context ──────────────────────────────────────────

/**
 * A request to edit a link token on a block — node links only: external links are never edited here.
 *
 * - `node` — a mention token: retarget it and/or set an optional custom
 *   label (`customLabel`). `tokenIndex` identifies the token.
 * - `verb` — a typed_link mark (PG1): edit the verb (free string or
 *   schema-bound via the create-and-bind row) and the optional locator. The
 *   marked word (`text`) is untouched.
 */
export type LinkEditTarget =
  | {
      kind: "node";
      blockId: string;
      /** Index of the mention token inside contentAst. */
      tokenIndex: number;
      insertAt: null;
      /** Current target — pre-fills the destination line. */
      initialNodeId: string;
      initialLabel: string;
      /** Current embedding flag (default false). */
      initialEmbedded: boolean;
    }
  | {
      kind: "verb";
      blockId: string;
      /** Index of the typed_link token inside contentAst. */
      tokenIndex: number;
      insertAt: null;
      /** Current verb (schema name when the mark is bound). */
      initialVerb: string;
      /** Current locator ("" when absent). */
      initialLocator: string;
    };

export type LinkEditModalOpener = (target: LinkEditTarget) => void;

const LinkEditModalContext = createContext<LinkEditModalOpener>(() => {});

/** Opens the page-level LinkEditModal (no-op without a host). */
export function useLinkEditModalOpener(): LinkEditModalOpener {
  return useContext(LinkEditModalContext);
}

/**
 * Rewrite the mention token a modal save produced. A picked node retargets
 * the link (fresh `linkId` — the analytics join key follows the destination);
 * a null nodeId keeps the target and applies the label change only. A set
 * label becomes `customLabel` (the only text a mention stores); a cleared
 * label resolves the target's current display name instead.
 */
function writeNodeLink(
  client: WorkspaceClient | WorkerClient,
  target: LinkEditTarget & { kind: "node" },
  nodeId: string | null,
  label: string | null,
  embedded: boolean,
): void {
  const node = client.getNode(target.blockId);
  if (node === undefined) return;
  const existing = node.contentAst[target.tokenIndex];
  if (
    typeof existing !== "object" ||
    existing === null ||
    (existing as { type?: unknown }).type !== "mention"
  ) {
    return;
  }
  const current = existing as {
    targetNodeId: string;
    customLabel?: string;
    linkId?: string;
    isEmbedded?: boolean;
  };
  const targetNodeId = nodeId ?? current.targetNodeId;
  const token: Record<string, unknown> = { type: "mention", targetNodeId };
  if (label !== null && label !== "") token.customLabel = label;
  // The manual embedding flag (default false — the key rides only when set).
  if (embedded) token.isEmbedded = true;
  if (nodeId === null) {
    if (current.linkId !== undefined) token.linkId = current.linkId;
  } else {
    token.linkId = uuidv7();
  }
  const normalizedCurrent = { ...current };
  if (normalizedCurrent.isEmbedded !== true) delete normalizedCurrent.isEmbedded;
  if (JSON.stringify(token) !== JSON.stringify(normalizedCurrent)) {
    const next = withCandidateSpans(
      node.contentAst.map((t, i) => (i === target.tokenIndex ? token : t)),
    ) as typeof node.contentAst;
    void client.updateObject(target.blockId, { contentAst: next });
  }
}

/**
 * Rewrite the typed_link mark a modal save produced (PG1). The marked word
 * rides through untouched; the verb becomes the free string or the bound
 * `{ propertySchemaId }` shape, and the locator metadata updates (absent =
 * cleared). Other metadata (candidateSpans) survives.
 */
function writeVerbLink(
  client: WorkspaceClient | WorkerClient,
  target: LinkEditTarget & { kind: "verb" },
  verb: string | { propertySchemaId: string },
  locator: string,
): void {
  const node = client.getNode(target.blockId);
  if (node === undefined) return;
  const existing = node.contentAst[target.tokenIndex];
  if (typeof existing !== "object" || existing === null || (existing as { type?: unknown }).type !== "text") {
    return;
  }
  const current = existing as { text?: unknown; marks?: Array<string | Record<string, unknown>> };
  if (typeof current.text !== "string" || !Array.isArray(current.marks)) return;
  const verbIndex = current.marks.findIndex((m) => typeof m === "object" && m !== null && m.type === "verb");
  if (verbIndex === -1) return;
  const prevMark = current.marks[verbIndex] as { metadata?: Record<string, unknown> };
  const metadata: Record<string, unknown> = { ...(prevMark.metadata ?? {}) };
  if (locator !== "") metadata.locator = locator;
  else delete metadata.locator;
  const nextVerb = {
    type: "verb",
    verb,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
  const marks = current.marks.map((m, i) => (i === verbIndex ? nextVerb : m));
  const token = { ...existing, marks } as (typeof node.contentAst)[number];
  const next = node.contentAst.map((t, i) => (i === target.tokenIndex ? token : t));
  void client.updateObject(target.blockId, { contentAst: next });
}

/** Read the verb mark's recorded candidateSpans on the text token (ordered, deduped). */
function candidatesOf(
  client: WorkspaceClient | WorkerClient,
  target: LinkEditTarget & { kind: "verb" },
): readonly string[] {
  const token = client.getNode(target.blockId)?.contentAst[target.tokenIndex];
  if (typeof token !== "object" || token === null || (token as { type?: unknown }).type !== "text") return [];
  const marks = (token as { marks?: unknown }).marks;
  if (!Array.isArray(marks)) return [];
  const verbMark = marks.find((m): m is { metadata?: { candidateSpans?: unknown } } => typeof m === "object" && m !== null && (m as { type?: unknown }).type === "verb");
  if (!Array.isArray(verbMark?.metadata?.candidateSpans)) return [];
  return verbMark.metadata.candidateSpans.filter((id): id is string => typeof id === "string");
}

/**
 * Lower a confirmed resolution to an ordinary property write (SCHEMA.md,
 * decided): the confirmed target becomes a value of the bound
 * verb schema on the mark's owning block. The mark itself is never
 * rewritten — its recorded candidateSpans stay exactly as captured. A
 * target the block already carries for the schema is an honest no-op.
 * Multi schemas append at the next free idx (the panel's convention);
 * single-value schemas replace slot 0.
 */
function resolveTypedLinkTarget(
  client: WorkspaceClient | WorkerClient,
  blockId: string,
  propertySchemaId: string,
  targetNodeId: string,
): void {
  const schema = client.listPropertySchemas().find((s) => s.id === propertySchemaId);
  if (schema === undefined) return;
  const rows = client
    .getEffectiveProperties(blockId)
    .filter((row) => row.propertySchemaId === propertySchemaId && row.source === "authored");
  const already = rows.some((row) => {
    const value = row.value;
    return (
      typeof value === "object" &&
      value !== null &&
      (value as { nodeId?: unknown }).nodeId === targetNodeId
    );
  });
  if (already) {
    notificationStore.info("Already recorded", "This block already carries that target for the verb.");
    return;
  }
  const nextIdx =
    schema.multi && rows.length > 0 ? Math.max(...rows.map((row) => row.idx)) + 1 : 0;
  void client.setProperty(blockId, propertySchemaId, { nodeId: targetNodeId }, nextIdx);
}

/** Renders the modal at the page level; children open it via context. */
export function LinkEditModalHost({
  client,
  children,
}: {
  client: WorkspaceClient | WorkerClient;
  children: ReactNode;
}) {
  const [target, setTarget] = useState<LinkEditTarget | null>(null);

  const open = useCallback<LinkEditModalOpener>((t) => setTarget(t), []);
  const close = useCallback(() => setTarget(null), []);

  const handleSave = useCallback(
    (result: LinkEditResult) => {
      if (target === null) return;
      if (target.kind === "verb") {
        if (result.resolvedTargetId !== undefined && result.verb !== undefined && typeof result.verb === "object") {
          // Target resolution: an ordinary property write — the mark and
          // its recorded candidates are never touched.
          resolveTypedLinkTarget(client, target.blockId, result.verb.propertySchemaId, result.resolvedTargetId);
        } else if (result.verb !== undefined) {
          writeVerbLink(client, target, result.verb, result.locator ?? "");
        }
      } else {
        writeNodeLink(client, target, result.nodeId ?? null, result.label, result.embedded === true);
      }
      setTarget(null);
    },
    [client, target],
  );

  return (
    <LinkEditModalContext.Provider value={open}>
      {children}
      {target !== null && (
        <LinkEditModal
          isOpen
          client={client}
          currentNodeId={target.kind === "node" ? target.initialNodeId : null}
          currentVerb={target.kind === "verb" ? target.initialVerb : undefined}
          currentLocator={target.kind === "verb" ? target.initialLocator : undefined}
          currentCandidates={target.kind === "verb" ? candidatesOf(client, target) : undefined}
          excludeNodeId={target.blockId}
          currentLabel={target.kind === "node" ? target.initialLabel : null}
          currentEmbedded={target.kind === "node" ? target.initialEmbedded : false}
          title={target.kind === "verb" ? "Edit Link Verb" : "Edit Link"}
          initialMode={
            target.kind === "verb"
              ? "verb"
              : (() => {
                  const targetNode = client.getNode(target.initialNodeId);
                  return targetNode !== undefined && rendersAsInlineBlockOf(client, targetNode)
                    ? "block"
                    : "node";
                })()
          }
          onSave={handleSave}
          onClose={close}
        />
      )}
    </LinkEditModalContext.Provider>
  );
}
