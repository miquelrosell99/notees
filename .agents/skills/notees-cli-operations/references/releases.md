# Releases & packaging

Canonical: `README.md` here ("Versioning") + the monorepo root's
`docs/developers/deployment.md`. The deployment the CLI talks to is the
monorepo's compose stack (`notees-sync` :8377 + `notees-web` :8378);
operate that stack with the root `notees-operations` skill, not this one.

## Release mechanism: `cli-v*` git tags + an attached bundle

- There is **no** npm publication and **no** docker image; the monorepo
  root's `ci-cli.yml` remains build+test only. Tags additionally carry a
  **release bundle**: `.github/workflows/release-cli.yml` runs on `cli-v*`
  tag pushes, a `guard` job fails the run unless the tagged commit touches
  `clients/cli/`, then the gate re-runs (workspace build, typecheck, test),
  `dist/cli.js` is built and attached to the tag's GitHub Release as
  `cli.mjs` + `cli.mjs.sha256` (named `.mjs` so the standalone ESM bundle
  keeps its module type without a package.json).
- `CLI_VERSION` (in `src/cli.ts`) rides the monorepo's server release train
  (e.g. tag `cli-v3.2.0` ↔ `CLI_VERSION = "3.2.0"`). The `doctor` command
  compares the server's version against `CLI_VERSION` and warns when the
  server is ahead ("rebuild the CLI — response shapes may be stale").
- A release is a `cli-vX.Y.Z` git tag on `main`, cut after the gate is
  green: `pnpm typecheck && pnpm test` (plus `pnpm build`). The tag is the
  reference point for source installs; the attached bundle is the
  no-toolchain install path (see below).
- The same release feeds **self-update**: `notees update` (the `kimi
  upgrade` shape — the tool updates the files it owns) resolves the newest
  `cli-v*` release, no-ops when the running version already matches unless
  `--force`/`-f` requests a reinstall, downloads the bundle + its published
  `cli.mjs.sha256`, verifies the checksum, smoke-runs the staged bundle
  (`--version` must answer the tag's version), and swaps it into place
  atomically (no backup copy). Pacman-managed installs are refused (update
  through the manager). install.sh + `notees update` is the single
  distribution; every release's `cli.mjs.sha256` remains the integrity
  anchor both install.sh and `notees update` verify.

## Cutting a release

1. Land the change on `main` with its entry under `## [Unreleased]` in root `CHANGELOG.md` and its release notes in `clients/cli/CHANGELOG.md` (Keep a Changelog), with `pnpm docs:check` green.
2. Bump `CLI_VERSION` in `src/cli.ts` to match the server train version.
3. `pnpm -r --workspace-concurrency=1 build` (the full recursive build, the
   exact command CI runs — a CLI-only `pnpm build` against stale
   `packages/*` dists bundles different bytes), then
   `pnpm typecheck && pnpm test`.
4. Commit the bump + the changelog release entry as ONE bookkeeping commit
   (`chore(release): cli-vX.Y.Z — …`) and tag THAT commit — the tag guard
   fails a tag whose commit touches nothing under `clients/cli/`. Never tag
   an intermediate commit (cli-v4.6.9 burned exactly this way: tagged the
   bare version bump, the release's checksum gate failed, nothing
   published).
5. `git tag cli-vX.Y.Z && git push origin cli-vX.Y.Z` — the release workflow
   guards, gates, builds, smoke-runs the staged bundle (`node cli.mjs
   --version` must answer the tag's version — the release must not publish
   bytes that fail at consumer time), creates the GitHub Release with the
   assets (`cli.mjs` + `cli.mjs.sha256`), and attaches the install command
   to the notes; no manual `gh release create` step.

**Never re-tag.** Same-day correction = next patch tag. Tags are the only
release coordinate; moving one breaks "which source is this install".

## Installing / consuming

- **From a release bundle** (no toolchain): `scripts/install.sh` resolves
  the newest GitHub Release whose tag matches `^cli-v[0-9]`, downloads its
  `cli.mjs` + checksum, verifies it, and links `notees` into
  `~/.local/bin` (override `NOTEES_INSTALL_DIR`):
  `curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh | bash`
  (append a version to pin: `| bash -s -- 4.6.0` — `4.6.0`, `v4.6.0`, and
  `cli-v4.6.0` all resolve). Requires bash, curl, node ≥ 22.
- **Updating an install**: `notees update` (newest release; `--to
  cli-vX.Y.Z` pins or rolls back; `--check` reports without writing).
  Requires the install.sh layout — pacman-owned paths are refused.
- **From source**: clone the monorepo, `pnpm install` from the repo root,
  `pnpm --filter @notees/cli build`, put `clients/cli/dist/cli.js` (the
  `notees` bin) on PATH — or run via `pnpm --filter @notees/cli dev`.
- On the fleet host the CLI is installed against the local `notees-sync`
  deployment; point it with `--server` / `NOTEES_SERVER` and a credential
  (`--key` / `NOTEES_API_KEY`, or `notees auth login`). Never hardcode the
  host's name/IP in docs or scripts — `<host>` / `<tailnet>`.

## Core-package changes vs releases

- A `packages/*` change (protocol/store) lands in the monorepo's own gate;
  it does not require a CLI tag. `ci-cli.yml` re-gates the CLI whenever
  `clients/cli/**` or `packages/**` moves, so lockstep drift surfaces as a
  red CI, not a stale pin.
- Tag when a user-visible CLI slice ships (new/changed commands, flags,
  output contracts) or when the version train moves.
