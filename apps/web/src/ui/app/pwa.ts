/**
 * PWA service-worker registration — browser production builds only. The
 * worker precaches the built app shell so the web client loads even when
 * the web container is unreachable (the data is already device-local in
 * OPFS). Inside the Tauri shell the shell ships with the installer, so
 * registration is skipped; dev mode is skipped so the worker never serves
 * stale modules over the vite dev server. autoUpdate mode: a new worker
 * activates quietly (content-hashed assets keep open pages working) — no
 * forced reload mid-edit; the next navigation picks up the new build.
 */
export function shouldRegisterPwa(env: {
  tauri: boolean;
  prod: boolean;
  serviceWorker: boolean;
}): boolean {
  return !env.tauri && env.prod && env.serviceWorker;
}

export function registerPwa(): void {
  const eligible = shouldRegisterPwa({
    tauri: "__TAURI__" in window,
    prod: import.meta.env.PROD,
    serviceWorker: "serviceWorker" in navigator,
  });
  if (!eligible) return;
  void import("virtual:pwa-register").then(({ registerSW }) => {
    registerSW({ immediate: true });
  });
}
