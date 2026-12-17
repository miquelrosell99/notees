# Sync UX + tasks-hub slices (owner-approved 2026-12-17)

Three slices, landed one at a time from the `sync-ux-slices` worktree.

## Slice 1 — Projects group: project-classed nodes only (TS + GTK lockstep)

Owner ruling: the Tasks hub Projects list shows only nodes classed as the
`project` system class.

Semantics change (`taskProjectContexts` / GTK `task_project_contexts`):
a task's project contexts = explicit `project` property values whose target
carries the `project` class, plus the structural root-page fallback ONLY when
the root carries the `project` class (date-chain roots and own-root stay
excluded; direct `classIds` membership, matching the existing date-chain
check). Tasks whose contexts all fail the filter land in "No project".

- Vectors (`packages/domain/vectors/task-semantics.json`): `rootPage` gains
  the `"project-page"` kind; `project-root-page` converts to it; new
  `project-plain-page-root` vector pins the `"page"` → none arm. Both harnesses
  (web `task-vectors.test.tsx`, GTK `test_task_vectors.py`) update; GTK's
  production `root_page_of` requires the project class on the root.
- Normative text: SCHEMA.md "Task management" + `docs/features/tasks.md`.
- Records: root CHANGELOG.md + `clients/gtk/CHANGELOG.md`.
- Flutter: no tasks-hub projects surface — unaffected.

## Slice 2 — Durable per-client sync activity log + Settings → Sync section

The Queue tab stays the session view (unchanged, clearable per session).
New: every completed/incoming transfer appends to a durable, capped,
per-workspace activity log persisted by the web client OUTSIDE the derived
store (a sidecar OPFS file — no store schema bump, survives
rebuild-from-server), and Settings → Sync gains an "Activity log" section
listing the full history with a clear control.

## Slice 3 — Stale-while-revalidate boot

When the local derived store opens healthy, the app renders from local state
immediately and runs the initial catch-up in the background (existing sidebar
progress + status hero carry it). The blocking connecting screen remains only
when there is no usable local state (cold snapshot restore, restore-epoch
wipe). Edits during catch-up ride the normal local-first path.
