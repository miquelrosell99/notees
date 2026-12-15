import { defineConfig } from "vite";
import baseConfig from "../vite.config.js";

const nodeShims = new Set(["node:crypto", "node:fs", "node:os", "node:path", "better-sqlite3"]);
const aliases = Array.isArray(baseConfig.resolve?.alias)
  ? baseConfig.resolve.alias.filter((entry) => !nodeShims.has(String(entry.find)))
  : baseConfig.resolve?.alias;

export default defineConfig({
  ...baseConfig,
  plugins: [],
  resolve: {
    ...baseConfig.resolve,
    ...(aliases !== undefined ? { alias: aliases } : {}),
  },
  test: {
    ...baseConfig.test,
    environment: "node",
    include: ["test/shared-space-live.test.ts"],
    exclude: [],
    testTimeout: 120_000,
  },
});
