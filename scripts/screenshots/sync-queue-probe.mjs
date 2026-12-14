// Sync queue probe — visual-QA capture for the sync details modal's Queue
// tab: a REAL failing outbox in the test workspace. Every write the probe
// authors stays local (the /batch push route is aborted at the browser
// layer), so the queue fills with genuine pending/failed rows — grouped op
// storms, per-op detail lines, attempt warnings, and the shared error panel —
// while the relay's copy of the workspace is untouched.
//
// Usage (from THIS directory — playwright resolves here only):
//   node sync-queue-probe.mjs
//
// Env overrides: NOTEES_SYNC (relay, default http://localhost:8377),
// NOTEES_WEB (default http://localhost:8378 — point at a worktree dev server
// to capture unlanded chrome), NOTEES_RELAY_DB (for the user-email lookup),
// NOTEES_STACK_DIR (the host stack folder holding .admin_password; the probe
// also tries config/notees-dev and config/notees under the repo), NOTEES_WORKSPACE (defaults to the fixed test workspace),
// NOTEES_THEME (dark|light), NOTEES_VIEWPORT (default 1440x900),
// NOTEES_SHOT_PATH (default /tmp/sync-queue-probe.jpg), NOTEES_ADMIN_PASSWORD (+ NOTEES_ADMIN_EMAIL).
//
// Auth: NOTEES_ADMIN_PASSWORD or the gitignored <stack>/.admin_password file
// (read at runtime by this script, never printed), via POST /api/auth/login;
// the session then opens the test
// workspace and answers the keying unlock modal with the same password. The
// fallback (a temporary session row minted into the relay DB) cannot open a
// keyed workspace — it fails loud instead of half-running.
//
// Workspace law: the fixed test workspace only — never the personal default.

import { chromium } from "playwright";
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const API = process.env.NOTEES_SYNC ?? "http://localhost:8377";
const WEB = process.env.NOTEES_WEB ?? "http://localhost:8378";
const TEST_WS = "c491595f-9f94-5ade-a620-e30ed063d8d2";
const TARGET_WS = process.env.NOTEES_WORKSPACE ?? TEST_WS;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RELAY_DB = process.env.NOTEES_RELAY_DB ?? path.join(REPO_ROOT, "config/notees/sync/relay.db");
const SHOT = process.env.NOTEES_SHOT_PATH ?? "/tmp/sync-queue-probe.jpg";
const SHOT_EXPANDED = SHOT.replace(/(\.\w+)?$/, "-expanded$1");
const SHOT_HIDDEN = SHOT.replace(/(\.\w+)?$/, "-hidden$1");
const THEME = process.env.NOTEES_THEME ?? "dark";
const [VW, VH] = (process.env.NOTEES_VIEWPORT ?? "1440x900")
  .split("x")
  .map((part) => Number.parseInt(part, 10));

const requireFromStore = createRequire(path.join(REPO_ROOT, "packages/store/package.json"));

// ─── session acquisition (measure-probe idiom + the password file) ─────────

function adminPassword() {
  if (process.env.NOTEES_ADMIN_PASSWORD) return process.env.NOTEES_ADMIN_PASSWORD;
  const candidates = [
    process.env.NOTEES_STACK_DIR,
    path.join(REPO_ROOT, "config/notees-dev"),
    path.join(REPO_ROOT, "config/notees"),
    REPO_ROOT,
  ].filter((dir) => dir !== undefined && existsSync(path.join(dir, ".admin_password")));
  if (candidates.length === 0) return null;
  return readFileSync(path.join(candidates[0], ".admin_password"), "utf8").trim();
}

async function sessionFromLogin() {
  const password = adminPassword();
  if (!password) return null;
  const email = process.env.NOTEES_ADMIN_EMAIL ?? firstUserEmail();
  const res = await fetch(API + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`login failed: ${res.status}`);
  const { token } = await res.json();
  if (typeof token !== "string" || token === "") throw new Error("login returned no token");
  return { token, password, cleanup: null };
}

function firstUserEmail() {
  const Database = requireFromStore("better-sqlite3");
  const db = new Database(RELAY_DB, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT email FROM "user" ORDER BY created_at LIMIT 1').get();
    if (!row) throw new Error(`no user rows in ${RELAY_DB}`);
    return row.email;
  } finally {
    db.close();
  }
}

/** Mint a temporary session row in the relay DB; returns token + cleanup. */
function sessionFromDbMint() {
  const Database = requireFromStore("better-sqlite3");
  const db = new Database(RELAY_DB);
  const user = db.prepare('SELECT id FROM "user" ORDER BY created_at LIMIT 1').get();
  if (!user) {
    db.close();
    throw new Error(`no user rows in ${RELAY_DB}`);
  }
  const token = `nt_${randomBytes(24).toString("base64url")}`;
  const hash = createHash("sha256").update(token).digest("hex");
  db.prepare(
    "INSERT INTO session (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  ).run(hash, user.id, Date.now(), Date.now() + 24 * 3600 * 1000);
  db.close();
  return {
    token,
    password: null,
    cleanup() {
      const d = new Database(RELAY_DB);
      try {
        d.prepare("DELETE FROM session WHERE token_hash = ?").run(hash);
      } finally {
        d.close();
      }
    },
  };
}

// ─── probe ─────────────────────────────────────────────────────────────────

const auth = (await sessionFromLogin()) ?? sessionFromDbMint();
if (auth.password === null) {
  throw new Error(
    "no admin password (NOTEES_ADMIN_PASSWORD or <stack>/.admin_password) — a minted session cannot unlock the keyed test workspace",
  );
}
// Idempotent environment (the Odoo setUp shape): the probe CREATES the
// disposable test workspace when absent instead of failing on a missing one.
{
  const { ensureTestWorkspace } = await import("../lib/test-workspace.mjs");
  const ensured = await ensureTestWorkspace({
    api: API,
    workspaceId: TARGET_WS,
    email: auth.email ?? undefined,
    password: auth.password,
  });
  if (ensured.created) console.log("test workspace was absent — created it (idempotent ensure)");
}
const browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
try {
  const context = await browser.newContext({ viewport: { width: VW, height: VH } });
  await context.addInitScript(
    ({ api, token, ws, theme }) => {
      localStorage.setItem("notees.serverUrl", api);
      localStorage.setItem("notees.sessionToken", token);
      localStorage.setItem("notees.workspaceId", ws);
      localStorage.setItem("notees.theme", theme);
    },
    { api: API, token: auth.token, ws: TARGET_WS, theme: THEME },
  );
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error("PAGE-ERR", String(e).slice(0, 200)));
  page.on("console", (m) => {
    if (m.type() === "error") console.error("CONSOLE-ERR", m.text().slice(0, 200));
  });

  await page.goto(WEB, { waitUntil: "commit", timeout: 60_000 });

  // Keyed workspace on a fresh browser profile: the unlock modal asks for the
  // account password — the same one the session logged in with. (A password
  // input carries no textbox role; target the input directly.) Whichever
  // boot outcome arrives first wins; both timing out is the failure path.
  // Readiness anchors on the top bar (present at every width); below the
  // sidebar's drawer breakpoint the hamburger reveals it.
  const sidebar = page.locator(".nt-sidebar");
  const unlockInput = page.locator('input[type="password"]');
  const outcome = await Promise.race([
    unlockInput.waitFor({ timeout: 60_000 }).then(() => "locked" ).catch(() => null),
    page.locator(".nt-topbar").waitFor({ timeout: 60_000 }).then(() => "open").catch(() => null),
  ]);
  if (outcome === null) {
    await page.screenshot({ path: "/tmp/sync-queue-fail.jpg", type: "jpeg", quality: 90 });
    console.log("FAILSHOT /tmp/sync-queue-fail.jpg");
    throw new Error("workspace never opened — neither the top bar nor the unlock modal arrived");
  }
  if (outcome === "locked") {
    await unlockInput.fill(auth.password);
    await page.getByRole("button", { name: /^unlock$/i }).click();
    await page.locator(".nt-topbar").waitFor({ timeout: 60_000 });
  }
  if (!(await sidebar.isVisible())) {
    await page.getByRole("button", { name: "Show sidebar" }).click();
    await sidebar.waitFor({ state: "visible", timeout: 15_000 });
  }

  // First author a small page WITH the transport open so its push acks and
  // lands on the completed feed ("Pushed") — the continuous list then shows
  // live + completed rows together.
  const authorPage = async (title) => {
    await page.keyboard.press("Control+k");
    const paletteInput = page.getByRole("textbox");
    await paletteInput.waitFor({ timeout: 15_000 });
    await paletteInput.fill(title);
    await page.waitForTimeout(600);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1800);
    await page.keyboard.press("Enter");
    for (const char of `${title} child 1`) {
      await page.keyboard.type(char);
      await page.waitForTimeout(90);
    }
    await page.keyboard.press("Enter");
    await page.waitForTimeout(250);
    for (const char of `${title} child 2`) {
      await page.keyboard.type(char);
      await page.waitForTimeout(90);
    }
  };

  await authorPage("sync queue done");
  await page.waitForTimeout(2_500);

  // The failure injection: pushes now die at the browser boundary, so the
  // storm ops sit in the outbox and retry. The transport base is
  // /api/relay/v2 (the batch push lives at /api/relay/v2/batch); pulls and
  // snapshot uploads are untouched — only the push batch route aborts.
  await page.route("**/api/relay/v2/batch", (route) => route.abort());

  await authorPage("sync queue probe");
  // Let the push cycle fail + retry so attempts climb and rows turn failed.
  await page.waitForTimeout(12_000);

  // Open the sync details modal: account popup → Sync entry.
  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: /Sync/ }).click();
  await page.getByRole("button", { name: "Hide completed" }).waitFor({ timeout: 15_000 });
  await page.getByText("Pushed").first().waitFor({ timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(2500); // the modal's own refresh interval churns
  await page.screenshot({ path: SHOT, type: "jpeg", quality: 90 });
  console.log("shot:", SHOT);

  // Expand the first group for the members view, capture again.
  const expander = page.getByRole("button", { name: /Show \d+ individual ops/ }).first();
  if (await expander.count() > 0) {
    await expander.click();
    await page.waitForTimeout(600);
    await page.screenshot({ path: SHOT_EXPANDED, type: "jpeg", quality: 90 });
    console.log("shot:", SHOT_EXPANDED);
    await expander.click();
    await page.waitForTimeout(300);
  } else {
    console.log("no grouped rows to expand — capture shows ungrouped state");
  }

  // Toggle Hide completed: the done rows leave, the live rows stay.
  await page.getByRole("button", { name: "Hide completed" }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: SHOT_HIDDEN, type: "jpeg", quality: 90 });
  console.log("shot:", SHOT_HIDDEN);
} finally {
  await browser.close();
  await auth.cleanup?.();
  console.log("probe done");
}
