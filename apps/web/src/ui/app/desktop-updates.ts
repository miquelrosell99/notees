/**
 * Desktop-shell self-update. Runs only inside the Tauri webview
 * (`window.__TAURI__` present); the browser build never loads the plugin
 * chunks — every plugin import is dynamic and behind the guard. The check
 * is best-effort: offline, a missing release, or an unsigned dev build
 * must never block or break boot, so every failure is swallowed.
 */
export async function checkDesktopUpdates(): Promise<void> {
  if (!("__TAURI__" in window)) return;
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check();
    if (update === null) return;
    const { ask } = await import("@tauri-apps/plugin-dialog");
    const install = await ask(
      `Notees ${update.version} is available (this install is ${update.currentVersion}). Install it and restart now?`,
      { title: "Update available", kind: "info" },
    );
    if (!install) return;
    await update.downloadAndInstall();
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  } catch {
    // Best-effort only — see the module note.
  }
}
