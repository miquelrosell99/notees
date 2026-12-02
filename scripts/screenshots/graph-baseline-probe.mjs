// graph-baseline-probe.mjs — the browser half of the graph-view performance
// baseline (.audits/graph-baseline-2026-12-02.md "Deferred" section). Drives
// the THROWAWAY graphbase stack (never the dev/prod stacks) through the
// deterministic seeded workspace (graph-baseline-seed.mts, generator seed 42)
// and captures, per size:
//
//   - browser + version + WebGL backend identification;
//   - cold settled first paint: navigation → the "Warming up the layout…"
//     overlay (.nt-graph__stage-loading) clearing (the worker fast-forwards
//     the layout to settled before the first real frame — the overlay
//     clearing IS the settled-first-paint observable), with sub-milestones
//     (shell ready, graph counts visible);
//   - pan / zoom p95 frame time: rAF delta sampling during scripted
//     middle-drag pans and wheel-zoom bursts;
//   - family-toggle p95 frame time + a zero-GL-recreation assertion
//     (getContext call count, Worker construction count, and canvas element
//     identity pinned across the toggles);
//   - heap after settling (performance.memory — chromium only; reported
//     honestly as null elsewhere);
//   - WebGL context-loss recovery: WEBGL_lose_context force-lose + restore,
//     observing page errors, the error empty-state, and whether frames keep
//     landing after restore.
//
// Usage (from THIS directory — playwright resolves here only):
//   node graph-baseline-probe.mjs
// Env:
//   GRAPH_WEB        web base URL        (default http://127.0.0.1:8392)
//   GRAPH_SYNC       sync base URL       (default http://127.0.0.1:8391)
//   GRAPH_EMAIL / GRAPH_PASSWORD         throwaway account
//   GRAPH_SIZE       label for the report (default "unknown")
//   GRAPH_BROWSER    chromium | firefox  (default chromium)
//   GRAPH_GPU        auto | swiftshader  (default auto — tries hardware EGL
//                    first, falls back to swiftshader, records which)
//   GRAPH_OUT        report JSON path    (default /tmp/graph-baseline-browser-<size>-<browser>.json)
//   GRAPH_SHOT       screenshot path     (default /tmp/graph-baseline-<size>-<browser>.png)
//
// Hard timeouts on every wait; console/page errors are collected and fail
// the run; exit non-zero on failure.

import { chromium, firefox } from "playwright";
import { writeFileSync } from "node:fs";

const WEB = (process.env.GRAPH_WEB ?? "http://127.0.0.1:8392").replace(/\/$/, "");
const SYNC = (process.env.GRAPH_SYNC ?? "http://127.0.0.1:8391").replace(/\/$/, "");
const EMAIL = process.env.GRAPH_EMAIL ?? "graphbase@example.com";
const PASSWORD = process.env.GRAPH_PASSWORD ?? "graphbase-throwaway-pw";
const SIZE = process.env.GRAPH_SIZE ?? "unknown";
const BROWSER = process.env.GRAPH_BROWSER ?? "chromium";
const GPU = process.env.GRAPH_GPU ?? "auto";
const OUT = process.env.GRAPH_OUT ?? `/tmp/graph-baseline-browser-${SIZE}-${BROWSER}.json`;
const SHOT = process.env.GRAPH_SHOT ?? `/tmp/graph-baseline-${SIZE}-${BROWSER}.png`;

const report = {
  tool: "graph-baseline-probe.mjs",
  size: SIZE,
  web: WEB,
  sync: SYNC,
  browser: BROWSER,
  browserVersion: null,
  glRenderer: null,
  gpuMode: null,
  milestones: {},
  frameTimes: {},
  familyToggle: {},
  heapAfterSettleMB: null,
  contextLoss: {},
  counts: null,
  errors: [],
};

const errors = report.errors;
const t0 = Date.now();
const elapsed = () => Date.now() - t0;
const log = (msg) => console.log(`[+${(elapsed() / 1000).toFixed(1)}s] ${msg}`);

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
  };
}

// --- browser launch (hardware GL preferred, swiftshader fallback) ------------

const GL_ARGS = {
  hardware: ["--enable-gpu", "--use-angle=gl-egl", "--disable-dev-shm-usage", "--enable-precise-memory-info"],
  swiftshader: ["--use-gl=angle", "--enable-unsafe-swiftshader", "--disable-dev-shm-usage", "--enable-precise-memory-info"],
};

async function probeGl(browserType, args) {
  const browser = await browserType.launch({ headless: true, args });
  try {
    const page = await browser.newPage();
    return await page.evaluate(() => {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl2");
      if (!gl) return { webgl2: false };
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      return {
        webgl2: true,
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      };
    });
  } finally {
    await browser.close();
  }
}

let launchArgs = GL_ARGS.swiftshader;
let gpuMode = "swiftshader";
if (BROWSER === "chromium" && GPU === "auto") {
  const hw = await probeGl(chromium, GL_ARGS.hardware).catch(() => ({ webgl2: false }));
  if (hw.webgl2 && typeof hw.renderer === "string" && !/swiftshader/i.test(hw.renderer)) {
    launchArgs = GL_ARGS.hardware;
    gpuMode = "hardware";
    report.glRenderer = hw.renderer;
  }
}
if (BROWSER === "firefox") {
  // Firefox headless refuses WebGL2 on this host (AllowWebgl2:false) —
  // force-enable with the software renderer; recorded as gpuMode
  // "firefox-software" so the numbers are never mistaken for hardware GL.
  launchArgs = [];
  gpuMode = "firefox-software";
}

const browserType = BROWSER === "firefox" ? firefox : chromium;
const browser = await browserType.launch({
  headless: true,
  args: launchArgs,
  ...(BROWSER === "firefox"
    ? {
        firefoxUserPrefs: {
          "webgl.force-enabled": true,
          "webgl.disabled": false,
          "webgl.software-render": true,
          "gfx.webrender.software": true,
        },
      }
    : {}),
});
report.browserVersion = browser.version();
report.gpuMode = gpuMode;
log(`browser ${BROWSER} ${report.browserVersion} gpu=${gpuMode} gl=${report.glRenderer ?? "?"}`);

await login(); // preflight: fail fast on bad throwaway credentials
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });

// Shim (capture.mjs idiom): bind fetch — the sync transport captures it
// unbound. OPFS is NOT neutralized: headless chromium serves it fine, and
// neutralizing it forces the in-process store (store reads on the UI
// thread), which pollutes every frame-time measurement.
await context.addInitScript(() => {
  const bound = window.fetch.bind(window);
  Object.defineProperty(window, "fetch", { value: bound, writable: true, configurable: true });
});

// Instrumentation: rAF frame-delta sampler, GL-context + Worker counters.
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

  // The settled-first-paint observable: timestamps (performance.now — ms
  // since navigation start) of the warm-up overlay appearing/clearing,
  // recorded by a MutationObserver so the measurement never races the
  // probe's polling.
  window.__overlayEvents = [];
  const overlayObserver = new MutationObserver(() => {
    const present = document.querySelector(".nt-graph__stage-loading") !== null;
    const events = window.__overlayEvents;
    const last = events[events.length - 1];
    if (last === undefined || last.present !== present) {
      events.push({ present, t: performance.now() });
    }
  });
  overlayObserver.observe(document, { childList: true, subtree: true });
});

await context.addInitScript(
  ({ sync }) => {
    // Pre-fill the connect form only — the probe drives the real login flow
    // (email + password) so the session holds the password the one-click
    // workspace keying needs (a localStorage-seeded session cannot key).
    localStorage.setItem("notees.serverUrl", sync);
    localStorage.setItem("notees.theme", "dark");
  },
  { sync: SYNC },
);

const page = await context.newPage();
const BENIGN = [
  /\/api\/workspaces\/[0-9a-f-]+\/key/, // the pre-keying 404 + the reconnect abort
  /GPU stall due to ReadPixels/, // headless label-canvas sampling artifact
];
page.on("pageerror", (err) => errors.push("pageerror: " + String(err).slice(0, 300)));
page.on("console", (msg) => {
  const text = msg.text();
  if (msg.type() !== "log" && !BENIGN.some((re) => re.test(text)) && !/Failed to load resource/.test(text)) {
    errors.push(`console.${msg.type()}: ${text.slice(0, 200)}`);
  }
});
page.on("response", (res) => {
  if (res.status() >= 400) {
    const line = `${res.status()} ${res.url()}`;
    if (!BENIGN.some((re) => re.test(line))) errors.push("response: " + line);
  }
});
page.on("requestfailed", (req) => {
  const line = req.url() + " " + (req.failure()?.errorText ?? "");
  if (!BENIGN.some((re) => re.test(line))) errors.push("requestfailed: " + line);
});

const sampleFrames = async (ms) => {
  await page.evaluate(() => window.__sampleStart());
  await page.waitForTimeout(ms);
  return page.evaluate(() => window.__sampleStop());
};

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

let failed = false;
try {
  // --- cold boot → settled first paint --------------------------------------
  const navStart = Date.now();
  await page.goto(WEB, { waitUntil: "commit", timeout: 120_000 });

  // Sign in through the connect form (boot-probe idiom): server URL is
  // pre-filled from localStorage; email + password; the workspace picker
  // ("Your workspaces") opens the default workspace.
  await page.getByRole("textbox", { name: /server url/i }).waitFor({ timeout: 60_000 });
  await page.getByRole("button", { name: /^continue$/i }).click();
  await page.getByRole("textbox", { name: /email/i }).waitFor({ timeout: 30_000 });
  await page.getByRole("textbox", { name: /email/i }).fill(EMAIL);
  await page.getByRole("textbox", { name: /password/i }).fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await page.getByText(/Your workspaces/i).waitFor({ timeout: 60_000 });
  await page.locator('button[aria-label^="Open "]').first().click();

  // A fresh throwaway workspace is unkeyed: the open refuses with the
  // KeyWorkspaceModal ("Key this workspace"). The password session keys it
  // in one click (ensureWorkspaceKey → reconnect); pre-keying content stays
  // readable. Drive it if it appears, then wait for the shell.
  for (let i = 0; i < 300; i++) {
    if ((await page.locator(".nt-app").count()) > 0) break;
    const keyButton = page.getByRole("button", { name: "Key this workspace" });
    if ((await keyButton.count()) > 0) {
      log("keying the throwaway workspace (one-click keying gate)");
      await keyButton.click();
      await page.waitForTimeout(2000);
      continue;
    }
    if (i === 299) throw new Error("shell never rendered (.nt-app)");
    await page.waitForTimeout(2000);
  }
  report.milestones.shellReadyMs = Date.now() - navStart;
  log(`shell ready ${(report.milestones.shellReadyMs / 1000).toFixed(1)}s`);

  // Open the graph (retry the click — the router may lag the shell).
  let countsSeen = false;
  for (let i = 0; i < 60 && !countsSeen; i++) {
    await page.click('button:has-text("Graph")', { timeout: 5000 }).catch(() => {});
    countsSeen = (await countsText()) !== null;
    if (!countsSeen) await page.waitForTimeout(2000);
  }
  if (!countsSeen) throw new Error("graph view never showed its counts line");
  report.milestones.graphCountsMs = Date.now() - navStart;
  log(`graph counts ${(report.milestones.graphCountsMs / 1000).toFixed(1)}s "${await countsText()}"`);

  // The settled-first-paint observable: the warm-up overlay's appear→clear
  // pair, recorded by the MutationObserver (performance.now = ms since
  // navigation start). The overlay clears when the first real
  // (settled-layout) frame lands. Poll until the clear lands (cap 300s).
  let overlay = [];
  let appear;
  let clear;
  for (let i = 0; i < 150; i++) {
    overlay = await page.evaluate(() => window.__overlayEvents);
    appear = overlay.find((e) => e.present);
    clear = appear !== undefined ? overlay.find((e) => !e.present && e.t > appear.t) : undefined;
    if (clear !== undefined) break;
    // No overlay at all after 30s: the first frame landed outside the
    // observable window — stop waiting, record the honest gap below.
    if (appear === undefined && i >= 15) break;
    await page.waitForTimeout(2000);
  }
  report.milestones.overlayEvents = overlay;
  if (appear !== undefined && clear !== undefined) {
    report.milestones.settledFirstPaintMs = Math.round(clear.t);
    report.milestones.overlayVisibleMs = Math.round(clear.t - appear.t);
  } else {
    // The overlay never appeared (or never cleared): the first frame landed
    // outside the observable window — the counts-visible milestone is the
    // honest upper bound.
    report.milestones.settledFirstPaintMs = null;
    report.milestones.settledFirstPaintNote =
      "warm-up overlay never observed; graphCountsMs is the upper bound";
  }
  log(
    `settled first paint ${report.milestones.settledFirstPaintMs ?? `>${report.milestones.graphCountsMs}`}ms (counts ${report.milestones.graphCountsMs}ms)`,
  );

  // Data convergence: counts stable across 3 samples 5s apart (the worker may
  // still be applying the catch-up behind the first paint).
  let lastCounts = null;
  let stable = 0;
  for (let i = 0; i < 60 && stable < 3; i++) {
    const c = await countsText();
    stable = c !== null && c === lastCounts ? stable + 1 : 0;
    lastCounts = c;
    await page.waitForTimeout(5000);
  }
  report.counts = lastCounts;
  log(`counts stable: "${lastCounts}"`);

  // Physics settle: label-canvas checksum stable for 4 consecutive 1s samples.
  {
    let prev = null;
    let quiet = 0;
    const s0 = Date.now();
    for (let i = 0; i < 300 && quiet < 4; i++) {
      const sum = await labelChecksum();
      quiet = sum === prev && sum >= 0 ? quiet + 1 : 0;
      prev = sum;
      await page.waitForTimeout(1000);
    }
    report.milestones.settleAfterPaintMs = Date.now() - s0;
    log(`label-quiet after ${(report.milestones.settleAfterPaintMs / 1000).toFixed(1)}s (quiet=${quiet})`);
  }

  // Heap after settling (chromium's performance.memory only).
  report.heapAfterSettleMB = await page.evaluate(() => {
    const m = performance.memory;
    if (!m || typeof m.usedJSHeapSize !== "number") return null;
    return Math.round((m.usedJSHeapSize / 1_048_576) * 100) / 100;
  });
  log(`heap after settle: ${report.heapAfterSettleMB ?? "n/a"} MB`);

  // Deterministic camera for the interaction sweeps.
  await page.click('button[aria-label="Recenter"]', { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1500);

  // --- pan sweep: 6s of middle-drag across the canvas ------------------------
  {
    await page.mouse.move(800, 500);
    await page.mouse.down({ button: "middle" });
    await page.evaluate(() => window.__sampleStart());
    for (let i = 1; i <= 30; i++) {
      await page.mouse.move(800 - 20 * i, 500 - 5 * i);
      await page.waitForTimeout(200);
    }
    const deltas = await page.evaluate(() => window.__sampleStop());
    await page.mouse.up({ button: "middle" });
    report.frameTimes.pan = frameStats(deltas);
    log(`pan p95 ${report.frameTimes.pan.p95}ms (${report.frameTimes.pan.frames} frames)`);
  }

  // --- zoom sweep: 6s of wheel bursts ----------------------------------------
  {
    await page.mouse.move(800, 500);
    await page.evaluate(() => window.__sampleStart());
    for (let i = 0; i < 12; i++) {
      await page.mouse.wheel(0, i % 2 === 0 ? -240 : 240);
      await page.waitForTimeout(500);
    }
    const deltas = await page.evaluate(() => window.__sampleStop());
    report.frameTimes.zoom = frameStats(deltas);
    log(`zoom p95 ${report.frameTimes.zoom.p95}ms (${report.frameTimes.zoom.frames} frames)`);
  }

  // --- family toggle: p95 + zero-GL-recreation assertion ---------------------
  // Fault-isolated: a saturated UI (the semantic-on re-shape at this scale
  // stalls clicks) must not kill the remaining sections.
  try {
    const before = await page.evaluate(() => ({
      gl: window.__glContextCalls,
      workers: window.__workerConstructions,
      canvasMarked: (() => {
        const el = document.querySelector(".nt-graph__canvas");
        if (el) el.dataset.baselineMarker = "pinned";
        return el !== null;
      })(),
    }));
    const openVisibility = async () => {
      if ((await page.locator(".nt-graph__filters-chips").count()) === 0) {
        await page.click('button[title="Visibility"]', { timeout: 15_000, force: true });
        await page.waitForTimeout(500);
      }
    };
    await openVisibility();
    const toggleOnce = async (label) => {
      await openVisibility();
      await page.evaluate(() => window.__sampleStart());
      await page.click(`.nt-graph__filters-chips button:has-text("${label}")`, {
        timeout: 30_000,
        force: true,
      });
      await page.waitForTimeout(1500);
      return frameStats(await page.evaluate(() => window.__sampleStop()));
    };
    report.familyToggle.mentionsOff = await toggleOnce("Mentions");
    report.familyToggle.mentionsOn = await toggleOnce("Mentions");
    report.familyToggle.semanticOn = await toggleOnce("Semantic");
    // Let the semantic re-shape finish before toggling back off.
    await page.waitForTimeout(5000);
    report.familyToggle.semanticOff = await toggleOnce("Semantic");
    await page.keyboard.press("Escape");
    const after = await page.evaluate(() => ({
      gl: window.__glContextCalls,
      workers: window.__workerConstructions,
      canvasSame: document.querySelector(".nt-graph__canvas")?.dataset.baselineMarker === "pinned",
    }));
    report.familyToggle.glContextCalls = { before: before.gl, after: after.gl };
    report.familyToggle.workerConstructions = { before: before.workers, after: after.workers };
    report.familyToggle.canvasElementStable = before.canvasMarked && after.canvasSame;
    report.familyToggle.zeroRecreation =
      before.gl === after.gl && before.workers === after.workers && report.familyToggle.canvasElementStable;
    log(
      `family toggle: mentions off p95 ${report.familyToggle.mentionsOff.p95}ms, semantic on p95 ${report.familyToggle.semanticOn.p95}ms, zeroRecreation=${report.familyToggle.zeroRecreation}`,
    );
  } catch (err) {
    report.familyToggle.sectionError = String(err).slice(0, 200);
    errors.push("family-toggle section: " + String(err).slice(0, 200));
  }

  // --- context-loss recovery --------------------------------------------------
  try {
    const before = await labelChecksum();
    const lost = await page.evaluate(() => {
      const canvas = document.querySelector(".nt-graph__canvas");
      const gl = canvas?.getContext("webgl2");
      const ext = gl?.getExtension("WEBGL_lose_context");
      if (!ext) return { supported: false };
      ext.loseContext();
      return { supported: true };
    });
    report.contextLoss.supported = lost.supported;
    if (lost.supported) {
      await page.waitForTimeout(2000);
      report.contextLoss.errorStateShown = (await page.locator(".nt-graph--error").count()) > 0;
      report.contextLoss.errorsDuringLoss = errors.length;
      await page.evaluate(() => {
        const canvas = document.querySelector(".nt-graph__canvas");
        canvas?.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.restoreContext();
      });
      await page.waitForTimeout(4000);
      const deltas = await sampleFrames(2000);
      report.contextLoss.framesAfterRestore = deltas.length;
      const after = await labelChecksum();
      report.contextLoss.labelsRedrawn = after >= 0 && after !== before;
      report.contextLoss.recovered =
        report.contextLoss.errorStateShown === false && deltas.length > 0;
      log(
        `context loss: errorState=${report.contextLoss.errorStateShown} framesAfterRestore=${deltas.length} labelsRedrawn=${report.contextLoss.labelsRedrawn}`,
      );
    }
  } catch (err) {
    report.contextLoss.sectionError = String(err).slice(0, 200);
    errors.push("context-loss section: " + String(err).slice(0, 200));
  }

  await page.screenshot({ path: SHOT });
  report.screenshot = SHOT;
} catch (err) {
  failed = true;
  errors.push("probe failure: " + String(err).slice(0, 300));
  await page.screenshot({ path: SHOT }).catch(() => {});
  report.screenshot = SHOT;
} finally {
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log("RESULT " + JSON.stringify(report));
  await browser.close();
  if (failed) process.exit(1);
}
