import { describe, expect, it } from "vitest";

import type { OpfsStore } from "../src/worker/opfs.js";
import { probeOpfsDurability } from "../src/worker/storage-probe.js";

function mapBackedOpfs(): OpfsStore {
  const files = new Map<string, Uint8Array>();
  return {
    loadFile: (name) => Promise.resolve(files.get(name) ?? null),
    saveFile: (name, bytes) => {
      files.set(name, bytes.slice());
      return Promise.resolve();
    },
  };
}

describe("probeOpfsDurability", () => {
  it("reports durable when the write reads back byte-identical", async () => {
    const health = await probeOpfsDurability(mapBackedOpfs(), "sqlite-wasm-opfs");
    expect(health).toEqual({ backend: "sqlite-wasm-opfs", durable: true });
  });

  it("reports not durable when the write evaporates (private-mode storage)", async () => {
    const evaporating: OpfsStore = {
      loadFile: () => Promise.resolve(null),
      saveFile: () => Promise.resolve(),
    };
    const health = await probeOpfsDurability(evaporating, "sqljs-opfs");
    expect(health.durable).toBe(false);
    expect(health.detail).toContain("missing");
  });

  it("reports not durable when the readback is corrupted", async () => {
    const corrupting: OpfsStore = {
      loadFile: () => Promise.resolve(new Uint8Array(64).fill(0xff)),
      saveFile: () => Promise.resolve(),
    };
    const health = await probeOpfsDurability(corrupting, "sqljs-opfs");
    expect(health.durable).toBe(false);
    expect(health.detail).toContain("corrupted");
  });

  it("reports not durable with the error detail when OPFS throws", async () => {
    const throwing: OpfsStore = {
      loadFile: () => Promise.reject(new Error("QuotaExceededError")),
      saveFile: () => Promise.reject(new Error("QuotaExceededError")),
    };
    const health = await probeOpfsDurability(throwing, "sqlite-wasm-opfs");
    expect(health).toEqual({
      backend: "sqlite-wasm-opfs",
      durable: false,
      detail: "QuotaExceededError",
    });
  });
});
