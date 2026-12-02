/**
 * Bundles the real-browser editor fixture (editor-fixture-entry.tsx) into a
 * single self-contained script the matrix runner serves through playwright
 * route interception — no dev server, no vite. esbuild resolves from the
 * vite dependency (apps/web carries no direct esbuild dep).
 *
 * Output: node_modules/.cache/editor-fixture/editor-fixture.js (gitignored
 * by construction).
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "../..");

async function loadEsbuild() {
  const require = createRequire(path.join(webRoot, "package.json"));
  const vitePkg = require.resolve("vite/package.json");
  const requireFromVite = createRequire(vitePkg);
  const esbuildPath = requireFromVite.resolve("esbuild");
  return import(esbuildPath);
}

export async function buildFixture() {
  const esbuild = await loadEsbuild();
  const outdir = path.join(webRoot, "node_modules/.cache/editor-fixture");
  await esbuild.build({
    entryPoints: [path.join(here, "editor-fixture-entry.tsx")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    outfile: path.join(outdir, "editor-fixture.js"),
    alias: {
      "@": path.join(webRoot, "src"),
      "node:crypto": path.join(webRoot, "src/shims/node-crypto.ts"),
      "node:module": path.join(webRoot, "src/shims/node-module.ts"),
      "node:fs": path.join(webRoot, "src/shims/node-builtins.ts"),
      "node:os": path.join(webRoot, "src/shims/node-builtins.ts"),
      "node:path": path.join(webRoot, "src/shims/node-builtins.ts"),
      "better-sqlite3": path.join(webRoot, "src/shims/better-sqlite3.ts"),
    },
    loader: {
      ".css": "empty",
      ".svg": "dataurl",
      ".png": "dataurl",
      ".ttf": "dataurl",
      ".woff": "dataurl",
      ".woff2": "dataurl",
    },
    plugins: [
      {
        // Vite's `?url` suffix — esbuild has no such convention; strip it and
        // let the loader table inline the asset.
        name: "vite-url-suffix",
        setup(build) {
          build.onResolve({ filter: /\?url$/ }, (args) => ({
            path: path.resolve(args.resolveDir, args.path.replace(/\?url$/, "")),
          }));
        },
      },
    ],
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  return path.join(outdir, "editor-fixture.js");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildFixture().then(
    (out) => console.log(`fixture bundle: ${out}`),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
