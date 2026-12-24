## UI Audit: apps/web

Token file: src/styles/variables.css, src/styles/tokens.css, src/styles/theme.css (646 tokens defined) · source files scanned: 853 · register: ../../.agents/design-overrides.md

### Critical (must fix) — 0
  → Each finding names its owner below; fix the owner, not the symptom.

### Warnings (should fix) — 0

### Notes — 6
- src/features/collection/graph/minimap.ts — canvas-paint: fillStyle = graphTheme().minimapDot (token-resolved ✓)
- src/features/collection/graph/minimap.ts — canvas-paint: fillStyle = graphTheme().minimapViewportFill (token-resolved ✓)
- src/features/collection/graph/minimap.ts — canvas-paint: strokeStyle = graphTheme().minimapViewport (token-resolved ✓)
- src/features/collection/graph/renderer/labelCanvas.ts — canvas-paint: fillStyle = themeColor (token-resolved ✓)
- src/features/collection/graph/renderer/labelCanvas.ts — canvas-paint: fillStyle = themeColor (token-resolved ✓)
- src/features/collection/graph/renderer/labelCanvas.ts — canvas-paint: fillStyle = frame.colors.regular (token-resolved ✓)

### Fix routing — law vs template vs identity vs app
Every finding belongs to exactly one owner; fixing the wrong layer re-creates v1 drift:
- APP CODE — fix here

- **Registered identity is not a violation.** When a value matches an entry in the
  app’s design-overrides register (cited as palette/accent/type identity), the
  finding is PASS-with-note. Verify the citation; never "fix" a registered decision.
- **Version stamps are a hint, not proof.** A stale stamp → diff against the skill’s
  current template, re-copy, re-apply registered exceptions. A current stamp does NOT
  exempt a file from the drift gate — the gate decides compliance, the stamp only
  says which version the copy started from.

### Appearance seam
- runtime writers of data-theme/data-accent: 1 ✓
  - src/features/settings/deviceSettings.ts
- pre-paint bootstrap: present (index.html) — must mirror the runtime resolver exactly (parity test, components/web-patterns.md)

### Visual evidence (mandatory — machinery/audit.md §11)
- captures: <paths — one per surface × viewport 1440/768/390>
- surfaces exercised: <names>
- states exercised: <hover/focus/loading/empty/error — initial renders alone are false confidence>
- reference-gallery comparison: <which canonical surfaces, or "n/a">
- cognitive load & anti-slop pass: <machinery/critique.md failed items count and P0–P3 findings fixed>
- worst-case & extra environments: <machinery/worst-case.md fixtures; reduced-motion/touch/RTL captures or "not run — reason">
- limitations: <what could not be rendered, and why — or "none">

A visual claim without captures is a Critical. A capture of the happy path alone is half
the evidence — interactions, overflow, focus visibility, and empty/error states are
where drift actually lives. Static findings above are only half the audit.
