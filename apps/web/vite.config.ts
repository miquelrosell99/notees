import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const shim = (name: string) => fileURLToPath(new URL(`./src/shims/${name}`, import.meta.url));

export const sharedResolveAlias = [
      // Browser stand-ins for node-only imports reachable from @notees/store
      // (see the shim files; the store package cannot be modified from here).
      { find: "node:crypto", replacement: shim("node-crypto.ts") },
      { find: "node:fs", replacement: shim("node-builtins.ts") },
      { find: "node:os", replacement: shim("node-builtins.ts") },
      { find: "node:path", replacement: shim("node-builtins.ts") },
      { find: "better-sqlite3", replacement: shim("better-sqlite3.ts") },
      { find: /^@\//, replacement: fileURLToPath(new URL("./src/", import.meta.url)) },
    ];

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    // PWA: the built app shell is precached so the web client loads and
    // works with the web container unreachable (the store is already
    // device-local in OPFS). config.js stays network-first — the container
    // entrypoint rewrites it per deployment, so it must never be pinned to
    // a stale precache. Registration is manual + guarded (injectRegister
    // false): src/ui/app/pwa.ts skips the Tauri shell and dev mode.
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      includeAssets: ["favicon-16.png", "favicon-32.png", "favicon-48.png", "notees-icon.svg"],
      manifest: {
        name: "Notees",
        short_name: "Notees",
        description: "Self-hosted, local-first personal information environment",
        theme_color: "#161412",
        background_color: "#161412",
        display: "standalone",
        icons: [
          { src: "/pwa-192.png", sizes: "192x192", type: "image/png" },
          { src: "/pwa-512.png", sizes: "512x512", type: "image/png" },
        ],
      },
      workbox: {
        globIgnores: ["config.js"],
        navigateFallback: "index.html",
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [{ urlPattern: /\/config\.js$/, handler: "NetworkFirst" }],
        // The main chunk is ~4 MB (the whole outliner + worker stack in one
        // bundle); the default 2 MB precache cap would leave the shell
        // itself uncached — the one asset offline boot actually needs.
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
      },
    }),
  ],
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
    },
    // Same-origin API in dev: /api/* proxies to a local sync server (the
    // deployed web container does the same in nginx — one origin for UI+API).
    proxy: { "/api": { target: process.env.NOTEES_DEV_PROXY_TARGET ?? "http://localhost:8377", ws: true } },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
    },
    // Same-origin API for `vite preview` (local build verification against a
    // running sync server — the graph probes ride this).
    proxy: { "/api": { target: process.env.NOTEES_DEV_PROXY_TARGET ?? "http://localhost:8377", ws: true } },
  },
  resolve: {
    alias: sharedResolveAlias,
  },
});
