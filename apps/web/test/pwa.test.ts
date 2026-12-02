import { describe, expect, it } from "vitest";

import { registerPwa, shouldRegisterPwa } from "../src/ui/app/pwa.js";

describe("shouldRegisterPwa", () => {
  it("registers only in a non-Tauri production browser with SW support", () => {
    expect(shouldRegisterPwa({ tauri: false, prod: true, serviceWorker: true })).toBe(true);
  });

  it("skips inside the Tauri shell (the shell is already local)", () => {
    expect(shouldRegisterPwa({ tauri: true, prod: true, serviceWorker: true })).toBe(false);
  });

  it("skips in dev (never serve stale modules over the vite dev server)", () => {
    expect(shouldRegisterPwa({ tauri: false, prod: false, serviceWorker: true })).toBe(false);
  });

  it("skips where the service worker API is missing", () => {
    expect(shouldRegisterPwa({ tauri: false, prod: true, serviceWorker: false })).toBe(false);
  });
});

describe("registerPwa", () => {
  it("no-ops under vitest (not a production build) without throwing", () => {
    expect(() => registerPwa()).not.toThrow();
  });
});
