- **chore(repo)!: history rewritten — every live compose file scrubbed from
  all of git history; 12 stale merged remote branches pruned; `main`
  protection recreated as a ruleset.** the
  old tracked `compose.yaml` (and its historical siblings `compose.yml`,
  `docker-compose*.yml`, `compose.dev/prod/web.*`, `compose.override.yaml`)
  were removed from every commit, branch, and tag with `git filter-repo` —
  the committed `compose.example.yaml` / `compose.dev.example.yaml` carry
  forward. Verified: zero refs contain the scrubbed paths. **All commit SHAs
  changed** (releases re-tagged; `v1-archive` and every `v*` tag re-pointed) —
  any clone, submodule pin (notees-cli's vendored copy), or citation of old
  SHAs must re-fetch/re-pin. Unmerged branches `backlink-stats-heal`,
  `embedded-model`, `ui/audit-fixes` were fetched in, rewritten, and
  force-updated (content preserved minus the compose files). Merged-and-stale
  remote branches pruned: `brand-margin-green`, the six `condensed-*`,
  `graph-rail`, `greenfield/m1-core`, `hr-rule`, `link-embedded`, `list-style`.
  No content leaked (historic compose files were env-var templates; `.env`
  was never tracked). `main` protection (deleted to permit the force push,
  PATCH/POST on the classic endpoint 404s for this account) recreated as
  repository ruleset `main-protection` (id 25619313): pull_request +
  non_fast_forward, owner bypass — functionally the old rule; one deliberate
  delta: PRs now need 1 approving review for non-bypassed actors (the old
  rule required 0).
  - **Verification**: `git log --all -- <compose paths>` empty locally;
    `main` forced to the rewritten tip; all tags force-updated; ruleset
    active on `refs/heads/main`.
