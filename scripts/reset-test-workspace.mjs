// reset-test-workspace — the Odoo-style per-campaign environment for the
// disposable test workspace (law 8: the test workspace is the ONLY workspace
// for agent work — and like Odoo's per-run database template, campaigns start
// FRESH, not from an ever-growing junk drawer of rehearsal debris).
//
// The idempotent ensure lives in scripts/lib/test-workspace.mjs (every
// harness calls THAT before assuming the workspace). This CLI is the
// deliberate fresh template:
//
//   node scripts/reset-test-workspace.mjs            # ensure: create if absent, no-op otherwise
//   node scripts/reset-test-workspace.mjs --force    # campaign reset: delete total + re-mint
//   node scripts/reset-test-workspace.mjs --dry-run  # print the plan only
//
// Env: NOTEES_API (default http://localhost:8377), NOTEES_WORKSPACE (default
// the fixed test-workspace id), NOTEES_ADMIN_PASSWORD (+ NOTEES_ADMIN_EMAIL),
// NOTEES_STACK_DIR / NOTEES_RELAY_DB for the runtime credential resolution —
// the shared helper's contract, never a literal in the tree.

import { ensureTestWorkspace, resetTestWorkspace } from "./lib/test-workspace.mjs";

const DRY_RUN = process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");
const WS = process.env.NOTEES_WORKSPACE ?? "c491595f-9f94-5ade-a620-e30ed063d8d2";
const API = (process.env.NOTEES_API ?? "http://localhost:8377").replace(/\/$/, "");

console.log(`${DRY_RUN ? "[dry-run] " : ""}${FORCE ? "force-resetting" : "ensuring"} test workspace ${WS} on ${API}`);
if (DRY_RUN) {
  console.log(FORCE
    ? "plan: ensure -> DELETE /api/workspaces/:id (relay log, sealed snapshots, CAS assets, memberships)"
      + " -> POST /api/workspaces {id, wrappedKey: fresh bundle under the account master key}"
    : "plan: POST /api/workspaces {id, wrappedKey} when absent — a no-op when present");
  console.log("      -> first client open seeds the platform classes (keyed-empty path)");
  process.exit(0);
}

const result = FORCE ? await resetTestWorkspace() : await ensureTestWorkspace();
console.log(
  result.reset === true
    ? "reset: deleted total and re-minted under the same id with a fresh wrapped key"
    : result.created
      ? "created fresh with a wrapped key the account password unwraps"
      : "already present — nothing to do (idempotent ensure)",
);
console.log("the first client open seeds the platform classes; re-run any fixture setup the campaign needs");
