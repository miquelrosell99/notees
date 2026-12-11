// test-workspace — the shared, idempotent environment seam for every harness
// that rides the disposable test workspace (law 8's only agent workspace).
// The Odoo setUp applied at the environment level: ensureTestWorkspace()
// creates the workspace when absent and is a NO-OP when present, so any test,
// probe, or smoke creates its own environment instead of failing on a missing
// one. resetTestWorkspace() (--force) remains the campaign-start fresh
// template (delete total + re-mint).
//
// Credentials resolve at RUNTIME exactly like the probes: NOTEES_ADMIN_EMAIL
// or the relay DB's first user; NOTEES_ADMIN_PASSWORD or the gitignored
// <stack>/.admin_password candidates — never a literal in the tree.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const requireFromStore = createRequire(path.join(REPO_ROOT, "packages/store/package.json"));

export const DEFAULT_TEST_WORKSPACE = "c491595f-9f94-5ade-a620-e30ed063d8d2";

export function resolveStackPassword() {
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

export function resolveFirstUserEmail() {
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

async function accountSession(api, email, password) {
  const res = await fetch(`${api}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`login -> ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

async function sessionApi(api, token, pathname, init = {}) {
  const res = await fetch(api + pathname, {
    ...init,
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      authorization: `Bearer ${token}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${pathname} -> ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

/** Fresh E2EE bundle under the account master key (keyBundleForCreate's path). */
async function mintBundle(password, kdf) {
  const { unwrapMasterKeyWithBytes, generateWorkspaceKey, wrapWorkspaceKey } = await import(
    path.join(REPO_ROOT, "packages/protocol/dist/index.js")
  );
  const master = await unwrapMasterKeyWithBytes(password, kdf);
  const workspaceKey = await generateWorkspaceKey();
  return wrapWorkspaceKey(master.key, workspaceKey);
}

/**
 * Idempotent ensure: the test workspace exists with an owner membership and a
 * key the account's password unwraps. Present → { created: false } and
 * nothing is touched. Absent → minted under the SAME id with a fresh wrapped
 * key (the first client open seeds the platform classes — the designed
 * keyed-empty path). Every harness calls this BEFORE assuming the workspace.
 */
export async function ensureTestWorkspace(options = {}) {
  const api = (options.api ?? process.env.NOTEES_API ?? "http://localhost:8377").replace(/\/$/, "");
  const id = options.workspaceId ?? process.env.NOTEES_WORKSPACE ?? DEFAULT_TEST_WORKSPACE;
  const password = options.password ?? resolveStackPassword();
  if (password === null) {
    throw new Error("no admin password (NOTEES_ADMIN_PASSWORD or <stack>/.admin_password)");
  }
  const email = options.email ?? resolveFirstUserEmail();

  const login = await accountSession(api, email, password);
  const listed = await sessionApi(api, login.token, "/api/workspaces");
  const present = listed.workspaces.find((w) => w.id === id);
  if (present !== undefined) return { api, id, token: login.token, created: false };

  const wrappedKey = await mintBundle(password, login.kdf);
  await sessionApi(api, login.token, "/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ id, name: "Test workspace", wrappedKey }),
  });
  return { api, id, token: login.token, created: true };
}

/**
 * The campaign-start fresh template (Odoo's per-run database): DELETE total
 * (relay log, derived projection, snapshots, memberships) and re-mint under
 * the same id with a fresh key. The destructive half — callers confirm.
 */
export async function resetTestWorkspace(options = {}) {
  const ensured = await ensureTestWorkspace(options);
  const { api, id, token } = ensured;
  if (!ensured.created) {
    await sessionApi(api, token, `/api/workspaces/${id}`, { method: "DELETE" });
    const password = options.password ?? resolveStackPassword();
    const login = await accountSession(api, options.email ?? resolveFirstUserEmail(), password);
    const wrappedKey = await mintBundle(password, login.kdf);
    await sessionApi(api, login.token, "/api/workspaces", {
      method: "POST",
      body: JSON.stringify({ id, name: "Test workspace", wrappedKey }),
    });
    return { api, id, token: login.token, created: true, reset: true };
  }
  return { ...ensured, reset: false };
}
