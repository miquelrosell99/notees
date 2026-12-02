import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const ADMIN_EMAIL = process.env.NOTEES_ADMIN_EMAIL;
if (!ADMIN_EMAIL) throw new Error("NOTEES_ADMIN_EMAIL is required (the admin login email)");
const ADMIN_PASSWORD =
  process.env.NOTEES_ADMIN_PASSWORD ??
  (process.env.NOTEES_ADMIN_PASSWORD_FILE
    ? readFileSync(process.env.NOTEES_ADMIN_PASSWORD_FILE, "utf8").trim()
    : null);
if (!ADMIN_PASSWORD)
  throw new Error("NOTEES_ADMIN_PASSWORD or NOTEES_ADMIN_PASSWORD_FILE is required");
const WORKSPACE_NAME = process.env.NOTEES_WORKSPACE;
if (!WORKSPACE_NAME) throw new Error("NOTEES_WORKSPACE is required (the workspace button name to open)");

const browser = await chromium.launch({ headless: true });
for (const theme of ["dark", "light"]) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  const page = await ctx.newPage();
  await page.addInitScript((t) => localStorage.setItem("notees.theme", t), theme);
  await page.goto("http://localhost:8378", { waitUntil: "commit", timeout: 60_000 });
  await page.getByRole("textbox", { name: /server url/i }).waitFor({ timeout: 30_000 });
  await page.getByRole("textbox", { name: /server url/i }).fill("http://localhost:8377");
  await page.getByRole("button", { name: /^continue$/i }).click();
  await page.getByRole("textbox", { name: /email/i }).waitFor({ timeout: 15_000 });
  await page.getByRole("textbox", { name: /email/i }).fill(ADMIN_EMAIL);
  await page.getByRole("textbox", { name: /password/i }).fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  // Workspace picker
  await page.getByText(/Choose a workspace/i).waitFor({ timeout: 20_000 });
  await page.screenshot({ path: `/tmp/ws-${theme}.jpg`, type: "jpeg", quality: 85 });
  await page.getByRole("button", { name: new RegExp(WORKSPACE_NAME) }).first().click();
  await page.waitForTimeout(12000); // snapshot restore + settle
  await page.screenshot({ path: `/tmp/app-${theme}.jpg`, type: "jpeg", quality: 85 });
  const body = await page.evaluate(() => document.body.innerText);
  console.log(theme, "booted:", body.includes("NAVIGATION"), "| workspace:", body.includes(WORKSPACE_NAME), "| footer sync:", /Sync: (idle|syncing)/.test(body));
  await ctx.close();
}
await browser.close();
