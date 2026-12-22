- **fix(web): the block row's "+N" classes popup becomes the full pill
  surface.** Three owner reports from the overflow popup (2026-10-28). (1)
  Its rows were bare icon+name lines with a permanent drag-handle grip and an
  always-visible ×; they now render the SAME pill element the inline cluster
  uses — effective color, left icon, click to open, right-click menu, ×
  revealed on hover under the standard `pill--hover-reveal-right` contract.
  (2) The list covered only the pills the derived view showed, so the first
  pill (visible inline) and any class whose pill hides because a class_link
  token in the content already marks it were absent; the popup now lists
  every assigned class in order — the full management surface, hidden pills
  included (the inline cluster's derived view is untouched). (3) The grip
  handle is gone: the pill itself is the drag source (the SortablePill
  pattern the inline cluster already rides).
  - **Files**: `apps/web/src/features/metadata/NodePills.tsx` (PopupRow
    retired — the popup reuses SortablePill/PillShell over the full
    `classIds`; module doc rewritten; the "+N" trigger is the fleet ghost
    Button toggle (the top-bar toggle register — rounded square like the
    pills, holding its active fill while the panel is open); a trailing
    AddPill entry opens the class picker anchored at itself with the popup
    staying open underneath; a help footer names the drag-to-reorder and
    first-class-rides-the-block-row rules), `…/NodePills.css` (the
    row/grip/icon/name rules retired; the list becomes a pill stack; the
    popup's 180px `min-width` retired too — the panel shrink-wraps its
    pills, the widest one setting the width, no dead space on the right;
    the add-entry hairline + footer caption), `apps/web/src/components/ui/
    fleet/usePopupDismissal.ts` (the `respectFleetPopups` option — presses
    inside a hosted fleet popup count as inside the host, so a popup opened
    from within a popup doesn't dismiss the host under the press), `apps/
    web/test/node-pills-popup.test.tsx` (new — full-list pill contract,
    hover-reveal ×, no grip, the inline-marked class present, the chip's
    pressed state, the add entry opening the picker with the host
    surviving), `docs/features/classes.md` (the popup's full-list exception
    to the never-two-references ruling).
