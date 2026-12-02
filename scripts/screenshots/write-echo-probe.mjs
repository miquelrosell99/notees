// Write-echo probe (dev pair): measures the exit-edit and Enter-create echo
// latency against the deployed web bundle — the write-through ack +
// pending-echo overlay slice. Asserts the read-mode swap NEVER shows the
// pre-edit text (the overlay guarantee) and reports the ms until the store
// echo renders. TEST workspace; cleans up its scratch page.
import { readFileSync } from "node:fs";
import { randomFillSync } from "node:crypto";
import { newEnvelope } from "../../packages/protocol/dist/index.js";
import { launchProbeBrowser } from "./probe-lib.mjs";

function uuidv7() {
  const b = Buffer.alloc(16); randomFillSync(b); b.writeBigUInt64BE(BigInt(Date.now()), 0);
  b[6] = (b[6] & 0x0f) | 0x70; b[8] = (b[8] & 0x3f) | 0x80;
  return [b.subarray(0,4).toString("hex"),b.subarray(4,6).toString("hex"),b.subarray(6,8).toString("hex"),b.subarray(8,10).toString("hex"),b.subarray(10,16).toString("hex")].join("-");
}
const API_KEY = readFileSync("config/notees-dev/sync/api_key.txt", "utf8").trim();
const TEST_WS = "c491595f-9f94-5ade-a620-e30ed063d8d2";
let lastP = 0, logical = 0;
const hlc = () => { const now = Date.now(); if (now === lastP) logical += 1; else { lastP = now; logical = 0; } return { physical: now, logical }; };
const env = (opType, payload, affected) => newEnvelope({ workspaceId: TEST_WS, actorId: "3a1f0001-0000-7000-8000-000000000001", deviceId: "write-echo-probe", hlc: hlc(), affectedNodeIds: affected, opType, payload });

const pageId = uuidv7();
const blockId = uuidv7();
const batch = async (envelopes) => {
  const r = await fetch("http://localhost:8379/api/relay/v2/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": API_KEY },
    body: JSON.stringify({ envelopes }),
  });
  if (!r.ok) throw new Error(`batch: ${r.status}`);
};
await batch([
  env("object.create", { objectId: pageId, isEmbedded: false, classIds: [], contentAst: [{ type: "text", text: "Write-echo probe scratch" }] }, [pageId]),
  env("object.create", { objectId: blockId, parentId: pageId, contentAst: [{ type: "text", text: "old" }] }, [blockId]),
]);

const browser = await launchProbeBrowser();
let failed = false;
try {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await ctx.newPage();
  await page.addInitScript(([url, key, ws]) => {
    localStorage.setItem("notees.serverUrl", url);
    localStorage.setItem("notees.sessionToken", key);
    localStorage.setItem("notees.workspaceId", ws);
  }, ["http://localhost:8379", API_KEY, TEST_WS]);
  await page.goto(`http://localhost:8380/${pageId}`, { waitUntil: "commit", timeout: 60_000 });
  for (let i = 0; i < 40; i += 1) {
    await page.waitForTimeout(1500);
    if (await page.evaluate(() => !/Catching up|Connecting|Loading/i.test(document.body.innerText))) break;
  }
  await page.waitForSelector(`[data-block-id="${blockId}"] .nt-block-content`, { timeout: 30_000 });

  // Instrument BEFORE the gesture: record the first read-mode text the row
  // shows after the editor unmounts, and when the target text renders.
  await page.evaluate((target) => {
    window.__echo = { unmountText: null, foundAt: null, t0: null };
    const obs = new MutationObserver(() => {
      const editor = document.querySelector(".nt-block-text");
      const content = [...document.querySelectorAll(".nt-block-content")].find(
        (el) => el.closest(".nt-block")?.getAttribute("data-block-id") !== null,
      );
      if (window.__echo.unmountText === null && editor === null && content !== undefined && window.__echo.t0 !== null) {
        window.__echo.unmountText = content.textContent;
      }
      if (window.__echo.foundAt === null && window.__echo.t0 !== null) {
        const hit = [...document.querySelectorAll(".nt-block-content")].some(
          (el) => el.textContent === target && el.querySelector(".nt-block-text") === null,
        );
        if (hit) window.__echo.foundAt = performance.now();
      }
    });
    obs.observe(document.body, { subtree: true, childList: true, characterData: true });
  }, "new text");

  // Gesture 1: edit + blur-exit.
  await page.click(`[data-block-id="${blockId}"] .nt-block-content`);
  await page.waitForSelector(".nt-block-text", { timeout: 10_000 });
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("new text");
  await page.evaluate(() => { window.__echo.t0 = performance.now(); });
  await page.evaluate(() => {
    const editor = document.querySelector(".nt-block-text");
    editor?.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
    editor?.blur();
  });
  await page.waitForFunction(() => window.__echo.foundAt !== null, undefined, { timeout: 10_000 });
  const echo = await page.evaluate(() => window.__echo);
  const echoMs = Math.round(echo.foundAt - echo.t0);
  const staleFrame = echo.unmountText !== null && echo.unmountText !== "new text";
  console.log(`exit-edit: first read-mode text = ${JSON.stringify(echo.unmountText)}; echo rendered in ${echoMs}ms`);
  if (staleFrame) {
    console.error(`FAIL: the read-mode swap showed stale text ${JSON.stringify(echo.unmountText)}`);
    failed = true;
  }

  // Gesture 2: Enter-create — time until the new sibling row exists.
  await page.click(`[data-block-id="${blockId}"] .nt-block-content`);
  await page.waitForSelector(".nt-block-text", { timeout: 10_000 });
  await page.keyboard.press("End");
  const createT0 = Date.now();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (known) => document.querySelectorAll(".nt-block").length > known,
    2, // title row + the one block
    { timeout: 10_000 },
  );
  console.log(`enter-create: new row in the DOM ${Date.now() - createT0}ms after Enter`);
} finally {
  await browser.close();
  // Cleanup: trash the scratch page (subtree rides along).
  await batch([env("object.delete", { objectId: pageId }, [pageId])]).catch((e) => console.warn("cleanup:", e.message));
}
if (failed) process.exit(1);
console.log("WRITE-ECHO-PASS");
