/**
 * BlockTextEditor — the editable mode of a block row: a contentEditable span
 * holding the block's prose (plain-text projection of its token stream; marks
 * render read-only via InlineTokens, SCHEMA.md grammar).
 *
 * Draft vs saved state: typing only mutates the DOM + a local draft ref —
 * never React state — so the caret is never clobbered by re-renders (the
 * naive client notification refreshes the tree on every apply). Saves are
 * debounced (~400 ms) and flushed on blur and unmount; a flush is skipped
 * when the draft equals the current prose (so touching a block whose
 * contentAst carries non-prose tokens — mentions, chips, marks on split runs
 * — never flattens it). Saves also refresh every typed_link mark's
 * candidateSpans (capture.ts: nearest mention targets, record-don't-resolve).
 *
 * Marks editing (edit-apply.ts / marks.ts): saves apply the draft
 * structurally, so untouched runs keep their marks and identity. Mark
 * commands (Ctrl/Cmd+B/I/Shift+X, the floating FloatingToolbar, or typing `**`
 * over a selection) read the DOM selection, map it to prose offsets, split
 * the covered runs, and write the new token array directly — the prose does
 * not change, so the debounced flush is not involved and cannot clobber the
 * marks. Edit mode stays plain-text visual by design (per-run DOM rendering
 * would break caret stability); marks render in read mode as today.
 *
 * Capture gestures (owner-refined; node-picker popups;
 * @-over-selection + link context menu):
 * - `@`  mention/link: the node picker popup (ported NodeSelector) opens
 *   anchored at the caret with its own search field — Main/Blocks scope tabs
 *   (document-chrome nodes incl. classes vs inline child blocks, Main first)
 *   scoping the search; picking inserts `{type: "mention", targetNodeId, text, linkId}`
 *   at the trigger; the create row links a new page named by the query (the
 *   create completes asynchronously — the picker may close while it runs;
 *   the completion splices the mention from the capture snapshot taken when
 *   the popup was open, so the mention still lands at the trigger); the
 *   typed-date row links the journal chain page ("Link to … page" /
 *   "Create … page"). Esc/click-outside keeps the trigger char as plain text
 *   and hands focus back to the block.
 * - `@` over a selection: the browser default (delete the selection, insert
 *   the sigil) is intercepted at a trigger boundary; the picker opens with the
 *   selected text as its search query, and the pick splices the mention over
 *   the never-deleted range. Ctrl/Cmd+Enter on a row picks WITH the query as
 *   a custom label (`customLabel`). Esc restores the original selection.
 * - Node-link context menu: right-clicking a mention (hit-tested via
 *   caretRangeFromPoint → prose offset → token span) opens the
 *   NodeLinkContextMenu: Open / Open in sidebar navigate; Edit link… opens
 *   the page-level LinkEditModal (retarget + optional custom label);
 *   Unlink replaces a mention with its visible text; a class chip's
 *   Remove from inline turns the chip into plain text and keeps the
 *   membership (the pill reappears), Remove class unassigns the class AND
 *   dissolves every inline class_link to it; Delete link drops the token
 *   wholesale.
 * - `#`  tag: the same popup over pages; picking assigns the tag to the node
 *   (first-class tag_ids OR-set add) and consumes the trigger; the create row
 *   creates + assigns the page.
 * - `+`  class: the same popup over classes only (no pages, no auto-create of
 *   pages — the create row makes a class); picking assigns it (OR-set add).
 *   Already-assigned classes ride the checkmark (hidden from the empty-query
 *   browse, resurfacing under a matching query): a plain pick REMOVES the
 *   class (the toggle — AND dissolves every inline class_link to it into
 *   plain text, the removal-dissolution ruling) and a Ctrl/Cmd pick
 *   SPLICES THE INLINE CLASS LINK — the `+` drops, a class_link token takes
 *   its place. The MEMBERSHIP is untouched by the convert: the classes
 *   pills are a derived view that hides inline-referenced classes (the
 *   link IS the marker), so no unassign is needed to keep one visible
 *   reference.
 * - `/`  slash commands: the ported TriggerPopup (inline mode) over the
 *   block-type actions the content grammar executes — Text (strip the
 *   trigger), Quote (wrap the block's inline tokens in a quote token),
 *   Task/checkbox (assign the task class, OR-set add), Line break (insert a
 *   hard_break token), Add URL (write a plain text token carrying markdown
 *   [href](href) at the trigger offset — the LinkEditModal is node-only; a
 *   URL-looking query becomes linked prose, anything else falls back to plain
 *   prose and markdown [label](url) pasting remains the label-carrying path),
 *   Query (insert a query token at the caret and open its structured
 *   builder below the row on exit), Date (typed date → mention of the daily
 *   page, chain ensured on demand; a bare /date or an unparseable
 *   remainder opens the calendar popup at the caret and the picked
 *   day links on commit), Template (flat unfiltered
 *   template list — the pick instantiates a fresh page through the clone
 *   engine and links it at the caret). No match + Enter falls back to plain
 *   prose (the query text stays).
 * - Verb on selection: FloatingToolbar → link button / Cmd+K opens the
 *   VerbPopover (free-string verb + optional locator); commit wraps the
 *   covered prose in a typed_link mark via spliceTokens. Schema-at-
 *   capture: the popover live-matches the verb against the
 *   workspace's property schemas — an exact name hit binds the mark to the
 *   existing schema (`verb: { propertySchemaId }`), a miss offers "Create
 *   property '…' and bind" (propertySchema.create typed object/multi, empty
 *   targetClassFilter). Right-clicking an existing typed-link word opens the
 *   LinkEditModal's verb field (same create-and-bind row).
 * All capture commits build on the current draft through applyTextEdit (so
 * unflushed typing is preserved), splice tokens through spliceTokens, then
 * write the result directly with client.updateObject and re-sync the DOM.
 *
 * Keyboard contract (docs/features/outliner.md):
 * - Enter mid-text → split at the caret: head stays, tail moves to a new
 *                  block right after — a SIBLING normally, the FIRST CHILD
 *                  when this block has children (the Roam rule: the children
 *                  stay with the head). A range selection is cut first; the
 *                  split lands at its start.
 * - Enter at start → new empty block BEFORE this one (object.create with
 *                  beforeId — the W1 wire extension).
 * - Enter at end/empty → sibling after; a block WITH CHILDREN takes the new
 *                  block as its FIRST child instead (beforeId against the
 *                  current first child).
 * - Shift+Enter  → allow the contentEditable newline; the flush stores it as
 *                  `hard_break` tokens (the only break token in the grammar).
 * - Backspace at start of text → merge into the previous block (previous
 *                  sibling, or the parent when an only child) past the
 *                  guard (same-parent childless / only-child-into-parent);
 *                  otherwise a no-op.
 * - Backspace on an empty block with children → promote the children into
 *                  the block's place, then delete it; empty without children
 *                  → delete the block and hand the caret to the previous
 *                  sibling (or the parent).
 * - Delete at end → merge a childless next sibling into this block; with NO
 *                  next sibling, an ONLY CHILD merges into this block (its
 *                  children move up into its place). Otherwise a no-op.
 * - Tab          → indent under the previous sibling (object.move, appended as
 *                  its last child). The caret hands back to the same block at
 *                  the same offset — the reparent remounts the row, so the
 *                  edit session is re-requested explicitly, EAGERLY (the
 *                  durable pending-edit intent survives the remount, no
 *                  round-trip wait); indenting never leaves edit mode.
 * - Shift+Tab    → outdent to the grandparent, placed right after the current
 *                  parent. The `treeEditMode` device setting (Settings →
 *                  Editor, default "logical") additionally drags subsequent
 *                  siblings under the outdented block; "direct" moves only it.
 *                  The caret hands back the same way Tab's does.
 * - ↑ / ↓        → move within the text by line (the browser default); on the
 *                  FIRST/LAST visual line the edit session hands to the
 *                  block above/below in VISIBLE document order (folded
 *                  subtrees contribute no rows). ↑ on the first top-level
 *                  block hands the caret to the page title; ↓ on the title
 *                  enters the first block.
 * - → at the end / ← at the start → the edit session hands to the next /
 *                  previous visible block (caret at the start / end). On the
 *                  title, → at the end enters the first block; ← at its
 *                  start is a no-op.
 * - Node links render as ATOMIC PILLS (contenteditable=false spans, the
 *   read-mode dashed-underline look): arrows select the pill the caret
 *   reaches; Backspace/Delete with the pill selected — or with the caret
 *   adjacent — deletes the whole link; first click selects, second click
 *   places the caret, double-click opens; Enter opens the target.
 * - Ctrl/Cmd+B/I/Shift+X → toggle bold/italic/strike on the selection.
 * - Cmd/Ctrl+K   → open the typed-link verb popover over the selection.
 * - Ctrl/Cmd+C   → with no selection: copy this block's node link
 *                  (`<origin>/<uuid>`) + toast; with a selection the
 *                  browser's default text copy runs.
 * - Ctrl/Cmd+V   → clipboard holding a node link (`<origin>/<uuid>` or a
 *                  bare uuid) splices a mention token at the caret,
 *                  replacing the selection like the default paste; multi-
 *                  line plain text splits into sibling blocks at the caret
 *                  (the first pasted line joins the head, the last absorbs
 *                  the tail) with the source outline preserved — a line's
 *                  leading whitespace nests it under the previous line,
 *                  blank lines are dropped, never minted as empty blocks;
 *                  any other text keeps the default plain-text
 *                  paste.
 * - `@` over a selection → open the node picker with the selected text as
 *                  the query; the pick replaces the selection with the link
 *                  (Ctrl/Cmd+Enter keeps the text as the label); Esc restores
 *                  the selection.
 * - Right-click a node link → Open / Open in sidebar / Edit link… /
 *                  Remove link (keeps the text) / Delete link.
 * - IME composition → the save pipeline and the capture popups stand down
 *                  for the whole composition (intermediate text never
 *                  reaches the op log); composition keys belong to the input
 *                  method, never to the gestures above; the remote-edit
 *                  rehydration queues without clobbering the composing DOM.
 * - Rich (HTML) paste → sanitized to honest plain text BEFORE it can touch
 *                  the editable (editor/paste.ts): block boundaries become
 *                  line breaks (multi-line then splits per the paste rule
 *                  above), styling/script/style content never lands.
 * - Shift+←/→ across a node link → extends the text selection across the
 *                  pill (one atomic step); only a collapsed-caret arrow
 *                  selects the pill.
 *
 * Structural gestures plan through the pure intent engine
 * (editor/intents.ts — (snapshot, caret, gesture) → {ops, inverseOps,
 * caret} | Noop(reason)); this component gathers the snapshot (fresh reads,
 * the unflushed draft applied), allocates the ids, and executes the plan's
 * ops through the ordinary write path in order.
 *
 * Advisory edit lease (core/edit-leases.ts): the mounted lifetime is the
 * edit session — the editor acquires a server-side lease on its block on
 * entry, renews it on an interval while the session lives, and releases it
 * on exit; a one-shot probe on entry surfaces the "also being edited on
 * another device — text edits merge automatically" notice (EditLeaseNotice)
 * when ANOTHER device holds a fresh lease on the same block. Strictly advisory: no
 * write is ever refused or delayed over a lease, and an unreachable server
 * degrades to no leases and no notice (local-first failure honesty).
 *
 * variant="title" (the page header's title row) relaxes the structural
 * contract where it would damage the page itself — the title IS the page
 * node's content, so nothing may split it or create/delete nodes from it:
 * - Enter (plain) → flush the draft and leave edit mode; never splits,
 *                  never creates a sibling or child block.
 * - Backspace/Delete → ordinary in-text deletion only; the merge/delete-
 *                  block gestures are suppressed (an empty title stays an
 *                  empty page, and the page is never deleted by a key).
 * - Ctrl/Cmd+Enter → no task cycle on the page node.
 * Everything else (marks, @ / # / + captures, slash commands, the link
 * modal, Ctrl/Cmd+C node-link copy, atomic-pill gestures) is unchanged.
 * - `**` over a selection → toggle bold (markdown shortcut; the asterisks
 *                  are swallowed, they are not stored).
 */

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import type { ContentAst, Mark, PresenceClientFrame, RemotePresence } from "@notees/protocol";
import { applyMark as domainApplyMark, chainNodeIds, decodeInlineMarkdown, deriveDisplayName, isAtLinkTrailingEdge, linkMarkOf, normalizeExternalHref, parseDateNodeId, removeMark as domainRemoveMark, rendersAsInlineBlock, SYSTEM_CLASS_UUIDS, verbMarkOf } from "@notees/domain";
import { uuidv7 } from "uuidv7";

import { parentlessBlockResolverOf } from "../../ui/renderStateLabel.js";
import { focusAtPoint, focusWithCaret, type CaretPlacement } from "@/editor/caret.js";
import {
  caretClientRect,
  caretOffset,
  placeCaret,
  proseOffsetFromPoint,
  proseOffsetRect,
  selectRange,
  selectionOffsets,
} from "@/editor/selection.js";
import {
  atomFromKey,
  atomKey,
  buildEditableDom,
  editableAtoms,
  editableDomSignature,
  type EditableAtom,
} from "@/editor/editable-dom.js";
import { astFromProse, proseFromAst, proseSpans } from "@/editor/prose.js";
import { caretLineAnchor, selectionAnchor } from "./anchors.js";
import { codeTokenOf, CodeBlockEditor } from "./codeBlock.js";
import {
  QUOTE_CHILD_TYPES,
  STARTER_QUERY_AST,
  isTriggerBoundary,
  toIsoDate,
  TRIGGER_CHAR,
  truncatePickerHint,
  type CaptureKind,
  type CaptureState,
  type LinkMenuState,
  type MentionToken,
  type SlashCandidate,
  type TemplateStageState,
} from "./captureModel.js";
import { applyTextEdit, spliceTokens } from "@/editor/edit-apply.js";
import { htmlToInlineMarkdown, htmlToPlainText } from "@/editor/paste.js";
import { resolveTrigger } from "@/editor/triggers.js";
import {
  planBackspaceOnEmpty,
  planDeleteAtEnd,
  planEnter,
  planIndent,
  planMergeIntoPrevious,
  planOutdent,
  planReorder,
} from "@/editor/intents.js";
import { mentionProse } from "@/editor/prose.js";
import { applyMarkToRange, marksOnRange, removeMarkFromRange } from "@/editor/marks.js";
import { withCandidateSpans } from "@/editor/capture.js";
import { dissolveClassLinksInAst, refuseClassRemoval } from "../metadata/classRemoval.js";
import type { ClientNode, CreateObjectInput, ClientWriteOp } from "@/core/workspace-client/index.js";

import { VerbPopover } from "../../ui/VerbPopover.js";
import { ExternalLinkPopover } from "../../ui/ExternalLinkPopover.js";
import { useOutliner } from "../../ui/outliner-context.js";
import { nodeLinkUrl, parseNodeLink } from "../../ui/nodeLink.js";
import { titleOf } from "../../ui/dateDisplay.js";
import { CarrierEnterContext, registerCarrierValue } from "../../ui/textCarrier.js";
import { copyToClipboard } from "../modals/clipboard.js";
import { readDeviceSetting } from "../settings/deviceSettings.js";
import {
  EDIT_LEASE_RENEW_MS,
  acquireEditLease,
  fetchForeignEditLeases,
  releaseEditLease,
  type EditLease,
} from "../../core/edit-leases.js";
import { EditLeaseNotice } from "./EditLeaseNotice.js";
import { getDeviceId } from "../../ui/app/storage.js";
import { notificationStore } from "../../components/ui/kit/notificationStore.js";
import { FloatingToolbar } from "../../ui/editor-popups/FloatingToolbar.js";
import { TriggerPopup, SLASH_COMMANDS, bumpSlashCommandUsage, readSlashCommandUsage } from "../../ui/editor-popups/TriggerPopup.js";
import { NodeSelector, type NodePickContext } from "../pickers/NodeSelector.js";
import { clearPendingCreatedName, pendingCreatedName } from "../pickers/pendingCreatedName.js";
import { parseDate } from "../date-pickers/dateParser.js";
import { DatePickerPopup } from "../date-pickers/DatePickerPopup.js";
import { NodeLinkContextMenu } from "../node-menu/NodeLinkContextMenu.js";
import { useLinkEditModalOpener } from "../../ui/editor-popups/LinkEditModal.js";
import { requestQueryBuilderOpen } from "../../ui/QueryNodeSection.js";
import { requestPropertyCreate } from "../metadata/PropertyCreateHost.js";
import { TemplateListPopup } from "../../ui/templates/TemplateListPopup.js";
import { useTemplateInstantiator } from "../../ui/templates/useTemplateInstantiator.js";
import { ensureTableFamily } from "../classview/tableFamily.js";
import { cycleTaskState } from "../classview/taskCycle.js";
import { createTable, DEFAULT_TABLE_COLUMNS, parseTableColumnCount } from "../classview/tableGrid.js";

export const SAVE_DEBOUNCE_MS = 400;

/** How the caret should land when the editor mounts. */
export type EditorCaret = CaretPlacement | { x: number; y: number };



interface BlockTextEditorProps {
  node: ClientNode;
  caret: EditorCaret;
  /**
   * Leaves edit mode, carrying the session's committed AST (post-flush) so
   * the row can render it as a pending echo until the store's own echo
   * lands — the read-mode swap never regresses below what was typed, even
   * for the one round trip the write-through ack still costs. Callers that
   * have no committed content to hand over (the code editor's exit) pass
   * nothing.
   */
  onExitEdit: (committed?: ContentAst) => void;
  /**
   * "title" — the page header's title row (BlockRow variant="title"): the
   * structural Enter/Backspace/Delete gestures are suppressed so the page
   * node itself can never be split, reparented, or deleted from its title;
   * plain Enter flushes and leaves edit mode. Default "block" = the full
   * outliner contract.
   */
  variant?: "block" | "title" | undefined;
  /**
   * The focused block view's root row (the zoom grammar — the focused block
   * IS the parent of everything below it): Enter NEVER sibling-splits on
   * this row. Mid-text the tail becomes this node's FIRST CHILD (before any
   * existing children); at the end / on an empty row a new empty FIRST
   * CHILD is created. Absent = the ordinary outliner contract (sibling
   * split; the Roam first-child rule only when children exist).
   */
  rootEnterNests?: boolean | undefined;
}


export function BlockTextEditor({ node, caret, onExitEdit, variant = "block", rootEnterNests = false }: BlockTextEditorProps) {
  const {
    client,
    rootId,
    positions,
    requestFocus,
    takePendingEdit,
    focusRequest,
    acknowledgeFocus,
    nextBlockId,
    previousBlockId,
    firstBlockId,
    capture: captureApi,
    openNode,
    openInSidebar,
    ensureTemplateFamily,
  } = useOutliner();
  /** Text-property carrier semantics — provided by the property
   *  cell hosting this block as a carrier; null in the ordinary outline.
   *  Mention-open gestures (pill double-click, Enter on a selected pill, the
   *  link context menu's Open) ride the context's `openNode` — the host
   *  funnel (the App openPage seam) resolves node aliases to their terminal. */
  const carrierEnter = useContext(CarrierEnterContext);
  const rootRef = useRef<HTMLSpanElement>(null);
  const spanRef = useRef<HTMLSpanElement>(null);
  const nodeRef = useRef(node);
  nodeRef.current = node;
  // The authoritative committed content for this edit session: every write
  // this editor makes updates it synchronously. The React prop must NOT
  // serve as the write base — it lags the worker by the notify cycle, and a
  // commit recomputed from a stale prop resurrects pre-commit text and
  // flattens just-written rich tokens (two mentions in one session used to
  // lose the first this way). A remote edit landing on the same block mid
  // session loses to the local session — the sanctioned LWW-by-HLC outcome,
  // since the session's ops carry later clocks. Adopted from the prop only
  // by the external-edit rehydration effect (blurred + clean draft).
  const committedRef = useRef<ContentAst>(node.contentAst);
  // Class chip labels ride the editor's prose projection and the editable
  // DOM (the pill renders the label, so el.textContent === proseFromAst) —
  // the label is the class's CURRENT display name, re-resolved at every
  // build. The wire token stores no text: nothing here writes a captured
  // label back to the log.
  const resolveClassName = useCallback(
    (classId: string): string => captureApi.displayName(classId) ?? "",
    [captureApi],
  );
  // Mention pill labels ride the SAME re-resolution ruling as read mode
  // (BlockRow's InlineTokens): the label is the target's CURRENT FULL
  // TITLE — read mode's uncapped funnel (titleOf budget "full"), never the
  // capped displayName —, so a stale import-era captured text (nested-link
  // UUIDs baked in) never surfaces in edit mode. Null for a broken target:
  // the editor layer then falls back to the captured text, else the raw id
  // (read-mode parity: a dead link shows its id, never silent retargeting).
  // Re-resolved at every build, exactly like the chip labels above; the
  // prose projection, the DOM build, and the atom list all thread THIS
  // resolver, so a label's length is consistent across all three (the
  // single coordinate system — a mismatch would splice at wrong offsets).
  const resolveMentionName = useCallback(
    (targetId: string): string | null => {
      const resolved = titleOf(client, targetId, { budget: "full" });
      if (resolved !== null) {
        // The node materialized (a just-created target's first resolution) —
        // the pending fallback, if any, is dead weight.
        clearPendingCreatedName(targetId);
        return resolved;
      }
      // Just-created target the read cache has not materialized yet (the
      // create RPC outran the change notification): the create row recorded
      // the title it created — render that instead of the raw-id fallback.
      return pendingCreatedName(targetId);
    },
    [client],
  );
  // The chip atom's wavy underline tint: the class's effective color — the
  // read-mode nt-link--class look.
  const resolveClassColor = useCallback(
    (classId: string): string | null => client.effectiveClassColor(classId),
    [client],
  );
  // The divergence ruling, edit-mode parity: a class_link
  // whose class is NOT assigned to the edited node renders the dashed
  // pending underline (read mode: dashed + click-to-assign).
  const resolveClassAssigned = useCallback(
    (classId: string): boolean => nodeRef.current.classIds.includes(classId),
    [],
  );
  const draftRef = useRef(proseFromAst(node.contentAst, resolveClassName, resolveMentionName));
  const dirtyRef = useRef(false);
  /** Live IME composition (slice 2): the save pipeline and the remote-edit
   *  rehydration stand down while true — see handleCompositionStart. */
  const composingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Range captured by the first "*" of the `**`-over-selection shortcut. */
  const starRef = useRef<{ start: number; end: number } | null>(null);
  const [activeMarks, setActiveMarks] = useState<readonly Mark[]>([]);
  const [capture, setCapture] = useState<CaptureState | null>(null);
  /**
   * The node-picker capture as it stood when the popup was last open, kept
   * PAST the popup's close: choosing the picker's create row starts an
   * ASYNC create (the promise-based default create, or the class-aware
   * QuickCreateModal), and the created node can arrive after the capture
   * already went null (Escape / outside press / blur while the create is
   * in flight). commitNodePick then completes the mention from this
   * snapshot instead of the dead live state. (The /template flow's
   * templateStageRef is the same idiom; only non-null captures refresh it,
   * so the snapshot survives the close re-render.)
   */
  const captureSnapshotRef = useRef<CaptureState | null>(null);
  if (capture !== null) captureSnapshotRef.current = capture;
  const [verb, setVerb] = useState<{ start: number; end: number; top: number; left: number } | null>(
    null,
  );
  const [linkUrl, setLinkUrl] = useState<{ start: number; end: number; top: number; left: number; initialHref?: string } | null>(null);
  const storedLinkExitRef = useRef(false);
  const storedLinkExitAtRef = useRef<number | null>(null);
  /**
   * The slash /date calendar pick (null = closed): the draft offset where
   * the trigger text sat (the mention inserts there) + the caret's viewport
   * anchor for the popup. Opens for a BARE /date or an unparseable
   * remainder — a parseable typed date links directly without the popup.
   */
  const [datePick, setDatePick] = useState<{ insertAt: number; anchor: { top: number; left: number } } | null>(null);
  const dateAnchorRef = useRef<HTMLElement | null>(null);
  /** Set when the popup committed a pick — Escape/outside close refocuses the block instead of clobbering the landed caret. */
  const datePickCommittedRef = useRef(false);
  /** Right-click menu over a mention token (null = closed). */
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null);
  /**
   * The fresh edit lease ANOTHER device holds on this block (null = none /
   * unknown — the probe failed or no server). Advisory only: it drives the
   * notice below, never a write decision.
   */
  const [foreignLease, setForeignLease] = useState<EditLease | null>(null);
  /** Session-local dismissal of the peer-editing notice (never persisted). */
  const [leaseNoticeDismissed, setLeaseNoticeDismissed] = useState(false);
  /**
   * The atomic pill selected by click/arrow (data-atom-key from the build,
   * validated against the current atom list before every use — a stale key
   * means the draft drifted and the selection is dropped).
   */
  const [selectedAtomKey, setSelectedAtomKey] = useState<string | null>(null);
  /** Slash-command usage counts for this session (ranking ties in the popup). */
  const [slashUsage] = useState(readSlashCommandUsage);
  /** Opens the page-level LinkEditModal (slash "Add URL" flow). */
  const openLinkEditor = useLinkEditModalOpener();
  /**
   * The `/template` slash flow's second stage: the trigger is consumed and
   * the flat template list popup owns the pick. The ref mirrors the state so
   * the instantiator's async onInstantiated lands the mention at the offset
   * captured when the stage opened (the dialog can outlive the state read).
   */
  const [templateStage, setTemplateStage] = useState<TemplateStageState | null>(null);
  const templateStageRef = useRef<TemplateStageState | null>(null);
  /** Open the stage: popup state + the offset the async pick callback reads. */
  const openStage = (stage: TemplateStageState) => {
    templateStageRef.current = stage;
    setTemplateStage(stage);
  };
  /** Close the popup only — the ref survives until the pick instantiates. */
  const closeStagePopup = () => setTemplateStage(null);
  /** Full close (Escape / cancel): popup + the pending offset. */
  const clearStage = () => {
    templateStageRef.current = null;
    setTemplateStage(null);
  };
  /**
   * Shared create-with-template flow: family self-heal through
   * the outliner seam (shells without it skip the heal — the graft itself is
   * schema-independent), variables dialog when the template carries
   * {{variables}}, then a fresh page; the mention link lands at the stage
   * offset.
   */
  const templateInstantiator = useTemplateInstantiator({
    client,
    ensure: () => ensureTemplateFamily?.() ?? Promise.resolve(),
    currentPageName: captureApi.displayName(rootId) ?? undefined,
    onInstantiated: (nodeId) => {
      const stage = templateStageRef.current;
      templateStageRef.current = null;
      const el = spanRef.current;
      if (stage === null || el === null) return;
      // Bare mention — the wire stores no link text; the pill renders the
      // target's current name (the caret rides the RESOLVED label length).
      const token = { type: "mention", targetNodeId: nodeId, linkId: uuidv7() } as const;
      applySplice(
        stage.start,
        stage.start,
        [token],
        stage.start + mentionProse(token, resolveMentionName).length,
      );
      el.focus();
    },
  });

  /** Commit a content edit through the concurrent RGA merge path when available. */
  const writeMergedAst = useCallback(
    async (next: ContentAst): Promise<void> => {
      const merge = (client as { mergeObjectText?: (id: string, ast: ContentAst) => Promise<void> }).mergeObjectText;
      if (typeof merge === "function") return merge.call(client, nodeRef.current.id, next);
      return client.updateObject(nodeRef.current.id, { contentAst: next });
    },
    [client],
  );

  const sendPresenceRef = useRef<((typing?: boolean) => void) | null>(null);

  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const el = spanRef.current;
    const draft = el?.textContent ?? draftRef.current;
    draftRef.current = draft;
    const current = committedRef.current;
    // Prose unchanged: leave rich tokens (mentions/chips/marks) untouched.
    if (draft === proseFromAst(current, resolveClassName, resolveMentionName)) return;
    // Structural apply (untouched runs keep marks/identity) + fresh
    // candidateSpans on every typed_link mark (record-don't-resolve).
    const next = withCandidateSpans(applyTextEdit(current, draft, resolveClassName, resolveMentionName, { storedLinkExit: storedLinkExitRef.current }));
    storedLinkExitRef.current = false;
    storedLinkExitAtRef.current = null;
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    committedRef.current = next;
    sendPresenceRef.current?.(true);
    void writeMergedAst(next);
  }, [writeMergedAst, resolveClassName, resolveMentionName]);

  // --- atomic pills (node links render as single units) -----------------------

  /** The pill selected by click/arrow, validated against the freshest draft. */
  const currentAtom = (): EditableAtom | null => {
    if (selectedAtomKey === null) return null;
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    return atomFromKey(editableAtoms(base, resolveClassName, resolveMentionName), selectedAtomKey);
  };

  /** Delete a pill's token wholesale (Backspace/Delete, selected or adjacent). */
  const deleteAtom = (atom: EditableAtom) => {
    setSelectedAtomKey(null);
    applySplice(atom.start, atom.end, [], atom.start);
  };

  /**
   * Backspace-at-start: merge this block's content into the
   * previous block — the previous SIBLING, or the parent when this block is
   * an only child — but only past the guard (same-parent childless, or an
   * only-child into its parent). Otherwise the key is a no-op. The source's
   * unflushed draft rides along (applyTextEdit); the caret lands at the
   * merge point in the target block.
   */
  const mergeIntoPrevious = (blockId: string) => {
    void (async () => {
      // The source rides the editor's nodeRef — never the render cache (the
      // row renders from the tree, so getNode's cache key can be cold in the
      // worker). Every structural read below is a FRESH read: the merge
      // guards decide the gesture from children counts, and a cold cached
      // key's [] default would flip them (browser-only; suites green — the
      // ghost-fix act() trap).
      const node = nodeRef.current;
      const position = positions.get(blockId);
      const parent =
        node.parentId !== null ? await client.getNodeRawFresh(node.parentId) : undefined;
      const targetId =
        position?.previousSiblingId ??
        (parent !== undefined && rendersAsInlineBlock(parent, undefined, parentlessBlockResolverOf(client))
          ? parent.id
          : null);
      const target =
        targetId === null || targetId === undefined
          ? undefined
          : await client.getNodeRawFresh(targetId);
      const sourceChildren = await client.getChildrenFresh(blockId);
      const targetChildren = target === undefined ? [] : await client.getChildrenFresh(target.id);
      const plan = planMergeIntoPrevious(
        {
          blockId,
          parentId: node.parentId,
          base: applyTextEdit(node.contentAst, draftRef.current, resolveClassName, resolveMentionName),
          target:
            target === undefined
              ? null
              : {
                  id: target.id,
                  parentId: target.parentId,
                  base: target.contentAst,
                  childIds: targetChildren.map((child) => child.id),
                },
          sourceChildIds: sourceChildren.map((child) => child.id),
        },
        intentResolvers,
      );
      if (plan.kind === "noop") return;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      dirtyRef.current = false;
      await executeIntentOps(plan.ops);
      if (plan.caret !== null) requestFocus(plan.caret.blockId, plan.caret.at);
    })().catch((error: unknown) => {
      console.warn(`[editor] merge into previous (${blockId}) failed:`, error);
    });
  };

  /**
   * Delete-at-end: merge the NEXT SIBLING's content into this
   * block when the guard allows (same parent — by construction — and the
   * next block is childless). With NO next sibling, an ONLY CHILD merges
   * INTO this block instead: its content splices at the end, its children
   * move up into its place, and it is deleted. The caret stays at the merge
   * point.
   */
  const mergeNextInto = (blockId: string) => {
    void (async () => {
      // Same fresh-read contract as mergeIntoPrevious: the guards below
      // decide from children state; cached reads may answer cold defaults
      // in the worker.
      const node = nodeRef.current;
      const siblings = node.parentId === null ? [] : await client.getChildrenFresh(node.parentId);
      const index = siblings.findIndex((sibling) => sibling.id === blockId);
      const next = index >= 0 ? siblings[index + 1] : undefined;
      const nextChildren = next === undefined ? [] : await client.getChildrenFresh(next.id);
      const children = await client.getChildrenFresh(blockId);
      const onlyChild = children.length === 1 ? children[0]! : null;
      const grandChildren =
        next === undefined && onlyChild !== null ? await client.getChildrenFresh(onlyChild.id) : [];
      const base = applyTextEdit(node.contentAst, draftRef.current, resolveClassName, resolveMentionName);
      const plan = planDeleteAtEnd(
        {
          blockId,
          parentId: node.parentId,
          base,
          nextSibling:
            next === undefined
              ? null
              : { id: next.id, base: next.contentAst, childIds: nextChildren.map((child) => child.id) },
          childIds: children.map((child) => child.id),
          onlyChild:
            onlyChild === null
              ? null
              : { id: onlyChild.id, base: onlyChild.contentAst, childIds: grandChildren.map((c) => c.id) },
        },
        intentResolvers,
      );
      if (plan.kind === "noop") return;
      // The content merge rides commitAst (the DOM re-sync + caret landing
      // the plain write path skips); the structural ops follow in order.
      const [updateOp, ...rest] = plan.ops;
      if (updateOp === undefined || updateOp.kind !== "update" || plan.caret === null) return;
      await commitAst(updateOp.fields.contentAst as ContentAst, plan.caret.at as number);
      await executeIntentOps(rest);
    })().catch((error: unknown) => {
      console.warn(`[editor] merge next into (${blockId}) failed:`, error);
    });
  };

  // Selection → active-marks state (the FloatingToolbar decides its own
  // visibility/position from the same selectionchange stream). Listened on
  // document (selectionchange does not bubble) for the whole edit session.
  const syncSelectionUi = useCallback(() => {
    const el = spanRef.current;
    if (storedLinkExitAtRef.current !== null) {
      const caret = el === null ? null : caretOffset(el);
      if (caret !== storedLinkExitAtRef.current) {
        storedLinkExitRef.current = false;
        storedLinkExitAtRef.current = null;
      }
    }
    const range = el === null ? null : selectionOffsets(el);
    if (range === null || range.start === range.end) {
      setActiveMarks([]);
      return;
    }
    setActiveMarks([...marksOnRange(committedRef.current, range.start, range.end, resolveClassName, resolveMentionName)]);
  }, [resolveClassName, resolveMentionName]);

  // Toggle a mark over the current selection: remove when every covered run
  // already carries it, apply otherwise. Writes go straight to the client —
  // the prose is unchanged, so the debounced flush stays out of it (and its
  // draft-equals-prose guard would skip anyway).
  const toggleMark = useCallback(
    (mark: Mark) => {
      const el = spanRef.current;
      if (el === null) return;
      const range = selectionOffsets(el);
      if (range === null || range.start === range.end) return;
      const current = committedRef.current;
      const next = marksOnRange(current, range.start, range.end, resolveClassName, resolveMentionName).has(mark)
        ? removeMarkFromRange(current, range.start, range.end, mark, resolveClassName, resolveMentionName)
        : applyMarkToRange(current, range.start, range.end, mark, resolveClassName, resolveMentionName);
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        committedRef.current = next;
        void writeMergedAst(next);
      }
      // Reflect the toggle immediately: nodeRef still holds the pre-write
      // AST until the client notification re-renders.
      setActiveMarks([...marksOnRange(next, range.start, range.end, resolveClassName, resolveMentionName)]);
    },
    [client, resolveClassName, resolveMentionName],
  );

  useEffect(() => {
    document.addEventListener("selectionchange", syncSelectionUi);
    return () => document.removeEventListener("selectionchange", syncSelectionUi);
  }, [syncSelectionUi]);

  // Mount: hydrate the DOM (text runs + atomic pill elements) and land the
  // caret. No React children are rendered (the DOM is managed imperatively),
  // so React raises no contentEditable warnings and updates never reset the
  // caret mid-typing.
  useEffect(() => {
    const el = spanRef.current;
    if (el === null) return;
    buildEditableDom(el, nodeRef.current.contentAst, resolveClassName, resolveClassColor, resolveClassAssigned, resolveMentionName);
    if (typeof caret === "object") focusAtPoint(el, caret.x, caret.y);
    else focusWithCaret(el, caret);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Unmount flush (dirty draft never dies with the editor).
  useEffect(() => () => flush(), [flush]);

  // Advisory edit lease: the mounted lifetime IS the edit session (a blur
  // that leaves the session exits edit mode and unmounts; a blur into an
  // editor companion keeps both). Acquire on entry, renew while the session
  // lives, release on exit — and probe once for a FRESH lease another
  // device holds on this block (the peer-editing notice). Every call is
  // fire-and-forget: the lease channel never blocks, delays, or refuses a
  // write, and an unreachable server degrades to "no leases, no notice".
  useEffect(() => {
    const nodeId = node.id;
    void acquireEditLease(nodeId);
    const renewTimer = setInterval(() => {
      void acquireEditLease(nodeId);
    }, EDIT_LEASE_RENEW_MS);
    let live = true;
    void fetchForeignEditLeases([nodeId]).then((leases) => {
      if (!live) return;
      setForeignLease(leases.find((lease) => lease.nodeId === nodeId) ?? null);
    });
    return () => {
      live = false;
      clearInterval(renewTimer);
      void releaseEditLease(nodeId);
    };
  }, [node.id]);

  // Ephemeral realtime presence: broadcast this caret (throttled) over the
  // workspace WS and render peer caret chips for this block. Frames are
  // memory-only coordination — never written to relay.db or the op log.
  const [remotePeers, setRemotePeers] = useState<RemotePresence[]>([]);
  useEffect(() => {
    const selfDevice = getDeviceId();
    const peers = new Map<string, RemotePresence>();
    const subscribe = (client as { subscribePresence?: (l: (p: RemotePresence) => void) => () => void }).subscribePresence;
    const unsubscribe =
      typeof subscribe === "function"
        ? subscribe.call(client, (incoming) => {
            if (incoming.deviceId === selfDevice) return;
            const key = `${incoming.actorId}:${incoming.deviceId}`;
            if (incoming.left === true) peers.delete(key);
            else if (incoming.nodeId === node.id) peers.set(key, incoming);
            else peers.delete(key);
            setRemotePeers([...peers.values()]);
          })
        : undefined;

    const send = (client as { sendPresence?: (u: Omit<PresenceClientFrame, "type">) => unknown }).sendPresence;
    let lastSent = 0;
    let trailing: ReturnType<typeof setTimeout> | null = null;
    const publish = (typing = false): void => {
      if (typeof send !== "function") return;
      const el = spanRef.current;
      const offsets = el !== null && document.activeElement === el ? selectionOffsets(el) : null;
      void send.call(client, {
        nodeId: nodeRef.current.id,
        anchor: offsets?.start ?? null,
        head: offsets?.end ?? null,
        typing,
        deviceId: selfDevice,
      });
    };
    sendPresenceRef.current = publish;
    const onSelection = (): void => {
      const now = Date.now();
      const wait = Math.max(0, 100 - (now - lastSent));
      if (trailing !== null) return;
      trailing = setTimeout(() => {
        trailing = null;
        lastSent = Date.now();
        publish(false);
      }, wait);
    };
    document.addEventListener("selectionchange", onSelection);
    publish(false);
    const expiry = setInterval(() => {
      const cutoff = Date.now() - 30_000;
      let changed = false;
      for (const [key, peer] of peers) {
        if (peer.at < cutoff) {
          peers.delete(key);
          changed = true;
        }
      }
      if (changed) setRemotePeers([...peers.values()]);
    }, 10_000);

    return () => {
      document.removeEventListener("selectionchange", onSelection);
      if (trailing !== null) clearTimeout(trailing);
      clearInterval(expiry);
      sendPresenceRef.current = null;
      if (typeof send === "function") {
        void send.call(client, { nodeId: null, anchor: null, head: null, deviceId: selfDevice });
      }
      unsubscribe?.();
    };
  }, [client, node.id]);

  // External edits (remote sync) rehydrate the DOM only while we are not
  // actively editing it. The signature covers prose AND pill structure, so a
  // same-prose token change (a link inserted elsewhere) still rebuilds.
  useEffect(() => {
    const el = spanRef.current;
    if (el === null || document.activeElement === el || dirtyRef.current || composingRef.current) return;
    // Not mid-draft: the prop is the freshest known content — adopt it as
    // the committed base (a remote edit lands here; our own echo is
    // value-equal and harmless).
    committedRef.current = node.contentAst;
    const domSignature = `${el.textContent ?? ""}#${el.querySelectorAll("[data-atom-key]").length}`;
    if (domSignature !== editableDomSignature(node.contentAst, resolveClassName, resolveMentionName)) {
      buildEditableDom(el, node.contentAst, resolveClassName, resolveClassColor, resolveClassAssigned, resolveMentionName);
    }
  }, [node.contentAst, resolveClassName, resolveClassColor, resolveMentionName]);

  // Pill selection chrome: pills are DOM-built, so the selected class is
  // applied imperatively (re-applied after every rebuild replaces elements).
  useEffect(() => {
    const el = spanRef.current;
    if (el === null) return;
    for (const pill of Array.from(el.querySelectorAll<HTMLElement>("[data-atom-key]"))) {
      pill.classList.toggle("nt-atom--selected", pill.dataset.atomKey === selectedAtomKey);
    }
  }, [selectedAtomKey, node.contentAst]);

  // --- capture gestures -------------------------------------------------------

  /** Filtered popup rows for the active slash capture (recomputed per keystroke). */
  const captureItems = useMemo<SlashCandidate[]>(() => {
    if (capture === null || capture.kind !== "slash") return [];
    // Slash commands: the command word (first token) matches — label match
    // outranks description match, usage breaks ties; the remainder is the
    // command's argument (the ranking contract the TriggerPopup implements).
    const query = capture.query.trim();
    const q = (query.split(/\s+/)[0] ?? "").toLowerCase();
    // Slash commands: label match outranks description match, usage breaks
    // ties (the ranking contract the TriggerPopup rows were designed for).
    return SLASH_COMMANDS.map((cmd) => {
      const labelMatch = cmd.label.toLowerCase().includes(q);
      const idMatch = cmd.id.toLowerCase().includes(q);
      const descMatch = cmd.description.toLowerCase().includes(q);
      const textScore = (labelMatch || idMatch ? 2 : 0) + (descMatch ? 1 : 0);
      return { cmd, textScore, freq: slashUsage[cmd.id] || 0 };
    })
      .filter((s) => s.textScore > 0 || query === "")
      .sort((a, b) => (b.textScore !== a.textScore ? b.textScore - a.textScore : b.freq - a.freq))
      .map((s) => ({ id: s.cmd.id, label: s.cmd.label }));
  }, [capture, slashUsage]);

  /**
   * Reconcile the capture popup with the draft + caret: close when the
   * trigger was backspaced over or the caret left the query; open when a
   * trigger char was just typed at a trigger boundary (see
   * isTriggerBoundary). Slash tracks the query inline (the block is the
   * search field); @/#/+ open the node-picker popup with its own search
   * input, anchored at the caret line captured here.
   */
  const updateCapture = (draft: string, caret: number | null) => {
    setCapture((current) => {
      if (current !== null) {
        const trigger = TRIGGER_CHAR[current.kind];
        const stillOpen =
          caret !== null &&
          caret >= current.start + 1 &&
          draft[current.start] === trigger &&
          caret >= current.start;
        if (!stillOpen) return null;
        if (current.kind === "slash") {
          return { ...current, query: draft.slice(current.start + 1, caret) };
        }
        // Node-picker popups: the query lives in the popup's input; keep the
        // capture (and the placeholder char) as long as the trigger survives.
        return current;
      }
      if (caret === null || caret === 0) return null;
      const ch = draft[caret - 1]!;
      // The trigger registry owns the sigil → capture mapping, the boundary
      // rule, and the availability gates (editor/triggers.ts — one char, one
      // trigger; the date-chain class lock lives on the `+` entry).
      const spec = resolveTrigger(
        ch,
        caret === 1 ? undefined : draft[caret - 2]!,
        { blockId: nodeRef.current.id },
      );
      if (spec === null) return null;
      if (spec.kind === "slash") return { kind: "slash", start: caret - 1, query: "", index: 0 };
      const anchor = caretLineAnchor();
      return {
        kind: spec.kind,
        start: caret - 1,
        query: "",
        index: 0,
        anchor: { top: anchor.top, left: anchor.left },
      };
    });
  };

  /**
   * Write an AST computed by a capture gesture: re-sync the DOM to the new
   * prose, drop the pending debounce (this write supersedes it), land the
   * caret, and push the token array. Direct write — the flush's
   * draft-equals-prose guard would skip a prose-identical draft.
   */
  const commitAst = (next: ContentAst, caretAfter: number): Promise<void> => {
    const el = spanRef.current;
    if (el === null) return Promise.resolve();
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const prose = proseFromAst(next, resolveClassName, resolveMentionName);
    buildEditableDom(el, next, resolveClassName, resolveClassColor, resolveClassAssigned, resolveMentionName);
    draftRef.current = prose;
    dirtyRef.current = false;
    setSelectedAtomKey(null);
    placeCaret(el, caretAfter);
    committedRef.current = next;
    // Returned (not fire-and-forget): callers that write MORE state keyed
    // on this content (the removal toggle's unassign — the applier refuses
    // while the content references the class) must await the local apply.
    return writeMergedAst(next);
  };

  /**
   * Capture-splice: bring the AST up to date with the unflushed draft
   * (applyTextEdit), then replace the trigger span [start, end) with the
   * given tokens (spliceTokens). Offsets are draft-prose offsets.
   */
  const applySplice = (
    start: number,
    end: number,
    tokens: readonly unknown[],
    caretAfter: number,
  ) => {
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    commitAst(withCandidateSpans(spliceTokens(base, start, end, tokens, resolveClassName, resolveMentionName)), caretAfter);
  };

  /** The prose resolvers every intent plan rides (the kernel's single
   *  coordinate system — chip/mention label lengths must match the DOM's). */
  const intentResolvers = { resolveClassName, resolveMentionName };

  /**
   * Execute an intent plan as ONE ordered write batch (one undo entry and,
   * on the worker client, one RPC). A split's update and create must not pay
   * for separate whole-tree acknowledgement and refresh cycles.
   */
  const executeIntentOps = async (ops: readonly ClientWriteOp[]): Promise<void> => {
    await client.applyOps([...ops], ops.length === 1 ? {} : { verb: "edit outline" });
  };

  /**
   * Plain-text fallback: strip only the trigger sigil — the typed query
   * falls back to plain prose, the caret lands where the sigil was.
   */
  const plainFallback = (start: number) => {
    applySplice(start, start + 1, [], start);
  };

  /** Assign gesture: consume the whole trigger + query (a command, not prose). */
  const stripTrigger = (start: number, end: number) => {
    applySplice(start, end, [], start);
  };

  // --- slash commands -------------------------------------------------------

  /**
   * Execute a slash command picked in the TriggerPopup. The trigger span is
   * [start, caret) of the draft; one blank after the query is consumed so
   * "/quote hello" leaves "hello". Offsets are draft-prose offsets.
   */
  const runSlashCommand = (commandId: string, start: number, caret: number, query: string) => {
    const el = spanRef.current;
    if (el === null) return;
    const draft = draftRef.current;
    const consume = draft[caret] === " " ? 1 : 0;
    const end = caret + consume;
    bumpSlashCommandUsage(commandId);
    if (commandId === "text") {
      applySplice(start, end, [], start);
      return;
    }
    if (commandId === "hard_break") {
      applySplice(start, end, [{ type: "hard_break" }], start + 1);
      return;
    }
    if (commandId === "quote") {
      const base = applyTextEdit(committedRef.current, draft, resolveClassName, resolveMentionName);
      const stripped = spliceTokens(base, start, end, [], resolveClassName, resolveMentionName);
      const children = stripped.filter(
        (token): token is ContentAst[number] =>
          QUOTE_CHILD_TYPES.has(String((token as { type?: string }).type)),
      );
      commitAst([{ type: "quote", children } as ContentAst[number]], start);
      return;
    }
    if (commandId === "checkbox") {
      applySplice(start, end, [], start);
      // The task system class is this grammar's checkbox: assign it (OR-set
      // add), preferring a live class named "task" over the designed seed id.
      // Title-is-content: the name lives in the class's content — the
      // convenience `name` column is null on class nodes, so the probe
      // compares the derived display name (same rule as taskCycle).
      // Date-chain class lock (SCHEMA.md "Datetime"): the token applies but
      // a date node's class set is fixed — no task assignment.
      if (parseDateNodeId(nodeRef.current.id) !== null) return;
      const taskClassId =
        captureApi
          .listClasses()
          .find((cls) => deriveDisplayName(cls) === "task")?.id ?? SYSTEM_CLASS_UUIDS.task;
      void client.assignClass(nodeRef.current.id, taskClassId).catch((error: unknown) => {
        console.warn(`[capture] assignClass (${taskClassId}) failed:`, error);
      });
      return;
    }
    if (commandId === "url") {
      const trimmed = query.trim();
      const remainder = /^url(\s+|$)/i.test(trimmed) ? trimmed.replace(/^url(\s+|$)/i, "").trim() : trimmed;
      const normalized = normalizeExternalHref(remainder, "author");
      if (normalized !== null) {
        applySplice(
          start,
          end,
          [{ type: "text", text: normalized, marks: [{ type: "link", href: normalized }] }],
          start + normalized.length,
        );
      } else {
        plainFallback(start);
      }
      return;
    }
    if (commandId === "query") {
      // Insert a live query token at the caret, then hand the section below
      // the row an open-builder request (it mounts when this editor exits —
      // see QueryNodeSection's module queue). The block is MARKED by the
      // query system class (class = identity/membership, so every query in the
      // workspace lists through the class machinery); the token carries the
      // default tab's AST as payload.
      const base = applyTextEdit(committedRef.current, draft, resolveClassName, resolveMentionName);
      const token = { type: "query", queryAst: STARTER_QUERY_AST } as ContentAst[number];
      const next = spliceTokens(base, start, end, [token], resolveClassName, resolveMentionName);
      const tokenIndex = next.findIndex((entry) => entry === token);
      commitAst(withCandidateSpans(next), start);
      if (!nodeRef.current.classIds.includes(SYSTEM_CLASS_UUIDS.query)) {
        void client.assignClass(nodeRef.current.id, SYSTEM_CLASS_UUIDS.query).catch((error: unknown) => {
          console.warn(`[editor] assignClass query (${nodeRef.current.id}) failed:`, error);
        });
      }
      requestQueryBuilderOpen(nodeRef.current.id);
      onExitEdit(committedRef.current);
      return;
    }
    if (commandId === "date") {
      // Typed date → link to the daily page (created on demand).
      // A PARSEABLE remainder links directly ("/date feb 14"); a BARE /date
      // or an unparseable remainder opens the calendar popup at the caret —
      // the v1 behavior: the Date entry SHOWS the calendar, and the picked
      // day links on commit.
      const trimmed = query.trim();
      const remainder = /^date(\s+|$)/i.test(trimmed) ? trimmed.replace(/^date(\s+|$)/i, "").trim() : trimmed;
      const parsed = remainder === "" ? null : parseDate(remainder);
      if (parsed === null) {
        // The anchor MUST be captured before the splice: applySplice rebuilds
        // the editable DOM, and a caret-rect read on the freshly rebuilt
        // range can come back zeroed — the {0,0} fallback parks the popup at
        // the viewport origin. The @/#/+ captures read at trigger time for
        // the same reason.
        const anchor = caretLineAnchor();
        applySplice(start, end, [], start);
        datePickCommittedRef.current = false;
        setDatePick({ insertAt: start, anchor });
        return;
      }
      const iso =
        parsed.type === "day" && parsed.month !== undefined && parsed.day !== undefined
          ? toIsoDate(parsed.year, parsed.month, parsed.day)
          : parsed.type === "month" && parsed.month !== undefined
            ? toIsoDate(parsed.year, parsed.month, 1)
            : toIsoDate(parsed.year, 1, 1);
      const ids = chainNodeIds(iso);
      const refId = parsed.type === "year" ? ids.year : parsed.type === "month" ? ids.month : ids.day;
      const insertAt = start;
      applySplice(start, end, [], start);
      void client
        .ensureDateChain(iso)
        .then(() => {
          // Bare mention: the pill renders the date node's setting-formatted
          // name — the wire stores no captured text.
          const token = { type: "mention", targetNodeId: refId, linkId: uuidv7() } as const;
          applySplice(
            insertAt,
            insertAt,
            [token],
            insertAt + mentionProse(token, resolveMentionName).length,
          );
        })
        .catch((error: unknown) => {
          console.warn(`[capture] ensureDateChain (${iso}) failed:`, error);
        });
      return;
    }
    if (commandId === "template") {
      // Flat unfiltered template list; the pick
      // instantiates at the caret through the shared instantiator (variables
      // dialog first when the template carries {{variables}}).
      const remainder = query.toLowerCase().startsWith("template")
        ? query.slice("template".length).trim()
        : "";
      applySplice(start, end, [], start);
      openStage({ start, filter: remainder });
      return;
    }
    if (commandId === "hr") {
      // Display-time rule: the divider is an ORDINARY
      // block whose content is exactly "---" — BlockRow derives the <hr> at
      // render time (zero wire footprint; the retired inline `hr` token
      // grammar stays parseable for old logs but the menu no longer authors
      // it). The trigger text is stripped from this block, the rule lands
      // as a sibling right after it, and the caret moves into the rule
      // block's editor — the /table focus precedent: editing shows the raw
      // dashes, and anything typed turns the block back into prose.
      applySplice(start, end, [], start);
      const parentId = nodeRef.current.parentId;
      void client
        .createObject({
          parentId,
          contentAst: [{ type: "text", text: "---" }],
          afterId: nodeRef.current.id,
        })
        .then((ruleId) => requestFocus(ruleId, "end"))
        .catch((error: unknown) => {
          console.warn("[capture] /hr failed:", error);
        });
      return;
    }
    if (commandId === "code") {
      // The block becomes a code_block token.
      // The typed remainder is the language hint ("/code python"); the code
      // text is what the block already carries — the sentence you wrote
      // becomes the code, nothing silently dropped. Editing rides the
      // CodeTextarea surface (CodeBlockEditor — the block's edit mode).
      const trimmed = query.trim();
      const remainder = /^code(\s+|$)/i.test(trimmed)
        ? trimmed.replace(/^code(\s+|$)/i, "").trim()
        : "";
      // The language hint is the remainder's FIRST word ("/code python …");
      // whatever follows the consumed trigger — typed after the hint or
      // already in the block — becomes the code text.
      const langToken = remainder.split(/\s+/)[0] ?? "";
      const language = /^[a-z0-9+#-]{1,64}$/i.test(langToken) ? langToken.toLowerCase() : undefined;
      // Text after the language hint is the code body ("/code python print(x)"
      // → body "print(x)"); text outside the consumed trigger range (written
      // before the slash) rides in front.
      const bodyFromHint = remainder.split(/\s+/).slice(1).join(" ").trim();
      const base = applyTextEdit(committedRef.current, draft, resolveClassName, resolveMentionName);
      const stripped = spliceTokens(base, start, end, [], resolveClassName, resolveMentionName);
      const existing = proseFromAst(stripped, resolveClassName, resolveMentionName).trim();
      const text =
        bodyFromHint !== ""
          ? existing !== ""
            ? `${existing}\n${bodyFromHint}`
            : bodyFromHint
          : existing;
      commitAst(
        [
          {
            type: "code_block",
            ...(language !== undefined ? { language } : {}),
            text,
          } as ContentAst[number],
        ],
        start,
      );
      return;
    }
    if (commandId === "table") {
      // A table is a CONTAINER node classed `table` (the class
      // says what-it-is — the whiteboard pattern; no new wire token). It is
      // created as a child of this block at the caret with one row of empty
      // cells; the optional typed remainder is the column count ("/table 5",
      // default three). The caret then moves into the first cell. The
      // container's children render as a CSS grid in BlockRow; every cell
      // is an ordinary block — mentionable, editable, Tab/Enter intact.
      const trimmed = query.trim();
      const remainder = /^table(\s+|$)/i.test(trimmed)
        ? trimmed.replace(/^table(\s+|$)/i, "").trim()
        : "";
      const columns = parseTableColumnCount(remainder) ?? DEFAULT_TABLE_COLUMNS;
      applySplice(start, end, [], start);
      const parentId = nodeRef.current.id;
      void (async () => {
        try {
          const tableClassId = await ensureTableFamily(client);
          const { firstCellId } = await createTable(client, parentId, tableClassId, columns);
          requestFocus(firstCellId, "end");
        } catch (error) {
          console.warn("[capture] /table failed:", error);
        }
      })();
      onExitEdit(committedRef.current);
      return;
    }
    if (commandId === "whiteboard") {
      // A whiteboard child block is a normal block classed `whiteboard`
      // (the table pattern — class says what-it-is; cards are its child
      // blocks). Its geometry token is authored lazily on the first
      // canvas write. Typed remainder ("whiteboard Meeting sketch") seeds
      // the block's own text label above the canvas.
      const trimmed = query.trim();
      const remainder = /^whiteboard(\s+|$)/i.test(trimmed)
        ? trimmed.replace(/^whiteboard(\s+|$)/i, "").trim()
        : "";
      applySplice(start, end, [], start);
      const parentId = nodeRef.current.parentId;
      void client
        .createObject({
          ...(parentId != null
            ? { parentId, afterId: nodeRef.current.id }
            : { parentId: nodeRef.current.id }),
          isEmbedded: true,
          classIds: [SYSTEM_CLASS_UUIDS.whiteboard],
          ...(remainder !== "" ? { contentAst: [{ type: "text", text: remainder }] } : {}),
        })
        .then((boardId) => requestFocus(boardId, "end"))
        .catch((error: unknown) => {
          console.warn("[capture] /whiteboard failed:", error);
        });
      return;
    }
    if (commandId === "property") {
      // the slash
      // "/property" command opens the pre-creation modal with the typed
      // remainder carried in as the name, this block as the value context
      // (the host initializes the placeholder after the create — the row
      // appears as the panel's "+ Add property" flow). The trigger text is
      // stripped from the block either way.
      const trimmed = query.trim();
      const remainder = /^property(\s+|$)/i.test(trimmed)
        ? trimmed.replace(/^property(\s+|$)/i, "").trim()
        : "";
      applySplice(start, end, [], start);
      requestPropertyCreate({ nodeId: nodeRef.current.id, initialName: remainder });
      return;
    }
    applySplice(start, end, [], start);
  };

  /**
   * Enter/Shift+Enter (or click) on a slash-capture row. `candidate` is
   * undefined when the query has no rows — plain fallback keeping the query.
   * (The @/#/+ popups own their keyboard handling inside the node picker.)
   */
  const commitCapture = (candidate: SlashCandidate | undefined, shiftKey: boolean) => {
    const state = capture;
    const el = spanRef.current;
    if (state === null || el === null || state.kind !== "slash") return;
    const caret = caretOffset(el);
    if (caret === null) {
        setCapture(null);
      return;
    }
    setCapture(null);
    if (candidate === undefined) {
      plainFallback(state.start);
      return;
    }
    runSlashCommand(candidate.id, state.start, caret, state.query);
    void shiftKey; // slash rows have no alternative action
  };

  // --- node-picker gestures (@ / # / +) ---------------------------------------

  /**
   * Pick (or create) in the @/#/+ popup. The trigger placeholder is consumed
   * from the draft (whatever the caret covers after it — the popup owned the
   * typing, so normally just the one trigger char); a popup opened over a
   * selection instead consumes the stashed range [start, replaceEnd) — the
   * selected text was never deleted. Then the per-kind action runs: @ inserts
   * a mention token, # assigns the tag, + assigns the class (a Ctrl/Cmd+Enter
   * pick on + assigns AND inserts an inline class_link in the same gesture).
   * A mention opened via Ctrl/Cmd+Shift+L (capture.fixedLabel) labels the link
   * with the original selection; a plain Ctrl/Cmd+Enter mention pick
   * (context.withLabel) keeps the search query as a custom label (customLabel)
   * instead of resolving the target's name.
   */
  const commitNodePick = (picked: ClientNode, context?: NodePickContext) => {
    // The pick itself reads the live capture; an async create's completion
    // can arrive after the picker already closed (the capture is null) —
    // splice from the last-open snapshot instead (see captureSnapshotRef).
    const state = capture ?? captureSnapshotRef.current;
    if (state === null || state.kind === "slash") return;
    setCapture(null);
    const el = spanRef.current;
    if (el === null) return;
    const caret = caretOffset(el) ?? state.start + 1;
    const end = state.replaceEnd ?? Math.max(caret, state.start + 1);
    if (state.kind === "mention") {
      // Label precedence: a Ctrl/Cmd+Shift+L popup carries the selection
      // itself as fixedLabel (the search query stays empty); otherwise a
      // Ctrl/Cmd+Enter pick keeps the query as the custom label. The wire
      // stores no other link text — a bare mention renders the target's
      // current name, and the caret rides the resolved label length.
      const customLabel =
        state.fixedLabel !== undefined && state.fixedLabel !== ""
          ? state.fixedLabel
          : context !== undefined && context.withLabel
            ? context.query
            : null;
      if (customLabel !== null && customLabel !== "") {
        const token = {
          type: "mention",
          targetNodeId: picked.id,
          customLabel,
          linkId: uuidv7(),
        } as const;
        applySplice(state.start, end, [token], state.start + customLabel.length);
        el.focus();
        return;
      }
      const token = { type: "mention", targetNodeId: picked.id, linkId: uuidv7() } as const;
      applySplice(
        state.start,
        end,
        [token],
        state.start + mentionProse(token, resolveMentionName).length,
      );
      el.focus();
      return;
    }
    if (state.kind === "tag") {
      void client.assignTag(nodeRef.current.id, picked.id).catch((error: unknown) => {
        console.warn(`[capture] assignTag (${picked.id}) failed:`, error);
      });
      stripTrigger(state.start, end);
      el.focus();
      return;
    }
    if (state.kind === "class") {
      // Plain pick: assign the class, the trigger drops. A Ctrl/Cmd+Enter
      // pick (context.withLabel) is the DIRECT INLINE INSERTION: assign the class AND splice a class_link token at the
      // trigger in one gesture — the same end state as the older two-step
      // flow (assign, then ⌃↵ the checkmarked row to convert). Membership
      // stays; the pill row hides inline-referenced classes.
      void client.assignClass(nodeRef.current.id, picked.id).catch((error: unknown) => {
        console.warn(`[capture] assignClass (${picked.id}) failed:`, error);
      });
      if (context !== undefined && context.withLabel) {
        applySplice(
          state.start,
          end,
          [{ type: "class_link", classId: picked.id }],
          state.start + 1,
        );
        el.focus();
        return;
      }
      stripTrigger(state.start, end);
      el.focus();
      return;
    }
  };

  /**
   * Assigned-class pick from the `+` popup (`NodeSelector`'s `onAssignedPick`
   * — the checkmarked rows that resurface under a matching query; the
   * capture snapshot idiom mirrors commitNodePick for async closes). The
   * gesture set: a PLAIN pick REMOVES the class — the
   * toggle, the row's checkmark reads as its state — AND dissolves every
   * inline class_link to it into plain text (the removal-dissolution
   * ruling: no dangling reference), computed over the post-trigger-strip
   * draft in this one gesture; a Ctrl/Cmd pick SPLICES AN INLINE CLASS
   * LINK at the trigger (the `+` drops, a `class_link` token takes its
   * place). The MEMBERSHIP is untouched by the convert either
   * way — the classes pills are a derived view: a class referenced inline
   * hides its pill automatically (NodePills parses the content), so the
   * link IS the marker; the same class can still wear pill chrome where
   * the content does not reference it.
   */
  const commitAssignedClassPick = (picked: ClientNode, context?: NodePickContext) => {
    const state = capture ?? captureSnapshotRef.current;
    if (state === null || state.kind === "slash") return;
    setCapture(null);
    const el = spanRef.current;
    if (el === null) return;
    const caret = caretOffset(el) ?? state.start + 1;
    const end = state.replaceEnd ?? Math.max(caret, state.start + 1);
    if (context !== undefined && context.withLabel) {
      // Inline class link: no displayText — the link renders the class's
      // current name (re-resolved at every build; the wire stores no text).
      // Membership stays: the pill row hides inline-referenced classes.
      applySplice(
        state.start,
        end,
        [{ type: "class_link", classId: picked.id }],
        state.start + 1,
      );
      el.focus();
      return;
    }
    // The removal ruling: the class goes away AND every
    // inline class_link to it dissolves into plain text — one gesture, never
    // a dangling reference. Computed over the post-trigger-strip DRAFT
    // (applyTextEdit keeps unflushed typing), so the draft stays the single
    // source of truth.
    const base = spliceTokens(
      applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName),
      state.start,
      end,
      [],
      resolveClassName,
      resolveMentionName,
    );
    const dissolved = dissolveClassLinksInAst(base, picked.id, (id) => resolveClassName(id) || id);
    // The unassign MUST land after the strip's local apply — the applier
    // refuses a class.unassign while the content references the class (the
    // no-divergence law), and the strip is what un-references it.
    void commitAst(withCandidateSpans(dissolved.ast as ContentAst), state.start)
      .then(() => client.unassignClass(nodeRef.current.id, picked.id))
      .catch((error: unknown) => {
        console.warn(`[capture] class removal (${picked.id}) failed:`, error);
      });
    el.focus();
  };

  /**
   * The @/#/+ popup closed without a pick (Escape / click outside): keep the
   * trigger char as plain text and hand focus back to the block — unless the
   * click that closed it is focusing something else (another block, the
   * sidebar), in which case the normal blur flow owns the caret. A popup
   * opened over a selection restores that selection instead (nothing was ever
   * deleted).
   */
  const closeNodePicker = () => {
    const state = capture;
    setCapture(null);
    const el = spanRef.current;
    if (el === null || state === null) return;
    const active = document.activeElement;
    const focusInPopup =
      active instanceof HTMLElement && active.closest("[data-editor-companion]") !== null;
    if (focusInPopup || active === null || active === document.body) {
      if (state.replaceEnd !== undefined) {
        selectRange(el, state.start, state.replaceEnd);
      } else {
        el.focus();
        placeCaret(el, state.start + 1);
      }
    }
  };

  // --- typed-link verb gesture --------------------------------------------------

  /**
   * "@" over a selection (the selection toolbar's @
   * button AND the typed sigil share this): the node picker opens with the
   * selected text as its search query; the pick replaces the selection with
   * the mention (Ctrl/Cmd+Enter keeps the text as a custom label). The
   * typed sigil requires the boundary rule (without it the browser
   * default inserts the char); the toolbar button always opens. False when
   * there is no selection to ride.
   *
   * mode "query" (the @ / Ctrl+L contract above) carries the selection as
   * the search query. mode "label" (Ctrl/Cmd+Shift+L, or Shift-/Ctrl-click
   * on the toolbar's @ button) opens with an EMPTY
   * query — the selection is kept as the inserted link's custom label
   * (fixedLabel), never fed to the search. Both render a faint mode banner
   * (hint) above the picker's search field so the pending write is legible.
   */
  const openMentionFromSelection = (
    requireBoundary: boolean,
    mode: "query" | "label" = "query",
  ): boolean => {
    const el = spanRef.current;
    const range = el === null ? null : selectionOffsets(el);
    if (range === null || range.start === range.end) return false;
    const draft = draftRef.current;
    const boundary = isTriggerBoundary(range.start === 0 ? undefined : draft[range.start - 1]!);
    if (requireBoundary && !boundary) return false;
    const selectedText = draft
      .slice(range.start, range.end)
      .replace(/\s+/g, " ")
      .trim();
    if (mode === "label" && selectedText === "") return false;
    const anchor = caretLineAnchor();
    setSelectedAtomKey(null);
    setCapture({
      kind: "mention",
      start: range.start,
      query: mode === "label" ? "" : selectedText,
      index: 0,
      replaceEnd: range.end,
      ...(mode === "label" ? { fixedLabel: selectedText } : {}),
      hint:
        mode === "label"
          ? `Link with custom label "${truncatePickerHint(selectedText)}"`
          : "Replacing selection with link",
      anchor: { top: anchor.top, left: anchor.left },
    });
    return true;
  };

  const openVerb = () => {
    const el = spanRef.current;
    if (el === null) return;
    const range = selectionOffsets(el);
    if (range === null || range.start === range.end) return;
    setCapture(null);
    setVerb({ ...range, ...selectionAnchor() });
  };

  const commitVerb = (verbValue: string | { propertySchemaId: string }, locator: string) => {
    const state = verb;
    if (state === null) return;
    setVerb(null);
    writeVerbMark(state.start, state.end, verbValue, locator);
  };

  /**
   * Apply a typed verb as a parameterized `verb` mark on the covered text
   * runs — text stays editable and deleting the word removes the mark.
   */
  const writeVerbMark = (
    start: number,
    end: number,
    verbValue: string | { propertySchemaId: string },
    locator: string,
  ) => {
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    const covered = proseFromAst(base, resolveClassName, resolveMentionName).slice(start, end);
    if (covered === "") return;
    const mark = {
      type: "verb" as const,
      verb: verbValue,
      ...(locator !== "" ? { metadata: { locator } } : {}),
    };
    const next = withCandidateSpans(domainApplyMark(base, start, end, mark, resolveClassName, resolveMentionName));
    const el = spanRef.current;
    commitAst(next, start + covered.length);
    el?.focus();
  };

  const openLinkUrl = () => {
    const el = spanRef.current;
    if (el === null) return;
    const range = selectionOffsets(el);
    if (range === null || range.start === range.end) return;
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    let initialHref: string | undefined;
    for (const token of base) {
      if (typeof token !== "object" || token === null || (token as { type?: unknown }).type !== "text") continue;
      const link = linkMarkOf((token as { marks?: never }).marks);
      if (link !== undefined) {
        initialHref = link.href;
        break;
      }
    }
    setCapture(null);
    setLinkUrl({ ...range, ...selectionAnchor(), ...(initialHref !== undefined ? { initialHref } : {}) });
  };

  const commitLinkUrl = (href: string) => {
    const state = linkUrl;
    if (state === null) return;
    setLinkUrl(null);
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    const next = domainApplyMark(base, state.start, state.end, { type: "link", href }, resolveClassName, resolveMentionName);
    commitAst(next, state.end);
    spanRef.current?.focus();
  };

  const unlinkLinkUrl = () => {
    const state = linkUrl;
    if (state === null) return;
    setLinkUrl(null);
    storedLinkExitRef.current = false;
    storedLinkExitAtRef.current = null;
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    const next = domainRemoveMark(base, state.start, state.end, "link", resolveClassName, resolveMentionName);
    commitAst(next, state.end);
    spanRef.current?.focus();
  };

  const cancelLinkUrl = () => {
    setLinkUrl(null);
    spanRef.current?.focus();
  };

  /**
   * PG1 create-and-bind, rerouted through the S1 pre-creation modal (creation opens a modal BEFORE any op is written; the
   * instant object/multi create is retired). The typed verb carries in as
   * the name with object/multi pre-selected; on confirm the new schema id
   * binds the mark (the same writeVerbMark as the bind row). The promise
   * settles on create OR cancel so the popover's pending state clears.
   */
  const createAndBindVerb = (verbStr: string, locator: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const state = verb;
      if (state === null) {
        resolve();
        return;
      }
      requestPropertyCreate({
        initialName: verbStr,
        initialType: "object",
        initialMulti: true,
        onCreated: (schemaId) => {
          try {
            writeVerbMark(state.start, state.end, { propertySchemaId: schemaId }, locator);
            setVerb(null);
            resolve();
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
        onCancel: () => resolve(),
      });
    });

  const cancelVerb = () => {
    const state = verb;
    setVerb(null);
    const el = spanRef.current;
    if (el !== null && state !== null) {
      el.focus();
      placeCaret(el, state.end);
    }
  };

  // --- node-link context menu (right-click a mention) -------------------------

  /**
   * Pill mouse gestures: the FIRST click selects the pill — the
   * mousedown only blocks caret placement (the click handler owns selection,
   * so the click of the same gesture can't read as a "second click"); a
   * click on the already-selected pill clears the flash and lets the
   * browser place the caret before/after by half; double-click opens.
   */
  const handleMouseDown = (event: MouseEvent<HTMLSpanElement>) => {
    const el = spanRef.current;
    if (el === null) return;
    const pill = (event.target as HTMLElement).closest?.("[data-atom-key]");
    if (pill === null || pill === undefined || !el.contains(pill)) {
      setSelectedAtomKey(null);
      return;
    }
    const key = (pill as HTMLElement).dataset.atomKey;
    if (key !== selectedAtomKey) {
      // Unselected (or different) pill: no native caret placement; a stale
      // selection on another pill is cleared here, the click re-selects.
      if (selectedAtomKey !== null) setSelectedAtomKey(null);
      event.preventDefault();
      el.focus();
    }
    // Pressing the already-selected pill: default runs — the browser places
    // the caret adjacent (before/after by half), the click clears the flash.
  };

  const handleClick = (event: MouseEvent<HTMLSpanElement>) => {
    const el = spanRef.current;
    if (el === null) return;
    const pill = (event.target as HTMLElement).closest?.("[data-atom-key]");
    if (pill === null || pill === undefined || !el.contains(pill)) return;
    const key = (pill as HTMLElement).dataset.atomKey;
    if (key === undefined) return;
    if (key === selectedAtomKey) {
      // Second click on the selected pill: caret was placed natively.
      setSelectedAtomKey(null);
    } else {
      // First click: the pill becomes the only focus hint.
      setSelectedAtomKey(key);
    }
  };

  const handleDoubleClick = (event: MouseEvent<HTMLSpanElement>) => {
    const el = spanRef.current;
    if (el === null) return;
    const pill = (event.target as HTMLElement).closest?.("[data-atom-key]");
    if (pill === null || pill === undefined || !el.contains(pill)) return;
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    const atom = atomFromKey(editableAtoms(base, resolveClassName, resolveMentionName), (pill as HTMLElement).dataset.atomKey);
    if (atom === null) return;
    event.preventDefault();
    setSelectedAtomKey(null);
    openNode(atom.targetNodeId);
  };

  /**
   * Right-click hit test: the pill element under the pointer is exact;
   * otherwise map the point to a prose offset, then to the mention token
   * covering it. Plain text falls through to the browser menu.
   */
  const handleContextMenu = (event: MouseEvent<HTMLSpanElement>) => {
    const el = spanRef.current;
    if (el === null || linkMenu !== null) return;
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    const atoms = editableAtoms(base, resolveClassName, resolveMentionName);
    const pill = (event.target as HTMLElement).closest?.("[data-atom-key]");
    let atom: EditableAtom | null = null;
    if (pill !== null && pill !== undefined && el.contains(pill)) {
      atom = atomFromKey(atoms, (pill as HTMLElement).dataset.atomKey);
    } else {
      const offset = proseOffsetFromPoint(el, event.clientX, event.clientY);
      if (offset === null) return;
      const span = proseSpans(base, resolveClassName, resolveMentionName).find((s) => s.start <= offset && offset < s.end);
      if (span === undefined) return;
      atom = atoms.find((a) => a.tokenIndex === span.tokenIndex) ?? null;
      // PG1: a right-click on a typed-link word opens the verb editor modal
      // (the bound-verb / create-and-bind surface) — the LinkEditModal's
      // verb field, mirroring the mention pill's "Edit link…" flow.
      if (atom === null) {
        const token = base[span.tokenIndex];
        const verbMark =
          typeof token === "object" && token !== null && (token as { type?: unknown }).type === "text"
            ? verbMarkOf((token as { marks?: never }).marks)
            : undefined;
        if (verbMark !== undefined) {
          const mark = { verb: verbMark.verb, metadata: verbMark.metadata };
          const rawVerb =
            typeof mark.verb === "string"
              ? mark.verb
              : typeof mark.verb === "object" && mark.verb !== null && "propertySchemaId" in mark.verb
                ? (client
                    .listPropertySchemas()
                    .find((schema) => schema.id === (mark.verb as { propertySchemaId: string }).propertySchemaId)
                    ?.name ?? "")
                : "";
          const locator =
            typeof mark.metadata?.locator === "string" ? mark.metadata.locator : "";
          event.preventDefault();
          flush(); // push unflushed typing so the modal writes over the current AST
          openLinkEditor({
            kind: "verb",
            blockId: nodeRef.current.id,
            tokenIndex: span.tokenIndex,
            insertAt: null,
            initialVerb: rawVerb,
            initialLocator: locator,
          });
        }
        return;
      }
    }
    if (atom === null) return;
    // Class chips are atomic like mentions and ride the same link menu —
    // the Convert item flips a class-targeted link between the mention and
    // chip token forms (Edit stays mention-only).
    event.preventDefault();
    setLinkMenu({
      x: event.clientX,
      y: event.clientY,
      tokenIndex: atom.tokenIndex,
      start: atom.start,
      end: atom.end,
      targetNodeId: atom.targetNodeId,
      kind: atom.kind === "chip" ? "chip" : "mention",
    });
  };

  /**
   * The link token the menu was opened on (mention or class chip),
   * re-validated against the freshest state (the menu survives the
   * debounced flush, which rewrites the same prose but could in principle
   * rebase the stream).
   */
  const currentLinkMenuToken = ():
    | { menu: LinkMenuState; token: Record<string, unknown>; kind: "mention" | "chip" }
    | null => {
    const menu = linkMenu;
    if (menu === null) return null;
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    const token = base[menu.tokenIndex];
    if (typeof token !== "object" || token === null) return null;
    const type = (token as { type?: unknown }).type;
    if (type === "mention") {
      return { menu, token: token as Record<string, unknown>, kind: "mention" };
    }
    if (type === "class_link") {
      return { menu, token: token as Record<string, unknown>, kind: "chip" };
    }
    return null;
  };

  /** The menu's mention token, when the menu stands on a mention (Edit). */
  const currentLinkMenuMention = (): { menu: LinkMenuState; token: MentionToken } | null => {
    const hit = currentLinkMenuToken();
    if (hit === null || hit.kind !== "mention") return null;
    return { menu: hit.menu, token: hit.token as unknown as MentionToken };
  };

  /** The visible text a link keeps when unlinked: the one-off wording when
   *  set, else the target's current name (mention title / class display
   *  name — a broken target leaves nothing to keep). */
  const linkKeptText = (token: Record<string, unknown>, kind: "mention" | "chip"): string => {
    const override = kind === "mention"
      ? typeof token.customLabel === "string" ? token.customLabel : undefined
      : typeof token.displayText === "string" ? token.displayText : undefined;
    if (override !== undefined) return override;
    const id = kind === "mention"
      ? (typeof token.targetNodeId === "string" ? token.targetNodeId : "")
      : (typeof token.classId === "string" ? token.classId : "");
    if (id === "") return "";
    return (kind === "mention" ? resolveMentionName(id) : resolveClassName(id)) ?? "";
  };

  /** The class-targeted conversion: a mention of a class node becomes a
   *  class chip, a class chip becomes a mention — same target, the one-off
   *  wording carried across (customLabel ↔ displayText). */
  const convertLink = (): void => {
    const hit = currentLinkMenuToken();
    if (hit === null) return;
    const replacement =
      hit.kind === "mention"
        ? {
            type: "class_link",
            classId: hit.token.targetNodeId,
            ...(typeof hit.token.customLabel === "string" && hit.token.customLabel.length > 0
              ? { displayText: hit.token.customLabel }
              : {}),
          }
        : {
            type: "mention",
            targetNodeId: hit.token.classId,
            ...(typeof hit.token.displayText === "string" && hit.token.displayText.length > 0
              ? { customLabel: hit.token.displayText }
              : {}),
          };
    applySplice(hit.menu.start, hit.menu.end, [replacement], hit.menu.start);
  };

  /** True when the menu's target resolves to a class node — the Convert
   *  item's gate (both directions only make sense for class targets). */
  const linkTargetIsClass = (): boolean => {
    const menu = linkMenu;
    if (menu === null) return false;
    return client.getNode(menu.targetNodeId)?.isClass === true;
  };

  /** "Unlink": replace the link with its visible text (the custom
   *  label when set, else the target's current display name — the link
   *  stores no other text; a broken target drops the link). A class chip
   *  keeps the membership — the pill reappears in the classes row. */
  const unlinkLink = () => {
    const hit = currentLinkMenuToken();
    if (hit === null) return;
    const kept = linkKeptText(hit.token, hit.kind);
    if (kept === "") {
      applySplice(hit.menu.start, hit.menu.end, [], hit.menu.start);
      return;
    }
    applySplice(hit.menu.start, hit.menu.end, [{ type: "text", text: kept }], hit.menu.start + kept.length);
  };

  /** "Remove class" (CLASS CHIPS only): unassign the class AND dissolve every
   *  inline class_link to it into plain text — the removal-dissolution
   *  ruling, one gesture, never a dangling reference. Computed over the
   *  DRAFT (applyTextEdit keeps unflushed typing); the unassign rides after
   *  the content commit — the applier refuses it while the content
   *  references the class. Journal classes refuse with a toast. */
  const removeClassLink = () => {
    const hit = currentLinkMenuToken();
    if (hit === null || hit.kind !== "chip") return;
    const classId = typeof hit.token.classId === "string" ? hit.token.classId : "";
    if (classId === "") return;
    setLinkMenu(null);
    if (refuseClassRemoval(classId)) return;
    const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
    const dissolved = dissolveClassLinksInAst(base, classId, (id) => resolveClassName(id) || id);
    void commitAst(withCandidateSpans(dissolved.ast as ContentAst), hit.menu.start)
      .then(() => client.unassignClass(nodeRef.current.id, classId))
      .catch((error: unknown) => {
        console.warn(`[link-menu] class removal (${classId}) failed:`, error);
      });
  };

  /** "Delete link": drop the link token wholesale. */
  const deleteLink = () => {
    const hit = currentLinkMenuToken();
    if (hit === null) return;
    applySplice(hit.menu.start, hit.menu.end, [], hit.menu.start);
  };

  /** "Edit link…": the page-level LinkEditModal retargets the mention / sets a label. */
  const editLink = () => {
    const hit = currentLinkMenuMention();
    if (hit === null) return;
    flush(); // push unflushed typing so the modal writes over the current AST
    setLinkMenu(null);
    openLinkEditor({
      kind: "node",
      blockId: nodeRef.current.id,
      tokenIndex: hit.menu.tokenIndex,
      insertAt: null,
      initialNodeId: hit.token.targetNodeId,
      initialLabel: hit.token.customLabel ?? "",
      initialEmbedded: hit.token.isEmbedded === true,
    });
  };

  // --- DOM events ---------------------------------------------------------------

  const handleInput = () => {
    const el = spanRef.current;
    if (el === null) return;
    draftRef.current = el.textContent ?? "";
    dirtyRef.current = true;
    setSelectedAtomKey(null);
    if (composingRef.current) {
      // IME composition: track the draft but NEVER schedule a save and never
      // touch the capture popups — intermediate composition text is not
      // content. compositionend commits through this same path.
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      return;
    }
    updateCapture(draftRef.current, caretOffset(el));
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      flush();
    }, SAVE_DEBOUNCE_MS);
  };

  /**
   * IME composition (slice 2): compositionstart suspends the save pipeline
   * (a pending debounce is cancelled — no intermediate composition text ever
   * reaches the op log); compositionend resumes it through the ordinary
   * input path. The remote-edit rehydration effect also stands down while a
   * composition is live, so a sync landing mid-composition queues without
   * clobbering the composing DOM (the next idle rehydrate reconciles).
   */
  const handleCompositionStart = () => {
    composingRef.current = true;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const handleCompositionEnd = () => {
    composingRef.current = false;
    // Commit through the ordinary input path (draft + capture + debounce).
    // Browser event order varies (the trailing input event may precede or
    // follow compositionend) — handleInput is idempotent across both.
    handleInput();
  };

  /**
   * Ctrl/Cmd+C with no selection: the clipboard gets this block's node link
   * (`<origin>/<uuid>`) and a toast confirms it. A range selection falls
   * through to the browser's default text copy.
   */
  const copyNodeLink = () => {
    const name = captureApi.displayName(nodeRef.current.id) ?? "Untitled";
    copyToClipboard(nodeLinkUrl(nodeRef.current.id)).then(
      () => notificationStore.success("Node link copied", name),
      () => notificationStore.error("Couldn't copy", "Clipboard access was denied."),
    );
  };

  /**
   * Insert sanitized plain text at the caret/selection as ordinary prose
   * (the single-line / no-split half of the HTML-paste path): newlines
   * become hard_break tokens through the same projection Shift+Enter uses.
   */
  const insertPlainText = (value: string) => {
    const el = spanRef.current;
    if (el === null) return;
    const range = selectionOffsets(el) ?? {
      start: draftRef.current.length,
      end: draftRef.current.length,
    };
    const tokens = astFromProse(value, []);
    applySplice(range.start, range.end, tokens, range.start + value.length);
    el.focus();
  };

  /**
   * Paste: a clipboard holding a node link (`<origin>/<uuid>` or a bare
   * uuid) that resolves in the local graph becomes a mention token spliced
   * at the caret/selection instead of the raw text; an unresolvable id
   * pastes as raw text. Multi-line plain text splits at the caret — the
   * head keeps the text before the caret plus the first pasted line, each
   * further line becomes its own block right after, and the last line
   * absorbs the tail after the caret (the caret lands at the start of that
   * tail). A line's leading whitespace sets its depth relative to the
   * first pasted line: an indent that extends the previous line's nests
   * under it, so the source outline survives the paste; blank lines (the
   * source's paragraph separators) are dropped, never minted as empty
   * blocks. The whole gesture is ONE write batch — one undo, one worker
   * round-trip.
   *
   * Rich clipboard payloads (slice 2): a text/html payload is SANITIZED to
   * honest plain text first (editor/paste.ts — block boundaries become
   * newlines, script/style content is dropped, nothing executes) and rides
   * the plain-text paths below; the browser's default markup-inserting
   * paste is always suppressed for HTML payloads, so foreign markup never
   * enters the editable. Everything else — single-line plain text, the
   * title row, code blocks, text-property carrier values — keeps the
   * contentEditable default (plain text through the normal draft flow).
   * (Paste events carry no modifier state, so even Ctrl/Cmd+Shift+V takes
   * this path — a bare uuid as plain text is never the useful outcome.)
   */
  const handlePaste = (event: ClipboardEvent<HTMLSpanElement>) => {
    if (event.clipboardData === null) return;
    const html = event.clipboardData.getData("text/html");
    const plainText = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    // Sanitized-or-plain: the HTML payload wins when it carries prose (its
    // markup never reaches the editable); an empty sanitize falls back to
    // the plain-text payload.
    const sanitized = html !== "" ? htmlToPlainText(html) : "";
    const text = sanitized !== "" ? sanitized : plainText;
    const suppressDefault = html !== "";
    const targetId = parseNodeLink(text);
    if (targetId !== null) {
      const name = captureApi.displayName(targetId);
      if (name !== null) {
        const el = spanRef.current;
        if (el === null) return;
        event.preventDefault();
        const range = selectionOffsets(el) ?? {
          start: draftRef.current.length,
          end: draftRef.current.length,
        };
        // Bare mention — the wire stores no link text; the toast and the
        // caret ride the target's resolved name.
        const token = { type: "mention", targetNodeId: targetId, linkId: uuidv7() } as const;
        applySplice(
          range.start,
          range.end,
          [token],
          range.start + mentionProse(token, resolveMentionName).length,
        );
        notificationStore.success("Node link pasted", name);
        el.focus();
        return;
      }
    }
    if (!text.includes("\n")) {
      // Decode explicit Markdown `[label](href)` and HTML `<a>` links into
      // semantic link marks; bare URLs and plain node-link strings keep the
      // default plain-text paste (bare URLs still autolink at render time).
      const shouldDecode = html !== "" || /\[[^\]\n]+\]\(/.test(plainText);
      const inlineSource = html !== "" ? htmlToInlineMarkdown(html) : plainText;
      const decoded = shouldDecode ? decodeInlineMarkdown(inlineSource, { autolinkBareUrls: false }) : [];
      const hasRichMarks = decoded.some((token) => token.type !== "text" || (token.marks?.length ?? 0) > 0);
      if (hasRichMarks) {
        const el = spanRef.current;
        if (el === null) return;
        event.preventDefault();
        const range = selectionOffsets(el) ?? {
          start: draftRef.current.length,
          end: draftRef.current.length,
        };
        const labelLength = decoded.reduce((sum, token) => sum + ("text" in token && typeof token.text === "string" ? token.text.length : 0), 0);
        applySplice(range.start, range.end, decoded, range.start + labelLength);
        return;
      }
      if (suppressDefault) {
        event.preventDefault();
        insertPlainText(text);
      }
      return;
    }
    // Structural no-splits: the title row (it IS the page — the header
    // contract never creates nodes from it), code blocks, and text-property
    // carrier values (their Enter semantics are value-local; a paste there
    // stays plain text). A sanitized HTML payload still must not paste
    // markup — it inserts as plain text instead.
    if (variant === "title" || codeToken !== null || carrierEnter?.carrierOf(nodeRef.current.id) != null) {
      if (suppressDefault) {
        event.preventDefault();
        insertPlainText(text);
      }
      return;
    }
    // Blank lines are paragraph separators in the source text — copy noise
    // for an outliner. Drop them wholesale (trailing AND interior): an
    // interior blank line used to mint an empty block.
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    if (lines.length < 2) {
      // One visual line ("only\n", "\n\n") — the default paste for plain
      // text; a plain-text insert for sanitized HTML.
      if (suppressDefault) {
        event.preventDefault();
        insertPlainText(text);
      }
      return;
    }
    const el = spanRef.current;
    if (el === null) return;
    event.preventDefault();
    const currentId = nodeRef.current.id;
    const range = selectionOffsets(el) ?? {
      start: draftRef.current.length,
      end: draftRef.current.length,
    };
    // The head write supersedes the debounced flush — clear it so the
    // unmount flush can't overwrite the split (same as the Enter split).
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    dirtyRef.current = false;
    const baseParentId = nodeRef.current.parentId;
    const draft = draftRef.current;
    const base = applyTextEdit(committedRef.current, draft, resolveClassName, resolveMentionName);
    // Each line's leading whitespace is structure (see the depth stack
    // below), not content — the first line's indent sets the base level.
    const entries = lines.map((line) => {
      const indent = /^[ \t]*/.exec(line)![0];
      return { indent, text: line.slice(indent.length) };
    });
    // Head: keep [0, caret) and replace the selection with the first line.
    const head = spliceTokens(base, range.start, draft.length, astFromProse(entries[0]!.text, []), resolveClassName, resolveMentionName);
    // Tail: everything after the selection; it rides the LAST pasted line.
    const tail = spliceTokens(base, 0, range.end, [], resolveClassName, resolveMentionName);
    const headCommitted = withCandidateSpans(head);
    committedRef.current = headCommitted;
    const lastEntry = entries[entries.length - 1]!;
    // The last line PREPENDS to the tail (spliceTokens merges adjacent text
    // runs, so "Y" + "def" stores as one "Ydef" run).
    const last = spliceTokens(tail, 0, 0, astFromProse(lastEntry.text, []), resolveClassName, resolveMentionName);
    // Depth: a line whose indent EXTENDS the previous line's becomes its
    // child; the base level (the first line's indent) stays sibling to the
    // current block. The ancestor stack holds one entry per level above
    // the base, innermost on top; the bottom entry is always the latest
    // base-level line (the current block itself, for the first of them).
    const creates: CreateObjectInput[] = [];
    const stack: Array<{ indent: string; id: string }> = [
      { indent: entries[0]!.indent, id: currentId },
    ];
    for (let i = 1; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const id = uuidv7();
      const top = () => stack[stack.length - 1]!;
      // A line nests under the top only while its indent EXTENDS the
      // top's; recomputed after every pop (the top changes as the stack
      // unwinds).
      const extendsTop = (): boolean =>
        entry.indent.length > top().indent.length && entry.indent.startsWith(top().indent);
      // Unwind levels the new line neither extends nor matches.
      let lastPopped: { indent: string; id: string } | undefined;
      while (stack.length > 1 && !extendsTop() && entry.indent !== top().indent) {
        lastPopped = stack.pop();
      }
      let createParentId: string | null;
      let afterId: string | undefined;
      if (extendsTop()) {
        // Child of the current top — or its next sibling when the unwind
        // popped the previous child at this level (lastPopped).
        createParentId = top().id;
        afterId = lastPopped?.id;
        stack.push({ indent: entry.indent, id });
      } else if (stack.length > 1 && entry.indent === top().indent) {
        // Sibling of the top line: same parent, anchored right after it.
        createParentId = stack[stack.length - 2]!.id;
        afterId = top().id;
        stack[stack.length - 1] = { indent: entry.indent, id };
      } else {
        // Base level — sibling of the current block, after the previous
        // base-level line.
        createParentId = baseParentId;
        afterId = top().id;
        stack[0] = { indent: entry.indent, id };
      }
      // afterId chaining keeps fractional sibling order — and is only
      // meaningful under a parent, so root-level creates drop it (same as
      // the plain createObject path).
      creates.push({
        id,
        parentId: createParentId,
        contentAst: i === entries.length - 1 ? withCandidateSpans(last) : withCandidateSpans(astFromProse(entry.text, [])),
        ...(createParentId !== null && afterId !== undefined ? { afterId } : {}),
      });
    }
    // One write batch: the head update + every create journal as ONE undo
    // entry ("Undo paste") and ride ONE worker RPC (the per-block awaited
    // chain this replaced repainted the outline one block at a time).
    const ops: ClientWriteOp[] = [
      { kind: "update", id: currentId, fields: { contentAst: headCommitted } },
      ...creates.map((input) => ({ kind: "create" as const, input })),
    ];
    void client
      .applyOps(ops, { verb: "paste" })
      .then((ids) => {
        const lastId = ids[ids.length - 1];
        if (lastId !== undefined) requestFocus(lastId, lastEntry.text.length);
      });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    // A live IME composition owns the keyboard — every key (Enter,
    // Backspace, arrows, Escape) belongs to the input method, never to the
    // editor's gestures (slice 2).
    if (event.nativeEvent.isComposing) return;
    // Slash popup keys (the editor keeps the caret; the popup is visual).
    // The @/#/+ node pickers own their keyboard handling inside the popup's
    // search input — nothing to intercept here while one of those is open.
    if (capture !== null && capture.kind === "slash") {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setCapture({
          ...capture,
          index: Math.max(0, Math.min(capture.index + delta, Math.max(captureItems.length - 1, 0))),
        });
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        commitCapture(captureItems[Math.min(capture.index, captureItems.length - 1)], event.shiftKey);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setCapture(null);
        return;
      }
    }
    const mod = event.metaKey || event.ctrlKey;
    // Alt+Shift+↑/↓ reorders the block among its siblings without
    // dragging (the MOVE_UP/MOVE_DOWN chords). The caret stays in the
    // editor; the write is one object.move per press.
    if (event.altKey && event.shiftKey && !mod && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      const id = nodeRef.current.id;
      const position = positions.get(id);
      if (position === undefined) return;
      const parentId = position.parentId ?? rootId;
      const siblings = client.getChildren(parentId);
      const index = siblings.findIndex((sibling) => sibling.id === id);
      if (index < 0) return;
      const plan = planReorder({
        blockId: id,
        placement: {
          parentId,
          previousSiblingId: index > 0 ? siblings[index - 1]!.id : null,
          nextSiblingId: index < siblings.length - 1 ? siblings[index + 1]!.id : null,
        },
        direction: event.key === "ArrowUp" ? "up" : "down",
      });
      if (plan.kind === "noop") return; // already first/last, or date-chain lock
      void executeIntentOps(plan.ops).catch((error: unknown) => {
        console.warn(`[outliner] reorder (${id}) failed:`, error);
      });
      return;
    }
    // Atomic pill gestures — a selected pill (or a caret adjacent to one)
    // owns Backspace/Delete/arrows before any other branch (the
    // pill is one logical unit). The caret never sits inside a pill, so
    // "adjacent" means: Backspace with the caret at a pill's end, Delete at
    // a pill's start, arrows onto either boundary.
    if (!event.nativeEvent.isComposing) {
      const selected = currentAtom();
      if (selected !== null) {
        const key = event.key;
        if (key === "Backspace" || key === "Delete") {
          event.preventDefault();
          deleteAtom(selected);
          return;
        }
        if (key === "Enter" && !event.shiftKey && !mod) {
          event.preventDefault();
          setSelectedAtomKey(null);
          openNode(selected.targetNodeId);
          return;
        }
        if (key === "ArrowRight") {
          event.preventDefault();
          setSelectedAtomKey(null);
          const el = spanRef.current;
          if (el !== null) placeCaret(el, selected.end);
          return;
        }
        if (key === "ArrowLeft") {
          event.preventDefault();
          setSelectedAtomKey(null);
          const el = spanRef.current;
          if (el !== null) placeCaret(el, selected.start);
          return;
        }
        if (key === "Escape") {
          setSelectedAtomKey(null);
          return;
        }
        // Any other key clears the visual selection; editing continues at
        // the caret (arrows included — a word-jump must not keep the flash).
        if (key.startsWith("Arrow") || !mod) setSelectedAtomKey(null);
      } else if (!mod) {
        const el = spanRef.current;
        const caret = el === null ? null : caretOffset(el);
        if (el !== null && caret !== null) {
          const base = applyTextEdit(committedRef.current, draftRef.current, resolveClassName, resolveMentionName);
          // Trailing-edge exit gesture: plain Right arrow at the outer end of
          // a link keeps the caret in place and sets local stored-mark exit
          // so the next typed character does not join the link.
          if (event.key === "ArrowRight" && isAtLinkTrailingEdge(base, caret, resolveClassName, resolveMentionName)) {
            event.preventDefault();
            storedLinkExitRef.current = true;
            storedLinkExitAtRef.current = caret;
            return;
          }
          const atoms = editableAtoms(base, resolveClassName, resolveMentionName);
          // Shift+arrows are TEXT SELECTION: they extend across a pill
          // boundary like any other range (the boundary-only selection
          // model) — only a collapsed-caret arrow selects the atom.
          if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && !event.shiftKey) {
            const hit =
              event.key === "ArrowRight"
                ? atoms.find((a) => a.start === caret)
                : atoms.find((a) => a.end === caret);
            if (hit !== undefined) {
              event.preventDefault();
              setSelectedAtomKey(atomKey(hit));
              return;
            }
          } else if (event.key === "Backspace" || event.key === "Delete") {
            const hit =
              event.key === "Backspace"
                ? atoms.find((a) => a.end === caret)
                : atoms.find((a) => a.start === caret);
            if (hit !== undefined) {
              event.preventDefault();
              deleteAtom(hit);
              return;
            }
          }
        }
      }
    }
    // Arrow navigation across blocks — the edit session hands to the
    // adjacent VISIBLE block (folded subtrees contribute no rows). Up/Down
    // keep the browser's within-text line movement and only intercept on
    // the first/last VISUAL line (rect-probed; unmeasurable platforms read
    // as a boundary, jsdom included). Shift (text selection) and Alt
    // (history) stay on the browser default; the pill branches above keep
    // their priority (an arrow onto an adjacent pill selects it, it does
    // not jump blocks). The title row is the page's top: ↓ (and → at its
    // end) enter the first block, ↑ on the first top-level block hands the
    // caret UP to the title.
    if (
      capture === null &&
      !mod &&
      !event.altKey &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      const el = spanRef.current;
      const caret = el === null ? null : caretOffset(el);
      if (el !== null && caret !== null) {
        const draft = draftRef.current;
        const id = nodeRef.current.id;
        // Caret on the first/last rendered line of the editor (zero-height
        // or unmeasurable rects count as a boundary — single-line blocks
        // are always both).
        const onFirstLine = () => {
          const caretRect = caretClientRect(el);
          const firstRect = proseOffsetRect(el, 0);
          return firstRect === null || caretRect === null || caretRect.top <= firstRect.top + 1;
        };
        const onLastLine = () => {
          const caretRect = caretClientRect(el);
          const lastRect = proseOffsetRect(el, el.textContent?.length ?? 0);
          return lastRect === null || caretRect === null || caretRect.bottom >= lastRect.bottom - 1;
        };
        const handUp = (caretAt: CaretPlacement) => {
          event.preventDefault();
          if (variant === "title") return; // the title is the top of the page
          const prev = previousBlockId(id);
          if (prev !== null) {
            requestFocus(prev, caretAt);
          } else if (positions.get(id)?.parentId === rootId) {
            // The first top-level block: ↑ hands the caret to the header.
            requestFocus(rootId, "end");
          }
        };
        const handDown = (caretAt: CaretPlacement) => {
          event.preventDefault();
          if (variant === "title") {
            const first = firstBlockId();
            if (first !== null) requestFocus(first, caretAt);
            return;
          }
          const next = nextBlockId(id);
          if (next !== null) requestFocus(next, caretAt);
        };
        if (event.key === "ArrowUp" && onFirstLine()) handUp("start");
        else if (event.key === "ArrowDown" && onLastLine()) handDown("start");
        else if (event.key === "ArrowLeft" && caret === 0) handUp("end");
        else if (event.key === "ArrowRight" && caret === draft.length) handDown("start");
      }
    }
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      // Cmd/Ctrl+Enter: the task-state cycle (not a
      // task -> task+Pending -> task+Done -> not a task; see taskCycle.ts).
      // Shift stays out so Cmd+Shift+Enter keeps Shift+Enter's hard-break
      // newline semantics. While a slash popup is open, the Enter branch
      // above already committed the popup and returned — the popup's commit
      // wins over the cycle by design.
      if (key === "enter" && !event.shiftKey) {
        // No task cycle on the page node itself (the title row).
        if (variant === "title") return;
        event.preventDefault();
        const id = nodeRef.current.id;
        void cycleTaskState(client, id).catch((error: unknown) => {
          console.warn(`[editor] task cycle (${id}) failed:`, error);
        });
        return;
      }
      if (key === "b" || key === "i" || (key === "x" && event.shiftKey)) {
        event.preventDefault();
        toggleMark(key === "b" ? "bold" : key === "i" ? "italic" : "strike");
        return;
      }
      if (key === "k") {
        event.preventDefault();
        if (event.shiftKey) openLinkUrl();
        else openVerb();
        return;
      }
      // Ctrl/Cmd+L over a selection: the @ gesture — the picker opens with
      // the selected text as its search query and the pick replaces the
      // selection. Ctrl/Cmd+Shift+L instead searches with an EMPTY query
      // and keeps the selected text as the inserted link's custom label.
      // Without a selection neither intercepts (the browser keeps Ctrl+L).
      if (key === "l") {
        const el = spanRef.current;
        const range = el === null ? null : selectionOffsets(el);
        if (range !== null && range.start !== range.end) {
          const opened = event.shiftKey
            ? openMentionFromSelection(false, "label")
            : openMentionFromSelection(true, "query");
          if (opened) event.preventDefault();
        }
        return;
      }
      if (key === "c" && !event.shiftKey) {
        const el = spanRef.current;
        const range = el === null ? null : selectionOffsets(el);
        if (range === null || range.start === range.end) {
          event.preventDefault();
          copyNodeLink();
          return;
        }
      }
    }
    // `@` over a selection: the browser default would delete the selected
    // text and insert the sigil — instead the node picker opens with the
    // selected text as its search query, and the pick replaces the selection
    // with the mention (Ctrl/Cmd+Enter keeps the text as a custom label).
    // Same boundary rule as the collapsed-caret trigger; without it the
    // default runs unchanged.
    if (event.key === "@" && !mod && !event.altKey) {
      const range = (() => {
        const el = spanRef.current;
        return el === null ? null : selectionOffsets(el);
      })();
      if (range !== null && range.start !== range.end) {
        if (openMentionFromSelection(true)) {
          event.preventDefault();
        }
        return;
      }
    }
    // Markdown shortcut: `**` typed over a selection toggles bold on it (the
    // asterisks are swallowed). The first "*" stashes the range; a second
    // "*" while the range is unchanged toggles.
    if (event.key === "*" && !mod && !event.altKey) {
      const el = spanRef.current;
      const range = el === null ? null : selectionOffsets(el);
      if (range !== null && range.start !== range.end) {
        event.preventDefault();
        const pending = starRef.current;
        if (pending !== null && pending.start === range.start && pending.end === range.end) {
          starRef.current = null;
          toggleMark("bold");
        } else {
          starRef.current = range;
        }
        return;
      }
    }
    if (event.key !== "Shift") starRef.current = null;
    if (event.key === "Enter") {
      if (event.shiftKey) return; // the newline is allowed; flush stores hard_break
      event.preventDefault();
      flush();
      if (variant === "title") {
        // The title IS the page node: Enter commits and leaves edit mode —
        // it never splits the title and never creates a body block.
        spanRef.current?.blur();
        return;
      }
      const el = spanRef.current;
      const range = el === null ? null : selectionOffsets(el);
      const caret = range === null ? null : range.start;
      const draft = draftRef.current;
      const parentId = nodeRef.current.parentId;
      const currentId = nodeRef.current.id;
      const base = applyTextEdit(committedRef.current, draft, resolveClassName, resolveMentionName);
      // A live range selection is cut first (the browser default is
      // prevented): every branch below works over the cut text and the split
      // lands at the range start.
      const cut =
        range !== null && range.start !== range.end
          ? spliceTokens(base, range.start, range.end, [], resolveClassName, resolveMentionName)
          : base;
      // Text-property carriers: multi Enter registers the new
      // sibling as the next VALUE; single Enter nests the new block as a
      // CHILD of the carrier (the value's lines). Ordinary blocks: the
      // default outliner semantics below.
      const carrier = carrierEnter?.carrierOf(currentId) ?? null;
      if (cut !== base) {
        // The cut commits BEFORE the fresh children read below so the
        // create lands after it (worker messages apply in send order).
        void client.updateObject(currentId, { contentAst: withCandidateSpans(cut) });
      }
      void (async () => {
        // FRESH children read (the getChildrenFresh contract): the
        // structural branches below must not ride the render cache — a cold
        // getChildren key answers the [] default and an end-of-text Enter on
        // a block WITH children wrongly takes the sibling branch. Browser-
        // only hazard: the in-process client's reads are always fresh, so
        // the suites alone could not see it (the ghost-fix act() trap).
        const childrenNow = await client.getChildrenFresh(currentId);
        const plan = planEnter(
          {
            blockId: currentId,
            parentId,
            cut,
            caret,
            childIds: childrenNow.map((child) => child.id),
            carrier,
            rootEnterNests,
            newId: uuidv7(),
          },
          intentResolvers,
        );
        if (plan.kind === "noop") return;
        if (caret !== null && caret < proseFromAst(cut, resolveClassName, resolveMentionName).length && (caret > 0 || rootEnterNests)) {
          // MID-TEXT: the head write supersedes the debounced flush — clear
          // it so the unmount flush can't overwrite the split, and adopt the
          // head as the committed base (the exit echo reads it).
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          dirtyRef.current = false;
          const headOp = plan.ops[0];
          if (headOp !== undefined && headOp.kind === "update") {
            committedRef.current = headOp.fields.contentAst as ContentAst;
          }
        }
        await executeIntentOps(plan.ops);
        const created = plan.ops.find((op) => op.kind === "create");
        if (carrier?.multi === true && created !== undefined && created.kind === "create" && created.input.id !== undefined) {
          registerCarrierValue(client, carrier, created.input.id);
        }
        if (plan.caret !== null) requestFocus(plan.caret.blockId, plan.caret.at);
      })().catch((error: unknown) => {
        console.warn(`[editor] enter split (${nodeRef.current.id}) failed:`, error);
      });
      return;
    }
    if (event.key === "Backspace" && variant !== "title") {
      const el = spanRef.current;
      const text = el?.textContent ?? "";
      const caret = el === null ? null : caretOffset(el);
      const id = nodeRef.current.id;
      if (text !== "") {
        if (caret === 0) {
          // START OF TEXT: merge this block into the previous one when
          // the guard allows (same-parent childless, or an only-child into
          // its parent); otherwise the key does nothing.
          event.preventDefault();
          mergeIntoPrevious(id);
        }
        return; // ordinary in-text deletion
      }
      event.preventDefault();
      const children = client.getChildren(id);
      const position = positions.get(id);
      const plan = planBackspaceOnEmpty({
        blockId: id,
        parentId: nodeRef.current.parentId,
        childIds: children.map((child) => child.id),
        previousSiblingId: position?.previousSiblingId ?? null,
      });
      if (plan.kind === "noop") return;
      // Childless: flush first — it clears the block when the draft was
      // just emptied (the update must land before the delete).
      if (children.length === 0) flush();
      void (async () => {
        await executeIntentOps(plan.ops);
        if (plan.caret !== null) requestFocus(plan.caret.blockId, plan.caret.at);
      })().catch((error: unknown) => {
        console.warn(`[editor] backspace delete (${id}) failed:`, error);
      });
      return;
    }
    if (event.key === "Delete" && variant !== "title") {
      const el = spanRef.current;
      const caret = el === null ? null : caretOffset(el);
      if (caret === null || caret !== draftRef.current.length) return; // mid-text: browser default
      event.preventDefault();
      mergeNextInto(nodeRef.current.id);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const id = nodeRef.current.id;
      const position = positions.get(id);
      // The reparent remounts this row under a different parent — React
      // drops the component instance and its edit state with it — so the
      // caret offset is captured NOW and the edit session is re-requested
      // on the moved block. The request fires EAGERLY (not after the move
      // resolves): the durable pending-edit intent (outliner context)
      // survives until the remount, so the refocus no longer serializes on
      // the round-trip and the post-move instance consumes it in either
      // message order. Indenting never leaves edit mode.
      const el = spanRef.current;
      const caretAt = el === null ? null : caretOffset(el);
      const refocus = () => requestFocus(id, caretAt ?? "end");
      // Move failure: no remount is coming to consume the intent — drop it
      // (and the transient request, when still ours) so a later unrelated
      // remount can't spring edit mode.
      const abandonRefocus = () => {
        takePendingEdit(id);
        if (focusRequest?.id === id) acknowledgeFocus();
      };
      if (!event.shiftKey) {
        // Indent: under the previous sibling (append as its last child).
        const target = position?.previousSiblingId;
        const plan = planIndent({
          blockId: id,
          placement: {
            parentId: position?.parentId ?? null,
            previousSiblingId: target ?? null,
            nextSiblingId: null,
          },
          previousSiblingId: target ?? null,
        });
        if (plan.kind === "noop") return; // page-level edge / date-chain lock
        refocus();
        void executeIntentOps(plan.ops).catch((error: unknown) => {
          console.warn(`[outliner] indent (${id} → ${target ?? "?"}) failed:`, error);
          abandonRefocus();
        });
        return;
      }
      // Outdent: to the grandparent, placed right after the current parent.
      // treeEditMode device setting: "logical" (default) additionally moves
      // the block's subsequent siblings under it (category grouping);
      // "direct" moves only the block.
      const parentId = position?.parentId;
      const grandParentId = position?.grandParentId;
      const mode = readDeviceSetting<"direct" | "logical">("treeEditMode", "logical");
      const siblings =
        parentId === undefined || parentId === null ? [] : client.getChildren(parentId);
      const index = siblings.findIndex((sibling) => sibling.id === id);
      const followers = index >= 0 ? siblings.slice(index + 1).map((sibling) => sibling.id) : [];
      const plan = planOutdent({
        blockId: id,
        placement: {
          parentId: parentId ?? null,
          previousSiblingId: position?.previousSiblingId ?? null,
          nextSiblingId: null,
        },
        grandParentId: grandParentId ?? null,
        followerIds: followers,
        mode,
      });
      if (plan.kind === "noop") return; // page-level edge / date-chain lock
      refocus();
      void executeIntentOps(plan.ops).catch((error: unknown) => {
        console.warn(`[outliner] outdent (${id} → ${grandParentId ?? "?"}) failed:`, error);
        abandonRefocus();
      });
    }
  };

  const codeToken = codeTokenOf(node.contentAst);

  return (
    <span ref={rootRef} className="nt-editor-root">
      {foreignLease !== null && !leaseNoticeDismissed && (
        <EditLeaseNotice onDismiss={() => setLeaseNoticeDismissed(true)} />
      )}
      {remotePeers.length > 0 && (
        <span className="nt-remote-presence" aria-label="Peers editing this block">
          {remotePeers.map((peer) => (
            <span
              key={`${peer.actorId}:${peer.deviceId}`}
              className="nt-remote-presence__caret"
              data-typing={peer.typing === true || undefined}
              title={`${peer.displayName ?? "Peer"}${peer.anchor !== null && peer.head !== null && peer.anchor !== peer.head ? ` · selection ${peer.anchor}–${peer.head}` : ""}`}
            >
              {peer.displayName ?? "Peer"}
            </span>
          ))}
        </span>
      )}
      {codeToken !== null ? (
        <CodeBlockEditor node={node} client={client} onExit={onExitEdit} />
      ) : (
      <span
        ref={spanRef}
        className="nt-block-text"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="Block content"
        // -1: script-focusable (and jsdom-focusable) without entering tab order.
        tabIndex={-1}
        spellCheck={false}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onMouseDown={handleMouseDown}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        onBlur={(event) => {
          flush();
          // Focus moved into a surface that belongs to the edit session
          // (the verb popover, rendered inside the root, or a portaled
          // editor companion such as the link edit modal) — stay in edit
          // mode; anything else ends the session (and closes the popups).
          const nextTarget = event.relatedTarget as Node | null;
          if (nextTarget !== null) {
            if (rootRef.current !== null && rootRef.current.contains(nextTarget)) return;
            if (
              nextTarget instanceof Element &&
              nextTarget.closest("[data-editor-companion]") !== null
            ) {
              return;
            }
          }
          setCapture(null);
          setVerb(null);
          setSelectedAtomKey(null);
          onExitEdit(committedRef.current);
        }}
      />
      )}
      {codeToken === null && (
      <FloatingToolbar
        rootRef={rootRef}
        activeMarks={new Set(activeMarks)}
        onToggleMark={toggleMark}
        onMention={(mode) => {
          openMentionFromSelection(false, mode);
        }}
        onVerb={openVerb}
        onLinkUrl={openLinkUrl}
      />
      )}
      {capture !== null &&
        (capture.kind === "slash" ? (
          <TriggerPopup
            position={caretLineAnchor()}
            query={capture.query}
            selectedIndex={Math.min(capture.index, Math.max(captureItems.length - 1, 0))}
            onHighlightChange={(index) =>
              setCapture((current) =>
                current !== null && current.kind === "slash" ? { ...current, index } : current,
              )
            }
            onSelectCommand={(commandId) => {
              const state = capture;
              const el = spanRef.current;
              setCapture(null);
              if (state === null || el === null) return;
              const caret = caretOffset(el);
              if (caret === null) return;
              runSlashCommand(commandId, state.start, caret, state.query);
            }}
            onClose={() => setCapture(null)}
          />
        ) : (
          <NodeSelector
            client={client}
            anchorRect={capture.anchor ?? null}
            searchMode={capture.kind === "mention" ? "all" : capture.kind === "tag" ? "pages" : "classes"}
            scopeTabs={capture.kind === "mention"}
            excludeNodeId={nodeRef.current.id}
            initialSearchQuery={capture.kind === "mention" ? capture.query : ""}
            // The relation's current members: assigned rows carry the
            // checkmark and re-surface under a matching query (they hide
            // from the empty-query browse — the candidate set is what can
            // still be added). The `+` popup's assigned rows report through
            // onAssignedPick (toggle / convert-to-inline); `#`'s acknowledge
            // idempotently.
            nodes={
              capture.kind === "mention"
                ? undefined
                : (capture.kind === "class"
                    ? (client.getNode(nodeRef.current.id)?.classIds ?? [])
                    : (client.getNode(nodeRef.current.id)?.tagIds ?? [])
                  )
                    .map((id) => client.getNode(id))
                    .filter((n): n is ClientNode => n !== undefined)
            }
            searchPlaceholder={
              capture.kind === "mention"
                ? "Search pages and blocks…"
                : capture.kind === "tag"
                  ? "Search pages…"
                  : "Search classes…"
            }
            onClose={closeNodePicker}
            onAdd={commitNodePick}
            onAssignedPick={capture.kind === "class" ? commitAssignedClassPick : undefined}
            hint={capture.kind === "mention" ? capture.hint : undefined}
          />
        ))}
      {templateStage !== null && (
        <TemplateListPopup
          position={caretLineAnchor()}
          client={client}
          ensure={() => ensureTemplateFamily?.() ?? Promise.resolve()}
          initialQuery={templateStage.filter}
          onPick={(templateId) => {
            closeStagePopup();
            templateInstantiator.begin(templateId);
          }}
          onClose={() => {
            const stage = templateStageRef.current;
            clearStage();
            const el = spanRef.current;
            if (el !== null) {
              el.focus();
              placeCaret(el, stage?.start ?? 0);
            }
          }}
        />
      )}
      {templateInstantiator.dialog}
      {datePick !== null && (
        <>
          {/* Zero-size fixed anchor at the caret line (viewport coords) —
              the popup flips/clamps from there via its viewport positioner. */}
          <span
            ref={(el) => {
              dateAnchorRef.current = el;
            }}
            aria-hidden="true"
            style={{
              position: "fixed",
              top: datePick.anchor.top,
              left: datePick.anchor.left,
              width: 0,
              height: 0,
              pointerEvents: "none",
            }}
          />
          <DatePickerPopup
            value={{ isRange: false, start: null, end: null }}
            onCommit={(value) => {
              // Day precision only (range/time chrome off): a point commit.
              if (!("iso" in value)) return;
              const iso = value.iso;
              const ids = chainNodeIds(iso);
              const insertAt = datePick.insertAt;
              datePickCommittedRef.current = true;
              return client.ensureDateChain(iso).then(() => {
                // Bare mention: the pill renders the date node's
                // setting-formatted name — the wire stores no captured text.
                const token = { type: "mention", targetNodeId: ids.day, linkId: uuidv7() } as const;
                applySplice(
                  insertAt,
                  insertAt,
                  [token],
                  insertAt + mentionProse(token, resolveMentionName).length,
                );
              });
            }}
            onClose={() => {
              const pick = datePick;
              const committed = datePickCommittedRef.current;
              setDatePick(null);
              // The popup held the focus while open: Escape / outside close
              // hands it back to the block (after a commit the splice already
              // landed the caret — no refocus clobber).
              if (committed) return;
              const el = spanRef.current;
              if (el !== null) {
                el.focus();
                placeCaret(el, pick.insertAt);
              }
            }}
            anchorRef={dateAnchorRef}
            firstDayOfWeek={1}
            precision="day"
            allowRange={false}
            allowTime={false}
          />
        </>
      )}
      {linkMenu !== null && (
        <NodeLinkContextMenu
          state={linkMenu}
          client={client}
          kind={linkMenu.kind}
          onClose={() => setLinkMenu(null)}
          onOpen={(id) => {
            setLinkMenu(null);
            openNode(id);
          }}
          onOpenInSidebar={(id) => {
            setLinkMenu(null);
            openInSidebar(id);
          }}
          onEdit={linkMenu.kind === "mention" ? editLink : undefined}
          onConvert={
            linkTargetIsClass()
              ? () => {
                  setLinkMenu(null);
                  convertLink();
                }
              : undefined
          }
          convertLabel={
            linkMenu.kind === "chip" ? "Convert to link" : "Convert to class chip"
          }
          onUnlink={unlinkLink}
          onRemoveClass={linkMenu.kind === "chip" ? removeClassLink : undefined}
          onDelete={deleteLink}
        />
      )}
      {verb !== null && (
        <VerbPopover
          top={verb.top}
          left={verb.left}
          schemas={client.listPropertySchemas()}
          onBind={(schemaId, verbStr, locator) => {
            setVerb(null);
            writeVerbMark(verb.start, verb.end, { propertySchemaId: schemaId }, locator);
          }}
          onCreateAndBind={createAndBindVerb}
          onSubmit={commitVerb}
          onCancel={cancelVerb}
        />
      )}
      {linkUrl !== null && (
        <ExternalLinkPopover
          top={linkUrl.top}
          left={linkUrl.left}
          initialHref={linkUrl.initialHref}
          onSubmit={commitLinkUrl}
          onUnlink={linkUrl.initialHref !== undefined ? unlinkLinkUrl : undefined}
          onCancel={cancelLinkUrl}
        />
      )}
    </span>
  );
}
