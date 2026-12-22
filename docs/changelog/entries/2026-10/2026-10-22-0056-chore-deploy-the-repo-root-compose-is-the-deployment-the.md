- **chore(deploy)!: the repo-root compose IS the deployment — the
  source/stack split retires; one compose file, one project (`notees`), the
  data dir the single host-local override.** Owner decision (2026-10-22):
  the dual deploy location (a live compose copy outside the checkout,
 ) was more convoluted than protective — explicit project
  names had already closed the 2026-10-20 hijack class structurally, and
  the split broke the documented version-pin procedure on the fleet host.
  The repo-root `compose.yaml` now carries `name: notees` (the template
  name `notees-dev` reverted), build contexts `.`, and the sync data bind
  `${NOTEES_DATA_DIR:-./config/notees/sync}`; the fleet host's `.env`
  (moved from the retired stack folder into the repo root, gitignored) sets
  `NOTEES_DATA_DIR=<fleet-stack-data-dir>`, so the
  live dataset — and the borgmatic `notees` backup source — stays at the
  fleet stacks location, outside the dev repo where `git clean` could never
  reach `relay.db`. The stack folder keeps ONLY the data + a README
  pointer; its compose copy is deleted. Migrated live: `down` from the
  stack folder, `up -d` from the checkout (edge adopted into the project,
  sync healthy, bind verified the fleet-stack sync dir (`/data` inside the container)),
  `verify-min` VERIFY-PASS. Operate the stack with plain `docker compose`
  from the repo root — no aliases, no `-f` paths.
  Komodo manages the fleet host's data folder; UI-managed redeploys re-enabled
  the same day by pointing the Komodo `notees` stack resource at the repo root
  (run directory `/root/projects/notees`, project name `notees`, env file the
  repo-root `.env`) and mounting the repo into the periphery container
  (same-path volume — without it periphery cannot see the run directory).
  Validated with a real Komodo deploy: `VERIFY-PASS`.
  - **Files**: `compose.yaml` (repo root — now the production file),
    `docs/developers/deployment.md`, `AGENTS.md`,
    `.agents/skills/notees-operations/references/deployment.md`,
    `~/.bashrc` (host-local), the fleet stack's data dir (host-local:
    compose retired, README pointer added, `config/` untouched).
  - **Verification**: `verify-min.mjs` VERIFY-PASS after the migration;
    `docker inspect` bind source = the live data dir; `notees-ps` lists
    all three containers healthy from a foreign cwd.
