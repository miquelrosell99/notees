// Collapsed-row + prose-mode shift probe: measure the editing row's text
// offset and the subtree geometry across the mode transition.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import { newEnvelope } from "../../packages/protocol/dist/index.js";
import { randomFillSync } from "node:crypto";
function uuidv7() {
  const b = Buffer.alloc(16); randomFillSync(b); b.writeBigUInt64BE(BigInt(Date.now()), 0);
  b[6] = (b[6] & 0x0f) | 0x70; b[8] = (b[8] & 0x3f) | 0x80;
  return [b.subarray(0,4).toString("hex"),b.subarray(4,6).toString("hex"),b.subarray(6,8).toString("hex"),b.subarray(8,10).toString("hex"),b.subarray(10,16).toString("hex")].join("-");
}
const API_KEY = readFileSync("config/notees-dev/sync/api_key.txt", "utf8").trim();
const TEST_WS = "c491595f-9f94-5ade-a620-e30ed063d8d2";
let lastP = 0, logical = 0;
const hlc = () => { const now = Date.now(); if (now === lastP) logical += 1; else { lastP = now; logical = 0; } return { physical: now, logical }; };
const env = (opType, payload, affected) => newEnvelope({ workspaceId: TEST_WS, actorId: "3a1f0001-0000-7000-8000-000000000001", deviceId: "shift-probe", hlc: hlc(), affectedNodeIds: affected, opType, payload });
const pageId = uuidv7();
const parent = uuidv7();
const kid = uuidv7();
const flat = uuidv7();
const seed = await fetch("http://localhost:8379/api/relay/v2/batch", { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": API_KEY }, body: JSON.stringify({ envelopes: [
  env("object.create", { objectId: pageId, isEmbedded: false, classIds: [], contentAst: [{ type: "text", text: "Shift Probe" }] }, [pageId]),
  env("object.create", { objectId: parent, parentId: pageId, contentAst: [{ type: "text", text: "parent with kids" }] }, [parent]),
  env("object.create", { objectId: kid, parentId: parent, contentAst: [{ type: "text", text: "the child" }] }, [kid]),
  env("object.create", { objectId: flat, parentId: pageId, contentAst: [{ type: "text", text: "flat sibling" }] }, [flat]),
] }) });
if (!seed.ok) { console.error("seed failed:", seed.status); process.exit(1); }

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
const page = await ctx.newPage();
await page.addInitScript(([url, key, ws]) => {
  localStorage.setItem("notees.serverUrl", url);
  localStorage.setItem("notees.sessionToken", key);
  localStorage.setItem("notees.workspaceId", ws);
  localStorage.setItem("notees.theme", "dark");
}, ["http://localhost:8379", API_KEY, TEST_WS]);
await page.goto(`http://localhost:8380/${pageId}`, { waitUntil: "commit", timeout: 60_000 });
for (let i = 0; i < 40; i += 1) {
  await page.waitForTimeout(3000);
  if (await page.evaluate(() => !/Catching up|Connecting|Loading/i.test(document.body.innerText))) break;
}
await page.waitForSelector(".nt-block-content", { timeout: 20_000 });

const PROSE = process.env.PROSE === "1";
if (PROSE) {
  // Toggle prose mode via the keyboard chord if exposed, else the view-mode
  // button; fall back to the nt-prose class on the page root for measurement.
  await page.evaluate(() => document.querySelector(".nt-page")?.classList.add("nt-prose"));
  await page.waitForTimeout(300);
}

const snapshot = () => page.evaluate(() => {
  const rows = [...document.querySelectorAll(".nt-block")].map((row) => {
    const content = row.querySelector(".nt-block-content") ?? row.querySelector(".nt-title-content");
    const r = row.getBoundingClientRect();
    const c = content?.getBoundingClientRect();
    return {
      cls: row.className.replace("nt-block", "").trim().slice(0, 40),
      top: Math.round(r.top * 10) / 10, h: Math.round(r.height * 10) / 10,
      contentX: c ? Math.round(c.left * 10) / 10 : null,
      editing: row.classList.contains("nt-block--editing"),
    };
  });
  return rows;
});

console.log("READ   :", JSON.stringify(await snapshot()));
// Hover the parent row (pill reveal) WITHOUT editing.
const parentContent = page.locator(".nt-block-content").nth(1);
await parentContent.hover();
await page.waitForTimeout(400);
console.log("HOVER  :", JSON.stringify(await snapshot()));
// Click into it (edit).
await parentContent.click();
await page.waitForSelector(".nt-block--editing [contenteditable='true']", { timeout: 8_000 });
await page.waitForTimeout(400);
console.log("EDIT   :", JSON.stringify(await snapshot()));
await page.screenshot({ path: "/tmp/shift-edit.jpg", type: "jpeg", quality: 85 });
await browser.close();
await fetch("http://localhost:8379/api/relay/v2/batch", { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": API_KEY }, body: JSON.stringify({ envelopes: [env("object.delete", { objectId: pageId, permanent: true }, [pageId])] }) });
console.log("cleanup: done");
