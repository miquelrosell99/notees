- **feat(domain): displayTemplate seed manifest + placeholder validation.**
  `SYSTEM_CLASS_DISPLAY_TEMPLATES` (packages/domain) is the single seed
  declaration: `source` ships `"@{{citekey}}"`, the seven media-type classes
  (film, tv_broadcast, audio_recording, radio_broadcast, podcast,
  video_recording, book) ship the explicit `""` opt-out, every other
  source-family member is deliberately absent (inherits the base's template
  through `SYSTEM_CLASS_EXTENDS` at read time). Beside it, `packages/domain/
  src/display-template.ts` — `parseDisplayTemplate` (the `{{name}}` walk,
  trimmed) and `validateDisplayTemplate` + `DisplayTemplateError`: unknown or
  empty placeholder names fail loud at CLIENT WRITE TIME, before the envelope
  reaches the log (the wire payload itself stays unvalidated — the
  parentlessRole render-contract precedent). Verified: new domain suite block
  (the parse shapes, the unknown/empty/valid validation arms, the manifest
  contents); `pnpm --filter @notees/domain build` + the domain tests green.
