- **fix(web): collection groupBy headers flatten markdown link spans in page
  titles.** A group header (the `groupByContainingPage`
  seam — collection outline, system sections, the calendar events panel) is
  flattened chrome, but it read `displayNameFromClient` (the raw
  title-is-content excerpt), so a page titled with a markdown link span
  (`[Implaline - iRES Group](https://…)`, the imported/pasted-content shape)
  rendered the raw `[label](href)` source in the header. The header now reads
  `plainTitleOf` — the existing breadcrumb/sidebar derivation that reduces
  link spans to their label text (per text token, before the 80-char cap) and
  resolves inline class chips — with the raw-read fallback unchanged.
  - **Verification**: new regression pin in `apps/web/test/view-modes.test.tsx`
    (a containing page whose title IS a link span renders the group name as
    the bare label, never the URL); the full gate green.
