- **docs: the research-workflow convention layer ships — a taught pipeline over
  the shipped machinery, zero code.** A method doc (project → per-use source
  instances → located notes → comparison → synthesis → open questions →
  writing plan → review) written as convention over existing features per the
  design law: defaults and checks as doc paragraphs, never enforcement. With
  it, the starter-vocabulary precedent is repaired and generalized —
  philosophy.md's "listed in the model doc" promise now has the list.
  - **The docs gain a `docs/workflows/` area** (`docs/workflows/README.md`):
    a workflow is a convention doc over shipped machinery — a doc you could
    have written yourself; a "workflow" needing new machinery is a feature
    request. Distinct from the server-automation Workflows feature.
  - **The model doc gains a NORMATIVE "Starter vocabulary" section**
    (`packages/protocol/SCHEMA.md`): the epistemic typed-link verbs
    (supports/contradicts/refines + adds-tension/challenges/gives-example) and
    the research-workflow definition (v1) — system-class reuse (`project`,
    `question`, `plan`, `idea` as the concept home, `source`, `task`), a
    "Research" tag anchor, the materialized `synthesis` / `comparison` /
    `source_instance` classes, `guidingInquiries` carriers scoped `[project]`,
    per-use rationale properties (`whyItBelongs` / `readingPurpose` /
    `whatItContributed` + `engagement`) scoped `[source_instance]`, `status`
    bound to `question`, source definition fields (`objective` / `method` /
    `results` / `conclusions` / `limitations`) scoped `[source]` bound with
    `hideWhenEmpty`, and the writing-plan values (`workingPosition` /
    `complication` / `unresolved`) scoped `[plan]` — documented convention,
    user-created, absent from seeds and pickers by decree, plus the
    deterministic-id identity ruling (installed state derived, never stored;
    disable = archive; no uninstall) and the honest framing paragraph
    (explicit, opt-in, reversible, fully editable user-space vocabulary,
    zero protocol vocabulary). Statuses are explicitly descriptive, never
    rankings or progressions; moves/statuses/epistemic state stay orthogonal
    labels that never gate links or queries.
  - **The workflow doc** (`docs/workflows/research-workflow.md`): the
    pipeline, the normative vocabulary list, the five checks (consequential
    difference, blank ≠ gap, single-source removal, real locators, evidence
    vs. background), a purpose→format export decision table (readable
    dossier vs. restorable archive vs. reviewable comparison), build-it-once
    template recipes (writing plan, comparison), the AI stance (opt-in,
    bounded, previewed, disclosed — the op log's actor+HLC provenance is the
    disclosure substrate; the capability waits for the plugin runtime), and
    the explicit non-adoptions (no seeded profiles, no progression
    enforcement, no activity tracking, no mandated workflow). Honest about
    the designed-not-built seam: locator capture is manual paste until the
    `cites` verb / PDF reader land. Fully de-branded — the third-party method
    branding (the workflow-source credit) is removed from shipped docs;
    credited-lineage names elsewhere (philosophy.md's influences, the Tana
    lesson) are pre-existing convention and unchanged.
  - **Also**: the docs index gains a "Workflows" group pointing at the new
    folder (`docs/README.md`); the typed-link page names the starter verb
    list (`docs/features/links.md`); `AGENTS.md` names `docs/workflows/` in
    the docs layout line.
  - **Verification**: docs-only slice — `pnpm typecheck` + `pnpm test` green
    (no wire, no fixtures, zero protocol surface touched).
