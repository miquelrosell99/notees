- **chore(deploy): the compose projects are named explicitly — `notees` prod,
  `notees-dev` template — closing the 2026-10-20 hijack class structurally.**
  Owner decision (2026-10-22): the repo-root `compose.yaml` names its project
  `notees-dev`, so any raw `docker compose` from the checkout lands on an
  isolated dev project (it fails loudly on the pinned 8377/8378 ports rather
  than hijacking the live containers); the live stack's compose names its
  project `notees` explicitly instead of deriving it from the folder name.
  (Both the template name and this slice's `~/.bashrc` aliases retired the
  same day with the deployment collapse below — the repo-root compose became
  the production file and plain `docker compose` from the repo root replaced
  the aliases.) Verified live: both files resolve to their named project
  (`docker compose config`), and the running stack was untouched (container
  set + health identical).
  - **Files**: `compose.yaml` (repo template), `/etc/periphery/stacks/notees/
    compose.yaml` (live stack — host-local, the stacks repo gitignores
    `notees/`), `docs/developers/deployment.md`, `AGENTS.md`, `~/.bashrc`
    (host-local).
