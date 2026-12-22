- **feat(protocol+web+store+export): no stored link text — the mention token
  carries `customLabel` only; the visible text is computed (the breadcrumb "Untitled" bug + drift).** The reported bug: blocks whose
  content is ONLY a node link crumbed as "Untitled" — v1-migrated mentions
  carry `"text": ""` (`scripts/migrate-v1/content_ast.py` left the capture
  empty when a link had no label), and the display-name derivation flattened
  the captured text. The owner's ruling generalizes the fix: stored link text
  is a drift class (captures go stale on rename), so the wire stops carrying
  it. **Wire** (`mentionTokenSchema`, envelope v3 unchanged): the captured
  `text` and the `displayText` override retire; ONE optional `customLabel`
  is the only text a mention stores (camelCase per the content-grammar
  convention — `targetNodeId`/`displayText`/`linkId` precedent). The link's
  visible text computes at render: `customLabel` ?? the target's current
  display name (broken targets render the raw id, Fork 4 unchanged). The
  strict schema rejects `text`/`displayText` outright (no backward
  compatibility — the one-time log rewrite is the migration). **Fixture
  gate**: new `mention-custom-label.json` (bare + labeled + label-clear
  across three envelopes; gate list 41→42); `link-embedded.json` and
  `typed-link-mark.json` re-encoded mention-clean. GTK/Flutter lockstep
  PENDING (their strict validators must accept `customLabel` and reject the
  retired keys before the live migration runs — migrations.md §2 law).
  **Web**: every writer emits bare mentions (`BlockTextEditor` pick/paste/
  date/template paths, `LinkEditModal`, `extractToPage`, `unlinkedRefs`);
  caret placement rides the RESOLVED label length via `mentionProse`. All
  readers resolve live — `mentionProse` (customLabel → resolved full title →
  raw id), `InlineTokens`, the editable DOM, `WorkspaceClientReads.
  getDisplayName` (the raw read every surface funnels through now derives a
  mention's TARGET-CURRENT name itself, path-guarded against cycles; the
  worker cache class moves to change-wide so a rename invalidates every
  derived name), the title seam (`titleOf`/`titleOfNode` gain
  `resolveMentionName`, built automatically for the "chrome" flatten —
  breadcrumbs, sidebar rows, collection group headers, table/sort labels now
  crumb a link-only block as the TARGET'S NAME, never "Untitled"), the
  condensed layer (`excerptOf`/`hiddenLinksOf` thread the same resolver so
  the cut stays one coordinate system), find-in-page (navigable-only label
  matches), and the node-link context menu (Remove keeps the customLabel,
  else the resolved name; the read-mode menu threads the resolver into its
  prose spans — the review-found zero-span splice bug). Editor splices treat
  mentions as atomic (no stored text to boundary-trim, the chip precedent).
  **Store**: the applier's promotion/stringify boundary resolves mention
  labels from the derived node rows (a promoted link-only block keeps the
  target's current name in its flattened title); FTS extraction indexes a
  bare mention's target display name, resolved at index time from the node
  row (one level; reindex heals renames). **Export**: markdown/html/json
  archive resolve `customLabel ?? ctx.nameOf(target) ?? id`. **Migration**:
  `scripts/migrate-mention-custom-label.mts` (Path A, migrations.md §B —
  dry-run default): rewrites every stored envelope carrying a retired key
  (displayText → customLabel, text stripped, quote/heading children
  recursed), patches the newest snapshot's node.content bytes + rebuilds
  its search rows, bumps restore_epoch, verifies (payload re-validation +
  full scratch replay + no retired key survives). Gate: `pnpm -r build` +
  `pnpm typecheck && pnpm test` green; new regression pins (the seam's
  link-only-block title, the strict-schema rejection of the retired keys,
  the store promotion fold, the domain excerpt resolver precedence). The
  GTK/Flutter seed/validator alignment records this ruling as lockstep
  pending — the sibling repos converge on the `mention-custom-label.json`
  fixture before the migration runs against the live relay.
  **LIVE RUN 2026-10-26 (owner-ordered, the sole-user fleet)**: stack
  stopped → images rebuilt from `origin/main` → `migrate-mention-custom-label
  .mts --apply` against the live data dir — personal workspace 48,304
  envelopes rewritten + snapshot byte-patched (12,366 node rows) +
  `restore_epoch` 18; test workspace 36 envelopes + snapshot (30 rows) +
  epoch 10; both verified (every envelope re-validates; full scratch replay
  clean; zero retired keys in 34,654 + 939 node rows). A first attempt died
  mid-run on a full `/tmp` (ENOSPC) after the envelope rewrite committed —
  the script's resume path (snapshot-bytes detection, not the plan) patched
  the snapshots and bumped the epochs on the re-run; the backup paths now
  honor `$TMPDIR`. Pre-rewrite backups: `/root/relay.db.bak-mention-custom-
  label-2026-10-26T08-46-51Z` + `/root/tmp-migrate/snapshot-*.bak-*`.
  Redeploy + `verify-min.mjs` smoke in the same window. GTK/Flutter ports
  remain LOCKSTEP-PENDING: until they ship the `customLabel` acceptance, a
  wipe+resync on those clients stalls at the rewritten envelopes — the
  fixture is the convergence contract.
