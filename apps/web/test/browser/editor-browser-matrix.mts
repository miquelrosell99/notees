/**
 * Real-browser editor matrix — drives the bundled editor fixture
 * (build-fixture.mjs) in headless Chromium and Firefox through playwright
 * route interception (NO dev server): the page, the bundle, and the sql.js
 * wasm are served from memory/disk.
 *
 * The matrix covers the browser-sensitive behaviors jsdom cannot: real
 * caret placement, real keyboard gestures, IME composition (Chromium CDP),
 * real clipboard paste, blur flush, and remote-refresh convergence. Run:
 *
 *   node test/browser/editor-browser-matrix.mts [--browser chromium|firefox|all]
 *
 * Exit code 1 when any case fails. The printed matrix is the honest
 * coverage record: a case that cannot run on a browser is reported as
 * SKIP with the reason, never silently dropped.
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { chromium, firefox, type Browser, type Page } from "playwright";

// @ts-expect-error — plain-JS build script (node-run, no declarations)
import { buildFixture } from "./build-fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "../..");

const PAGE_ID = "0192c000-0000-7000-8000-000000000010";
const BLOCK_A = "0192c000-0000-7000-8000-0000000000a1";
const BLOCK_B = "0192c000-0000-7000-8000-0000000000b2";
const NODE_ALPHA = "0192c000-0000-7000-8000-0000000000f6";

const text = (value: string) => [{ type: "text", text: value }];

interface CaseResult {
  browser: string;
  name: string;
  status: "pass" | "fail" | "skip";
  detail: string;
}

const results: CaseResult[] = [];

/** The browser under test (set by the driver loop — bootPage reads it). */
let CURRENT_BROWSER: "chromium" | "firefox" = "chromium";

function record(browser: string, name: string, status: CaseResult["status"], detail = ""): void {
  results.push({ browser, name, status, detail });
  const mark = status === "pass" ? "PASS" : status === "fail" ? "FAIL" : "SKIP";
  console.log(`  [${mark}] ${name}${detail !== "" ? ` — ${detail}` : ""}`);
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function astText(ast: unknown): string {
  if (!Array.isArray(ast)) return JSON.stringify(ast);
  return ast
    .map((token) => {
      const t = token as Record<string, unknown>;
      if (t.type === "text" || t.type === "typed_link") return String(t.text ?? "");
      if (t.type === "hard_break") return "\n";
      return `<${String(t.type)}>`;
    })
    .join("");
}

// --- page boot -----------------------------------------------------------------

const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>editor fixture</title></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`;

async function bootPage(
  browser: Browser,
  blocks: Array<{ id: string; parentId?: string; ast: unknown[] }>,
  extraNodes: Array<{ id: string; name: string }> = [],
  browserName: "chromium" | "firefox" = "chromium",
): Promise<Page> {
  const context = await browser.newContext(
    // Firefox's playwright build rejects the clipboard permission names —
    // the paste case falls back to a synthetic ClipboardEvent there.
    CURRENT_BROWSER === "chromium" ? { permissions: ["clipboard-read", "clipboard-write"] } : {},
  );
  const bundle = fs.readFileSync(BUNDLE_PATH);
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") {
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: HTML });
    }
    if (url.pathname === "/fixture.js") {
      return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: bundle });
    }
    if (url.pathname.startsWith("/wasm/") && url.pathname.endsWith(".wasm")) {
      // The sql.js browser build asks for sql-wasm-browser.wasm; the node
      // build for sql-wasm.wasm — serve whichever dist file it names.
      const file = path.join(webRoot, "node_modules/sql.js/dist", path.basename(url.pathname));
      return route.fulfill({ contentType: "application/wasm", body: fs.readFileSync(file) });
    }
    return route.abort();
  });
  void browserName;
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`  [pageerror] ${error.message}`));
  await page.goto("http://fixture.local/");
  await page.waitForFunction(() => typeof (window as never as { fixture?: unknown }).fixture === "object");
  await page.evaluate(
    async ({ blocks, extraNodes }) => {
      const fixture = (window as never as { fixture: FixtureApi }).fixture;
      await fixture.setup([
        ...extraNodes.map((node) => ({ id: node.id, ast: [{ type: "text", text: node.name }] })),
        ...blocks,
      ]);
    },
    { blocks, extraNodes },
  );
  await page.waitForSelector(".nt-block-content", { timeout: 30_000 });
  return page;
}

interface FixtureApi {
  setup(blocks: Array<{ id: string; parentId?: string; ast: unknown[] }>): Promise<void>;
  remoteUpdate(blockId: string, text: string): Promise<void>;
  writes(): number;
  tree(): Array<{ id: string; contentAst: unknown[]; children: unknown[] }>;
  editorState(): { text: string; focused: boolean } | null;
}

let BUNDLE_PATH = "";

async function readTree(page: Page) {
  return page.evaluate(() => (window as never as { fixture: FixtureApi }).fixture.tree());
}

async function writes(page: Page): Promise<number> {
  return page.evaluate(() => (window as never as { fixture: FixtureApi }).fixture.writes());
}

/** Click the nth block's content (at its text start, so the click never
 *  lands on an atomic pill — a pill's first click SELECTS it) and wait for
 *  its editor to mount. */
async function clickIntoBlock(page: Page, index: number): Promise<void> {
  await page.locator(".nt-block-content").nth(index).click({ position: { x: 2, y: 2 } });
  await page.waitForSelector(".nt-block-text", { timeout: 10_000 });
}

/** Wait past the 400 ms save debounce. */
async function waitSaved(page: Page): Promise<void> {
  await page.waitForTimeout(700);
}

/** Paste through the real clipboard when the browser allows it, else a synthetic ClipboardEvent. */
async function pasteText(page: Page, text: string): Promise<"clipboard" | "synthetic"> {
  const viaClipboard = await page
    .evaluate(async (value) => {
      await navigator.clipboard.writeText(value);
      return true;
    }, text)
    .then(() => true)
    .catch(() => false);
  if (viaClipboard) {
    await page.keyboard.press("Control+V");
    await page.waitForTimeout(100);
    // The keyboard chord only pastes when the clipboard read was granted;
    // verify something landed, else fall through to the synthetic event.
    const landed = await page.evaluate(
      (expected) => document.querySelector(".nt-block-text")?.textContent?.includes(expected.split("\n")[0]!) ?? false,
      text,
    );
    if (landed) return "clipboard";
  }
  await page.evaluate((value) => {
    const editor = document.querySelector(".nt-block-text");
    if (editor === null) throw new Error("no editor to paste into");
    const data = new DataTransfer();
    data.setData("text/plain", value);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    // Firefox ignores the constructor's clipboardData init key.
    Object.defineProperty(event, "clipboardData", { value: data });
    editor.dispatchEvent(event);
  }, text);
  return "synthetic";
}

// --- the cases -----------------------------------------------------------------

async function caseTypingSaves(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [{ id: BLOCK_A, ast: text("hello") }]);
  try {
    await clickIntoBlock(page, 0);
    await page.keyboard.press("End");
    await page.keyboard.type(" world");
    await waitSaved(page);
    const tree = await readTree(page);
    assert(astText(tree[0]!.contentAst) === "hello world", `expected "hello world", got ${JSON.stringify(astText(tree[0]!.contentAst))}`);
    record(name, "typing saves (debounced flush)", "pass");
  } finally {
    await page.context().close();
  }
}

async function caseEnterMidSplit(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [{ id: BLOCK_A, ast: text("hello world") }]);
  try {
    await clickIntoBlock(page, 0);
    await page.keyboard.press("End");
    for (let i = 0; i < 5; i += 1) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    const tree = await readTree(page);
    assert(tree.length === 2, `expected 2 blocks, got ${tree.length}`);
    assert(astText(tree[0]!.contentAst) === "hello ", `head: ${JSON.stringify(astText(tree[0]!.contentAst))}`);
    assert(astText(tree[1]!.contentAst) === "world", `tail: ${JSON.stringify(astText(tree[1]!.contentAst))}`);
    const state = await page.evaluate(() => (window as never as { fixture: FixtureApi }).fixture.editorState());
    assert(state !== null && state.focused && state.text === "world", "caret did not land in the new block");
    record(name, "Enter mid-text splits and lands the caret", "pass");
  } finally {
    await page.context().close();
  }
}

async function caseBackspaceMerge(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [
    { id: BLOCK_A, ast: text("hello ") },
    { id: BLOCK_B, ast: text("world") },
  ]);
  try {
    await clickIntoBlock(page, 1);
    await page.keyboard.press("Home");
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(300);
    const tree = await readTree(page);
    assert(tree.length === 1, `expected 1 block, got ${tree.length}`);
    assert(astText(tree[0]!.contentAst) === "hello world", `merged: ${JSON.stringify(astText(tree[0]!.contentAst))}`);
    record(name, "Backspace at start merges into the previous block", "pass");
  } finally {
    await page.context().close();
  }
}

async function caseSelectionAcrossMention(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(
    browser,
    [
      {
        id: BLOCK_A,
        ast: [
          { type: "text", text: "see " },
          { type: "mention", targetNodeId: NODE_ALPHA, linkId: "0192c000-0000-7000-8000-00000000aa01" },
          { type: "text", text: " tail" },
        ],
      },
    ],
    [{ id: NODE_ALPHA, name: "Alpha" }],
  );
  try {
    // The mention block is row 1 — the Alpha target page renders as row 0.
    await clickIntoBlock(page, 1);
    await page.keyboard.press("Home");
    // Select "e Alpha t" ([2, 11) of "see Alpha tail" — 5 shift+steps: the
    // pill is ONE atomic step (4 → 9) for the extending selection.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    for (let i = 0; i < 5; i += 1) await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.type("X");
    await waitSaved(page);
    const tree = await readTree(page);
    const prose = astText(tree[1]!.contentAst);
    assert(prose === "seXail", `expected "seXail", got ${JSON.stringify(prose)}`);
    const pills = await page.locator(".nt-block-text [data-atom-key]").count();
    assert(pills === 0, `expected the covered mention to flatten, ${pills} pills remain`);
    record(name, "selection across a mention splices honestly", "pass");
  } finally {
    await page.context().close();
  }
}

async function caseImeCommit(browser: Browser, name: string): Promise<void> {
  // Mid-text composition (a trailing-space caret is a Chromium CDP edge —
  // the collapsed space at the very end is consumed by the simulation, not
  // by the editor).
  const page = await bootPage(browser, [{ id: BLOCK_A, ast: text("hello world") }]);
  try {
    await clickIntoBlock(page, 0);
    await page.keyboard.press("End");
    for (let i = 0; i < 5; i += 1) await page.keyboard.press("ArrowLeft");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", {
      text: "にほん",
      selectionStart: 3,
      selectionEnd: 3,
    });
    await page.waitForTimeout(700); // past the save debounce
    const during = await readTree(page);
    assert(
      astText(during[0]!.contentAst) === "hello world",
      `intermediate composition text leaked to a save: ${JSON.stringify(astText(during[0]!.contentAst))}`,
    );
    const duringDom = await page.evaluate(() => document.querySelector(".nt-block-text")?.textContent);
    assert(duringDom === "hello にほんworld", `composition not visible in the DOM: ${JSON.stringify(duringDom)}`);
    await cdp.send("Input.insertText", { text: "にほん" });
    await waitSaved(page);
    const after = await readTree(page);
    assert(astText(after[0]!.contentAst) === "hello にほんworld", `committed: ${JSON.stringify(astText(after[0]!.contentAst))}`);
    // The caret survived composition: typing continues at its end.
    await page.keyboard.type("!");
    await waitSaved(page);
    const typed = await readTree(page);
    assert(astText(typed[0]!.contentAst) === "hello にほん!world", `caret lost after composition: ${JSON.stringify(astText(typed[0]!.contentAst))}`);
    record(name, "IME composition never saves intermediate text; the caret survives", "pass");
  } finally {
    await page.context().close();
  }
}

async function caseImeCancel(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [{ id: BLOCK_A, ast: text("hello") }]);
  try {
    await clickIntoBlock(page, 0);
    await page.keyboard.press("End");
    const before = await writes(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "xyz", selectionStart: 3, selectionEnd: 3 });
    await page.waitForTimeout(100);
    const duringDom = await page.evaluate(() => document.querySelector(".nt-block-text")?.textContent);
    assert(duringDom === "helloxyz", `composition not visible: ${JSON.stringify(duringDom)}`);
    // Cancel: an empty composition replaces the composing text.
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await page.waitForTimeout(700);
    const afterDom = await page.evaluate(() => document.querySelector(".nt-block-text")?.textContent);
    assert(afterDom === "hello", `cancel did not restore the text: ${JSON.stringify(afterDom)}`);
    assert((await writes(page)) === before, "a cancelled composition wrote to the store");
    record(name, "IME composition cancel restores the draft without a save", "pass");
  } finally {
    await page.context().close();
  }
}

async function casePasteMultiline(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [{ id: BLOCK_A, ast: text("base") }]);
  try {
    await clickIntoBlock(page, 0);
    await page.keyboard.press("End");
    const mode = await pasteText(page, "l1\nl2");
    await page.waitForTimeout(400);
    const tree = await readTree(page);
    assert(tree.length === 2, `expected 2 blocks, got ${tree.length} (${mode} paste)`);
    assert(astText(tree[0]!.contentAst) === "basel1", `head: ${JSON.stringify(astText(tree[0]!.contentAst))}`);
    assert(astText(tree[1]!.contentAst) === "l2", `tail: ${JSON.stringify(astText(tree[1]!.contentAst))}`);
    record(name, "multi-line paste splits at the caret", "pass", `via ${mode}`);
  } finally {
    await page.context().close();
  }
}

async function caseBlurFlush(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [
    { id: BLOCK_A, ast: text("first") },
    { id: BLOCK_B, ast: text("second") },
  ]);
  try {
    await clickIntoBlock(page, 0);
    await page.keyboard.press("End");
    await page.keyboard.type(" draft");
    // Blur immediately (before the debounce) by entering the other block.
    await clickIntoBlock(page, 1);
    const tree = await readTree(page);
    assert(astText(tree[0]!.contentAst) === "first draft", `blur flush: ${JSON.stringify(astText(tree[0]!.contentAst))}`);
    record(name, "blur flushes the draft immediately", "pass");
  } finally {
    await page.context().close();
  }
}

async function caseRemoteRefreshReadMode(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [{ id: BLOCK_A, ast: text("original") }]);
  try {
    await page.evaluate(
      async ({ blockId }) => {
        await (window as never as { fixture: FixtureApi }).fixture.remoteUpdate(blockId, "remote");
      },
      { blockId: BLOCK_A },
    );
    await page.waitForFunction(
      () => document.querySelector(".nt-block-tree")?.textContent?.includes("remote") === true,
      undefined,
      { timeout: 10_000 },
    );
    record(name, "remote update refreshes the read-mode block", "pass");
  } finally {
    await page.context().close();
  }
}

async function caseRemoteDuringEdit(browser: Browser, name: string): Promise<void> {
  const page = await bootPage(browser, [{ id: BLOCK_A, ast: text("original") }]);
  try {
    await clickIntoBlock(page, 0);
    await page.keyboard.press("End");
    await page.keyboard.type(" draft");
    await page.evaluate(
      async ({ blockId }) => {
        await (window as never as { fixture: FixtureApi }).fixture.remoteUpdate(blockId, "remote");
      },
      { blockId: BLOCK_A },
    );
    await page.waitForTimeout(500);
    const state = await page.evaluate(() => (window as never as { fixture: FixtureApi }).fixture.editorState());
    assert(state !== null && state.focused, "the editor lost focus on a remote update");
    assert(state.text === "original draft", `the active draft was clobbered: ${JSON.stringify(state.text)}`);
    // Blur: the local (later-clock) draft wins the LWW.
    await clickIntoBlock(page, 0).catch(() => undefined);
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.waitForTimeout(400);
    const tree = await readTree(page);
    assert(astText(tree[0]!.contentAst) === "original draft", `final: ${JSON.stringify(astText(tree[0]!.contentAst))}`);
    record(name, "remote update during an edit queues without clobbering the draft", "pass");
  } finally {
    await page.context().close();
  }
}

// --- driver ----------------------------------------------------------------------

interface MatrixCase {
  name: string;
  run: (browser: Browser, name: string) => Promise<void>;
  browsers: Array<"chromium" | "firefox">;
  skipReason?: Partial<Record<"chromium" | "firefox", string>>;
}

const CASES: MatrixCase[] = [
  { name: "typing saves (debounced flush)", run: caseTypingSaves, browsers: ["chromium", "firefox"] },
  { name: "Enter mid-text splits and lands the caret", run: caseEnterMidSplit, browsers: ["chromium", "firefox"] },
  { name: "Backspace at start merges into the previous block", run: caseBackspaceMerge, browsers: ["chromium", "firefox"] },
  { name: "selection across a mention splices honestly", run: caseSelectionAcrossMention, browsers: ["chromium", "firefox"] },
  {
    name: "IME composition never saves intermediate text; the caret survives",
    run: caseImeCommit,
    browsers: ["chromium", "firefox"],
    skipReason: { firefox: "no CDP IME control in Firefox" },
  },
  {
    name: "IME composition cancel restores the draft without a save",
    run: caseImeCancel,
    browsers: ["chromium", "firefox"],
    skipReason: { firefox: "no CDP IME control in Firefox" },
  },
  { name: "multi-line paste splits at the caret", run: casePasteMultiline, browsers: ["chromium", "firefox"] },
  { name: "blur flushes the draft immediately", run: caseBlurFlush, browsers: ["chromium", "firefox"] },
  { name: "remote update refreshes the read-mode block", run: caseRemoteRefreshReadMode, browsers: ["chromium", "firefox"] },
  { name: "remote update during an edit queues without clobbering the draft", run: caseRemoteDuringEdit, browsers: ["chromium", "firefox"] },
];

async function main(): Promise<void> {
  const filter = process.argv.includes("--browser")
    ? process.argv[process.argv.indexOf("--browser") + 1]
    : "all";
  BUNDLE_PATH = await buildFixture();
  console.log("fixture bundle built");

  const launchers: Array<{ name: "chromium" | "firefox"; launch: () => Promise<Browser> }> = [
    { name: "chromium", launch: () => chromium.launch({ headless: true }) },
    { name: "firefox", launch: () => firefox.launch({ headless: true }) },
  ];

  for (const launcher of launchers) {
    if (filter !== "all" && filter !== launcher.name) continue;
    console.log(`\n== ${launcher.name} ==`);
    let browser: Browser;
    try {
      browser = await launcher.launch();
    } catch (error) {
      console.log(`  [SKIP] browser failed to launch: ${(error as Error).message}`);
      continue;
    }
    CURRENT_BROWSER = launcher.name;
    for (const matrixCase of CASES) {
      const skip = matrixCase.skipReason?.[launcher.name];
      if (skip !== undefined || !matrixCase.browsers.includes(launcher.name)) {
        record(launcher.name, matrixCase.name, "skip", skip ?? "not in this browser's matrix");
        continue;
      }
      try {
        await matrixCase.run(browser, launcher.name);
      } catch (error) {
        record(launcher.name, matrixCase.name, "fail", (error as Error).message);
      }
    }
    await browser.close();
  }

  const failed = results.filter((r) => r.status === "fail");
  const passed = results.filter((r) => r.status === "pass");
  const skipped = results.filter((r) => r.status === "skip");
  console.log(`\nMATRIX: ${passed.length} pass, ${failed.length} fail, ${skipped.length} skip`);
  if (failed.length > 0) process.exit(1);
}

await main();
