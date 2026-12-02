// graph-togglestorm-probe.mjs — the family-toggle settling-storm measurement
// (.audits/graph-togglestorm-2026-12-02.md). The committed baseline probe
// samples 1.5 s per toggle; the storm (a family toggled ON reheats the
// engine and streams large position deltas while the sim settles) outlasts
// that window by an order of magnitude. This probe samples a long window
// per toggle (from the click to label-quiet, capped) and records the frame
// distribution across the whole settle, plus the first-1.5s subwindow for
// comparability with the baseline probe's numbers. It also captures a
// settled screenshot after every toggle's rest state (Recenter first, so
// the camera is deterministic) for the before/after pixel-parity check.
//
// Same throwaway-stack discipline as graph-baseline-probe.mjs (never the
// dev/prod stacks).
//
// Usage (from THIS directory — playwright resolves here only):
//   node graph-togglestorm-probe.mjs
// Env:
//   GRAPH_WEB / GRAPH_SYNC     throwaway stack URLs (defaults :8396/:8395)
//   GRAPH_EMAIL / GRAPH_PASSWORD  throwaway account
//   GRAPH_SIZE                 label for the report (default "unknown")
//   GRAPH_STORM_MS             per-toggle sampling cap (default 45000)
//   GRAPH_OUT                  report JSON (default /tmp/graph-togglestorm-<size>.json)
//   GRAPH_SHOT_DIR             settled screenshots dir (default /tmp/graph-togglestorm-<size>)

import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";

const WEB = (process.env.GRAPH_WEB ?? "http://127.0.0.1:8396").replace(/\/$/, "");
const SYNC = (process.env.GRAPH_SYNC ?? "http://127.0.0.1:8395").replace(/\/$/, "");
const EMAIL = process.env.GRAPH_EMAIL ?? "graphbase@example.com";
const PASSWORD = process.env.GRAPH_PASSWORD ?? "graphbase-throwaway-pw";
const SIZE = process.env.GRAPH_SIZE ?? "unknown";
const STORM_MS = parseInt(process.env.GRAPH_STORM_MS ?? "45000", 10);
const OUT = process.env.GRAPH_OUT ?? `/tmp/graph-togglestorm-${SIZE}.json`;
const SHOT_DIR = process.env.GRAPH_SHOT_DIR ?? `/tmp/graph-togglestorm-${SIZE}`;

const report = {
  tool: "graph-togglestorm-probe.mjs",
  size: SIZE,
  web: WEB,
  sync: SYNC,
  stormWindowMs: STORM_MS,
  counts: null,
  toggles: {},
  zeroRecreation: null,
  errors: [],
};
const errors = report.errors;
const t0 = Date.now();
const log = (msg) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)] * 100) / 100;
}

function frameStats(deltas) {
  const sorted = [...deltas].sort((a, b) => a - b);
  return {
    frames: deltas.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: percentile(sorted, 100),
    mean:
      deltas.length === 0
        ? null
        : Math.round((deltas.reduce((s, d) => s + d, 0) / deltas.length) * 100) / 100,
    over33: deltas.filter((d) => d > 33).length,
  };
}

async function login() {
  const res = await fetch(`${SYNC}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login failed: ${res.status}`);
  const { token } = await res.json();
  if (typeof token !== "string" || token === "") throw new Error("login returned no token");
  return token;
}

const browser = await chromium.launch({
  headless: true,
  args: ["--enable-gpu", "--use-angle=gl-egl", "--disable-dev-shm-usage", "--enable-precise-memory-info"],
});
report.browserVersion = browser.version();
await login();
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
await context.addInitScript(() => {
  const bound = window.fetch.bind(window);
  Object.defineProperty(window, "fetch", { value: bound, writable: true, configurable: true });
});
await context.addInitScript(() => {
  window.__sampler = { deltas: [], last: 0, running: false };
  window.__sampleStart = () => {
    window.__sampler.deltas = [];
    window.__sampler.last = 0;
    window.__sampler.running = true;
  };
  window.__sampleStop = () => {
    window.__sampler.running = false;
    return window.__sampler.deltas;
  };
  const loop = (ts) => {
    if (window.__sampler.running) {
      if (window.__sampler.last !== 0) window.__sampler.deltas.push(ts - window.__sampler.last);
      window.__sampler.last = ts;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.__glContextCalls = 0;
  const nativeGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    if (type === "webgl" || type === "webgl2") window.__glContextCalls += 1;
    return nativeGetContext.call(this, type, ...rest);
  };
  window.__workerConstructions = 0;
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      window.__workerConstructions += 1;
      super(...args);
    }
  };
});
await context.addInitScript(
  ({ sync }) => {
    localStorage.setItem("notees.serverUrl", sync);
    localStorage.setItem("notees.theme", "dark");
  },
  { sync: SYNC },
);

const page = await context.newPage();
const BENIGN = [
  /\/api\/workspaces\/[0-9a-f-]+\/key/,
  /GPU stall due to ReadPixels/,
];
page.on("pageerror", (err) => errors.push("pageerror: " + String(err).slice(0, 300)));
page.on("console", (msg) => {
  const text = msg.text();
  if (msg.type() !== "log" && !BENIGN.some((re) => re.test(text)) && !/Failed to load resource/.test(text)) {
    errors.push(`console.${msg.type()}: ${text.slice(0, 200)}`);
  }
});

const countsText = () =>
  page.evaluate(() => document.querySelector(".nt-graph__counts")?.textContent ?? null);

const labelChecksum = () =>
  page.evaluate(() => {
    const lc = document.querySelector(".nt-graph__labels");
    if (lc === null) return -1;
    const c = document.createElement("canvas");
    c.width = 200;
    c.height = 125;
    const ctx = c.getContext("2d");
    ctx.drawImage(lc, 0, 0, 200, 125);
    const d = ctx.getImageData(0, 0, 200, 125).data;
    let sum = 0;
    for (let i = 3; i < d.length; i += 4) sum = (sum + d[i]) % 1_000_003;
    return sum;
  });

// Wait until the label canvas is quiet for `quietNeeded` consecutive 1s
// samples (the settle observable the baseline probe uses), capped.
async function waitQuiet(quietNeeded, capMs) {
  let prev = null;
  let quiet = 0;
  const start = Date.now();
  while (quiet < quietNeeded && Date.now() - start < capMs) {
    const sum = await labelChecksum();
    quiet = sum === prev && sum >= 0 ? quiet + 1 : 0;
    prev = sum;
    await page.waitForTimeout(1000);
  }
  return { quiet, ms: Date.now() - start };
}

mkdirSync(SHOT_DIR, { recursive: true });

let failed = false;
try {
  await page.goto(WEB, { waitUntil: "commit", timeout: 120_000 });
  await page.getByRole("textbox", { name: /server url/i }).waitFor({ timeout: 60_000 });
  await page.getByRole("button", { name: /^continue$/i }).click();
  await page.getByRole("textbox", { name: /email/i }).waitFor({ timeout: 30_000 });
  await page.getByRole("textbox", { name: /email/i }).fill(EMAIL);
  await page.getByRole("textbox", { name: /password/i }).fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await page.getByText(/Your workspaces/i).waitFor({ timeout: 60_000 });
  await page.locator('button[aria-label^="Open "]').first().click();
  for (let i = 0; i < 300; i++) {
    if ((await page.locator(".nt-app").count()) > 0) break;
    const keyButton = page.getByRole("button", { name: "Key this workspace" });
    if ((await keyButton.count()) > 0) {
      await keyButton.click();
      await page.waitForTimeout(2000);
      continue;
    }
    if (i === 299) throw new Error("shell never rendered (.nt-app)");
    await page.waitForTimeout(2000);
  }
  let countsSeen = false;
  for (let i = 0; i < 60 && !countsSeen; i++) {
    await page.click('button:has-text("Graph")', { timeout: 5000 }).catch(() => {});
    countsSeen = (await countsText()) !== null;
    if (!countsSeen) await page.waitForTimeout(2000);
  }
  if (!countsSeen) throw new Error("graph view never showed its counts line");
  log(`graph counts "${await countsText()}"`);

  // Converge + settle before the first toggle.
  let lastCounts = null;
  let stable = 0;
  for (let i = 0; i < 60 && stable < 3; i++) {
    const c = await countsText();
    stable = c !== null && c === lastCounts ? stable + 1 : 0;
    lastCounts = c;
    await page.waitForTimeout(5000);
  }
  report.counts = lastCounts;
  const boot = await waitQuiet(4, 120_000);
  log(`initial settle quiet=${boot.quiet} after ${(boot.ms / 1000).toFixed(1)}s`);

  const glBefore = await page.evaluate(() => ({
    gl: window.__glContextCalls,
    workers: window.__workerConstructions,
  }));

  const openVisibility = async () => {
    if ((await page.locator(".nt-graph__filters-chips").count()) === 0) {
      await page.click('button[title="Visibility"]', { timeout: 15_000, force: true });
      await page.waitForTimeout(500);
    }
  };

  // One toggle: click, then sample frames until the layout is label-quiet
  // (the storm's end) or the cap; then Recenter + a settled screenshot.
  const stormToggle = async (label, name) => {
    await openVisibility();
    await page.evaluate(() => window.__sampleStart());
    const clickT = Date.now();
    await page.click(`.nt-graph__filters-chips button:has-text("${label}")`, {
      timeout: 30_000,
      force: true,
    });
    // Poll quiet once a second while the sampler runs; stop at quiet or cap.
    let prev = null;
    let quiet = 0;
    let settledMs = null;
    while (Date.now() - clickT < STORM_MS) {
      const sum = await labelChecksum();
      quiet = sum === prev && sum >= 0 ? quiet + 1 : 0;
      prev = sum;
      if (quiet >= 3) {
        settledMs = Date.now() - clickT;
        break;
      }
      await page.waitForTimeout(1000);
    }
    const deltas = await page.evaluate(() => window.__sampleStop());
    const stats = frameStats(deltas);
    // The baseline-comparable subwindow: the first ~1.5s of the storm.
    const firstWindow = frameStats(deltas.filter((_, i) => i < 90));
    await page.keyboard.press("Escape");
    await page.click('button[aria-label="Recenter"]', { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOT_DIR}/${name}.png` });
    report.toggles[name] = { storm: stats, first90Frames: firstWindow, settledMs };
    log(
      `${name}: storm p95 ${stats.p95}ms max ${stats.max}ms >33ms ${stats.over33}/${stats.frames}` +
        ` (first90 p95 ${firstWindow.p95}ms) settled ${settledMs === null ? ">" + STORM_MS : settledMs}ms`,
    );
  };

  await stormToggle("Mentions", "mentionsOff");
  await stormToggle("Mentions", "mentionsOn");
  await stormToggle("Semantic", "semanticOn");
  await stormToggle("Semantic", "semanticOff");

  const glAfter = await page.evaluate(() => ({
    gl: window.__glContextCalls,
    workers: window.__workerConstructions,
  }));
  report.zeroRecreation = glBefore.gl === glAfter.gl && glBefore.workers === glAfter.workers;
  report.glContextCalls = { before: glBefore.gl, after: glAfter.gl };
  report.workerConstructions = { before: glBefore.workers, after: glAfter.workers };
  log(`zeroRecreation=${report.zeroRecreation}`);
} catch (err) {
  failed = true;
  errors.push("probe failure: " + String(err).slice(0, 300));
  await page.screenshot({ path: `${SHOT_DIR}/failure.png` }).catch(() => {});
} finally {
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log("RESULT " + JSON.stringify(report.toggles));
  await browser.close();
  if (failed) process.exit(1);
}
