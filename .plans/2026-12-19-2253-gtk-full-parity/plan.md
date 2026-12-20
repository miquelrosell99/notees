# GTK ↔ web UI/UX and feature-parity program

Status: IN PROGRESS

## Objective

Audit every shipped GTK surface against the current web client using real content and live captures, then implement verified native-GTK parity slices in user-impact order. Parity means equivalent capabilities and task outcomes with GNOME-appropriate presentation, not a webview or pixel clone.

## Method

1. Inventory the complete web surface register and map each capability to GTK code, tests, or an explicit gap.
2. Boot an isolated disposable relay/web pair; seed representative pages, rich content, classes, properties, tasks, cards, queries, and graph relations.
3. Capture GTK and web first-run, empty, populated, editing, dialog, light/dark, 1440/768/390-equivalent, keyboard, and 200%-text states. Record evidence and retractions in `.audits/2026-12-19-gtk-web-parity/audit.md`.
4. Maintain `clients/gtk/docs/feature-parity.md` as the durable capability register; do not mark a row shipped without behavioral coverage and a live flow.
5. Implement warnings first, then the highest-frequency UX gaps, in independently verified slices. Keep core logic headless and add regression tests only for named regressions.
6. Run the scoped GTK gate for each slice and the full GTK gate before landing. Re-capture every changed surface. Update both changelogs and relevant user/developer docs in the same pass.

## Initial implementation order

- P0: non-destructive editing truth and the primary outliner workflow.
- P0: workspace/navigation basics and reliable sync/error states found by live probes.
- P1: properties/classes/page sections, command creation, favorites/recents, undo, export/trash.
- P1: missing everyday hubs and advanced content surfaces, ordered by measured task impact.
- P2: native visual polish, responsive/adaptive behavior, accessibility, and remaining advanced administration/sharing parity.

## Completion contract

The program is complete only when every web-shipped capability is either implemented and live-verified in GTK or explicitly removed from the parity target by an owner decision recorded in the durable register. All GTK tests, ruff, and mypy must pass; every implemented UI slice needs before/after evidence. Any unfinished rows remain open and are reported plainly rather than described as full alignment.

## Progress

- Complete: audit, durable parity register, recursive outline rendering and plaintext block editing, visible search/native page navigation, responsive 390/768/desktop layouts, on-demand class/property context, complete semantic checkpoints, and pinned/property-assignment lockstep (store v36).
- Verified: focused store/convergence tests plus live GTK and Chromium flows, independent CLI readback, and final captures.
- In flight: full GTK gate and rebase/landing checks.
- Open: remaining rows in `clients/gtk/docs/feature-parity.md`; the plan stays active because full parity is not claimed.
