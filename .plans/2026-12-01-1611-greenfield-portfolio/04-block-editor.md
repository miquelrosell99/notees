# 4. Block editor

[Portfolio](plan.md) · **Status:** PARKED · **Priority:**
characterization-led refactor; framework replacement is out of scope

**Reconciliation 2026-12-23:** No extraction slice has landed; the per-block
editor remains the implementation. Parked in `.agents/parked-decisions.md`
— un-park when the editor blocks a shipped feature or characterization
shows a concrete defect; any framework question requires a per-block proof
of concept and an owner decision first.

## Goal and current-state evidence

Extract a headless, testable editor kernel from the working per-block editor,
then harden gestures, IME, paste, capture, and anchored reorder without changing
the content model.

Port corpus: `apps/web/src/features/block-editor/BlockTextEditor.tsx`,
`apps/web/src/editor/{prose,edit-apply,marks,caret,selection,editable-dom}.ts`,
anchor carriers on `object.create`/`object.move`, and
`apps/web/src/core/undo-journal.ts`. The original proposal identifies four
layers and the shipped keyboard contract; slice 0 records actual behavior.

## Architecture decisions

1. **Token kernel:** pure `prose ⇄ contentAst`, structural diff, mark splitting,
   and atomic-token rules, with exhaustive round trips.
2. **Intent engine:** pure `(tree snapshot, caret, gesture) → {ops, inverseOps,
   caret} | Noop(reason)`. Ids needed by an intent are allocated before the pure
   planning call. Write guards reuse domain predicates rather than copied UI
   rules.
3. **DOM adapter:** one contenteditable per block, selection/offset mapping,
   IME composition, paste normalization, and a capture-trigger registry.
4. **React shell:** rows, cross-row focus, virtualization, and kit-only chrome.

The op log remains authoritative. Typing uses draft refs and debounced saves;
composition suspends flush. Rich tokens are atomic: a destructive selection that
covers one removes the whole token only after the normal editing gesture, while
a partial text splice never flattens or cuts its internal structure.

The custom per-block editor remains the implementation for these slices. The
earlier blanket rejection of ProseMirror/Lexical is narrowed: their collaboration
features are unnecessary, but their IME, selection, paste, and accessibility
machinery is relevant. Any future framework decision requires a per-block
proof-of-concept comparing token round trips, browser behavior, bundle cost, and
accessibility, followed by an owner decision.

## Undo and remote-change contract

Each structural intent computes inverse ops from the same before-state snapshot,
including prior content, parents, anchors, classes, and property values. Undo
submits those inverses as new local ops; it never restores DOM snapshots or
rewrites history. If a remote edit arrives first, ordinary LWW decides the new
undo write—undo must not revert unrelated remote state. Failed or empty op
batches do not create journal entries. Text undo inside the debounce window
stays local; crossing a structural boundary uses the journal.

## Non-goals

- No giant multi-block contenteditable, intra-block CRDT, foreign document model,
  or rich-token text flattening.
- No fractional ordering or TreeCrdt prerequisite. That remains an owner-gated
  protocol batch with fixtures and client lockstep.
- No framework swap inside the extraction slices.

## Slices and acceptance gates

### 0. Browser and kernel characterization

Record golden token round trips and gesture → op batch → replayed tree cases.
Build a real-browser matrix covering Chromium, Firefox, and WebKit for caret
boundaries, Backspace/Enter, selection across tokens, IME composition/cancel,
mobile keyboards, paste, drag, blur/unmount flush, remote refresh, and offline
retry. Screenshot probes supplement but never replace these tests.

### 1. Extract token kernel and intent engine

The existing suite passes unchanged. Enter at start/middle/end, Backspace merge,
empty-block child promotion, Tab/Shift-Tab, Shift-Enter, and illegal date-chain
or embedding moves produce the recorded ops or typed `Noop(reason)`. Golden ops
replay through the real appliers and converge to the expected tree.

### 2. Caret model, trigger registry, IME, and paste

- Composition never saves intermediate text or loses the caret; cancellation and
  composition across mention boundaries are covered.
- Markdown links and supported rich paste round-trip; unsupported HTML is
  sanitized to honest plain text without script or style execution.
- `@`, `#`, `+`, and `/` are registry entries with one conflict/order contract.
- Remote updates during an inactive edit refresh normally; during composition
  they queue without clobbering the active draft, then reconcile visibly.

### 3. Anchored drag reorder

Drop indicators map to exact `beforeId`/`afterId` anchors. Invalid targets are
unreachable and server/applier guards still fail loud. Keyboard reorder provides
the same operations. Undo restores the previous sibling position as a new op.

### 4. Virtualization and accessibility

Focus, selection, IME, and an active draft survive rows entering/leaving the
virtual window. Screen-reader labels, keyboard navigation, reduced motion, and
touch targets are acceptance criteria. No row is unmounted before its draft
flush completes.

## Verification and rollback

Run editor unit/golden tests, real-browser interaction tests, visual probes,
and the full gate. Each extraction remains behind the existing editor entry
point; rollback restores the prior adapter without data migration. Update
outliner docs, development runbooks, and the changelog per shipped slice.
