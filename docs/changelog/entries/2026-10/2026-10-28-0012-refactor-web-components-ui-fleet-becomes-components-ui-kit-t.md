- **refactor(web): `components/ui/fleet/` becomes `components/ui/kit/` — the
  in-app components stop wearing the design system's name.** "Fleet" names
  the cross-app RosellRamos design system (correct in the skill and
  templates); inside the app the canonical components are the app's own kit,
  so the folder and all 168 import paths ride the neutral name. Owner ruling
  2026-10-28, same pass as the catalog retirement below. What did NOT rename:
  the `data-fleet-popup` stamp (a shared code identifier on the popup-
  dismissal seam — renaming it is identifier churn with zero user value) and
  prose mentions of "the fleet" meaning the design-system family.
  - **Files**: `apps/web/src/components/ui/fleet/` → `…/kit/` (95 files),
    168 reference files across `apps/web/`, `AGENTS.md` (the UI-primitives
    law), `docs/developers/ui-primitives.md`, `.agents/design-overrides.md`.
