import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// Crypto-bound flows (the API-keys mint, the workspace unlock) run
// production-strength scrypt before the asserted UI renders; on a contended
// CI runner the default 1000ms findBy/waitFor timeout is marginal — the
// nightly flake class. One global budget for the whole suite.
configure({ asyncUtilTimeout: 5000 });

// jsdom lacks ResizeObserver; Tabs.List (workspace settings, the node
// picker's scope tabs, calendar surfaces) uses it for the active indicator.
if (typeof globalThis.ResizeObserver === "undefined") {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}

// jsdom has no canvas backend: getContext would log a "Not implemented"
// virtual-console error on EVERY call (the context column mounts a graph
// card with each page view) before returning null. Return null quietly —
// the same value, without the noise; the graph's renderer-missing path
// renders its honest empty state either way.
if (typeof HTMLCanvasElement !== "undefined") {
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

// jsdom lacks scrollIntoView; cmdk (the catalog command under the Dropdown
// combobox) scrolls the highlighted option into view unguarded.
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

// Test independence (the testing law): no test may read another test's
// leftovers. The cleanup after every test wipes the shared surfaces a test
// can mutate — the rendered tree, the device-storage buckets (settings,
// view prefs, fold/stretch sets), the session bucket, and the URL (routing
// specs pushState/replaceState; a later test must not inherit the path or
// query). A test that mutates any OTHER shared state (module singletons,
// timers) restores it itself.
afterEach(() => {
  cleanup();
  if (typeof localStorage !== "undefined") localStorage.clear();
  if (typeof sessionStorage !== "undefined") sessionStorage.clear();
  // Node-environment suites (read-differential, prefs-wire, …) have no
  // window — the URL reset is jsdom-only.
  if (typeof window !== "undefined") window.history.replaceState({}, "", "/");
});

// --- the E2EE-only test seam -------------------------------------------------
// Every WorkspaceClient in this suite rides the sealed wire now (the sync
// engine requires the workspace key — there is no keyless mode). The 209
// spec files construct clients through WorkspaceClient.create/wrap; rather
// than threading a key through each, the setup injects the published test
// key (the fixed-32-bytes idiom the sync/crypto suites use) wherever the
// spec did not pass one. Production never sees this — it is the vitest
// setup file, not app code.
import { WorkspaceClient } from "../src/core/workspace-client/client.js";
import { TEST_WORKSPACE_KEY } from "./keyed-relay.js";
const originalCreate = WorkspaceClient.create.bind(WorkspaceClient);
WorkspaceClient.create = ((options: Parameters<typeof originalCreate>[0]) =>
  originalCreate({ ...options, workspaceKey: options.workspaceKey ?? TEST_WORKSPACE_KEY })) as typeof WorkspaceClient.create;
const originalWrap = WorkspaceClient.wrap.bind(WorkspaceClient);
WorkspaceClient.wrap = ((store: Parameters<typeof originalWrap>[0], options: Parameters<typeof originalWrap>[1]) =>
  originalWrap(store, { ...options, workspaceKey: options.workspaceKey ?? TEST_WORKSPACE_KEY })) as typeof WorkspaceClient.wrap;
