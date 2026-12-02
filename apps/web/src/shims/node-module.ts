/**
 * Browser stub for `node:module` (the store dist's lazy createRequire for
 * the native adapter — never exercised in the browser; the sql.js backend
 * is the only one the web client opens). Exists so the fixture bundle links.
 */
export default {
  createRequire() {
    throw new Error("node:module createRequire is not available in the browser");
  },
};
