// reset-test-workspace — the Odoo-style per-campaign environment for the
// disposable test workspace (law 8: the test workspace is the ONLY workspace
// for agent work — and like Odoo's per-run database template, it should be
// FRESH at campaign start, not an ever-growing junk drawer of rehearsal
// debris).
//
// What it does: deletes the test workspace COMPLETE (relay log, derived
// projection, snapshots, memberships — the server's DELETE /workspaces is
// total) and re-mints it under the SAME fixed id with a fresh E2EE key
// wrapped under the account master key. The first client to open the fresh
// keyed-empty workspace seeds the platform classes client-side (the designed
// keyed-empty path), and every probe/smoke that defaults to the fixed id
// keeps working — with a clean log, no quarantine scar tissue, no stale
// fixtures.
//
// Usage (from the repo root):
//   node scripts/reset-test-workspace.mjs            # reset
//   node scripts/reset-test-workspace.mjs --dry-run  # print the plan only
//
// Env: NOTEES_API (default http://localhost:8377),
// NOTEES_WORKSPACE (default the fixed test-workspace id),
// NOTEES_ADMIN_PASSWORD (+ NOTEES_ADMIN_EMAIL); the password falls back to
// the gitignored <stack>/.admin_password (config/notees-dev, config/notees,
// repo root candidates), the email to NOTEES_ADMIN_EMAIL or the relay DB's
// first user (the probe idiom — never a literal in the tree). The master key
// re-derivation uses @notees/protocol's custody primitives (the CLI's own
// path) against the login KDF record.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const API = (process.env.NOTEES_API ?? "http://localhost:8377").replace(/\/$/, "");
const TEST_WS = process.env.NOTEES_WORKSPACE ?? "c491595f-9f94-5ade-a620-e30ed063d8d2";
const DRY_RUN = process.argv.includes("--dry-run");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromStore = createRequire(path.join(REPO_ROOT, "packages/store/package.json"));

function stackPassword() {
  if (process.env.NOTEES_ADMIN_PASSWORD) return process.env.NOTEES_ADMIN_PASSWORD;
  for (const dir of [
    process.env.NOTEES_STACK_DIR,
    path.join(REPO_ROOT, "config/notees-dev"),
    path.join(REPO_ROOT, "config/notees"),
    REPO_ROOT,
  ]) {
    if (dir !== undefined && existsSync(path.join(dir, ".admin_password"))) {
      return readFileSync(path.join(dir, ".admin_password"), "utf8").trim();
    }
  }
  return null;
}

function firstUserEmail() {
  if (process.env.NOTEES_ADMIN_EMAIL) return process.env.NOTEES_ADMIN_EMAIL;
  const Database = requireFromStore("better-sqlite3");
  const dbPath = process.env.NOTEES_RELAY_DB ?? path.join(REPO_ROOT, "config/notees/sync/relay.db");
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT email FROM "user" ORDER BY created_at LIMIT 1').get().email;
  } finally {
    db.close();
  }
}

const password = stackPassword();
if (password === null) {
  throw new Error("no admin password (NOTEES_ADMIN_PASSWORD or <stack>/.admin_password)");
}
const email = firstUserEmail();

async function api(pathname, init = {}, token) {
  const res = await fetch(API + pathname, {
    ...init,
    headers: {
      // content-type only when a body rides along — the server's JSON parser
      // rejects a bodyless DELETE declaring application/json.
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`${init.method ?? "GET"} ${pathname} -> ${res.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

console.log(`${DRY_RUN ? "[dry-run] " : ""}resetting test workspace ${TEST_WS} on ${API}`);
if (DRY_RUN) {
  console.log("plan: login -> confirm owner membership -> DELETE /api/workspaces/:id");
  console.log("      -> POST /api/workspaces {id, wrappedKey: fresh bundle under the account master key}");
  console.log("      -> first client open seeds the platform classes (keyed-empty path)");
  process.exit(0);
}

const login = await api("/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ email, password }),
});

const listed = await api("/api/workspaces", {}, login.token);
const target = listed.workspaces.find((w) => w.id === TEST_WS);
if (target === undefined) {
  console.log("workspace not listed (may not exist yet) — creating it fresh");
} else if (target.role !== "owner") {
  throw new Error(`membership role is ${target.role ?? "unknown"} — owner required to delete`);
}

// Fresh E2EE bundle under the account master key (the web client's
// keyBundleForCreate path, minus the browser: @notees/protocol's custody
// primitives run under Node the same way the CLI's unlock does).
const { unwrapMasterKeyWithBytes, generateWorkspaceKey, wrapWorkspaceKey } = await import(
  "../packages/protocol/dist/index.js"
);

const master = await unwrapMasterKeyWithBytes(password, login.kdf);
const workspaceKey = await generateWorkspaceKey();
const wrappedKey = await wrapWorkspaceKey(master.key, workspaceKey);

if (target !== undefined) {
  await api(`/api/workspaces/${TEST_WS}`, { method: "DELETE" }, login.token);
  console.log("deleted: relay log, derived projection, snapshots, memberships");
}

await api("/api/workspaces", {
  method: "POST",
  body: JSON.stringify({ id: TEST_WS, name: "Test workspace", wrappedKey }),
}, login.token);
console.log("re-minted under the same id with a fresh wrapped key");
console.log("done — the first client open seeds the platform classes; re-run any fixture setup the campaign needs");
