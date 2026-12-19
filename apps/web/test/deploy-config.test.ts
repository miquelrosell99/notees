// @vitest-environment node

const { readFileSync } = process.getBuiltinModule("fs");
import { describe, expect, it } from "vitest";

const nginx = readFileSync(new URL("../nginx-spa.conf", import.meta.url), "utf8");
const vite = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");

describe("cross-origin isolation for the OPFS backend", () => {
  it("enables SharedArrayBuffer/Atomics in production and Vite serving", () => {
    expect(nginx).toContain('add_header Cross-Origin-Opener-Policy "same-origin" always;');
    expect(nginx).toContain('add_header Cross-Origin-Embedder-Policy "credentialless" always;');
    expect(vite.match(/server:\s*\{[\s\S]*?"Cross-Origin-Opener-Policy": "same-origin"/)).not.toBeNull();
    expect(vite.match(/preview:\s*\{[\s\S]*?"Cross-Origin-Opener-Policy": "same-origin"/)).not.toBeNull();
    expect(vite.match(/"Cross-Origin-Embedder-Policy": "credentialless"/g)).toHaveLength(2);
  });
});
