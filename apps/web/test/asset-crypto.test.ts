// @vitest-environment node
/**
 * Asset-byte sealing tests: every upload seals under the workspace key (E2EE
 * is the only mode); downloads open when sealed; sealed-without-key throws
 * the honest locked error; decrypt failure never yields corrupted bytes.
 */

import { afterEach, describe, expect, it } from "vitest";

import { b64uDecode, importWorkspaceKey } from "@notees/protocol";
import { keyCryptoProvider } from "@notees/sync";

import { clearCryptoCustody } from "../src/core/crypto-custody.js";
import {
  AssetSealedLockedError,
  openAssetIfSealed,
  sealAssetBytes,
} from "../src/core/workspace-client/asset-crypto.js";
import { setWorkspaceKeyStoreForTests } from "../src/core/master-key-storage.js";
import { TEST_WORKSPACE_KEY_BYTES } from "./seal.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const BYTES = new Uint8Array([0, 1, 2, 250, 251, 252, 7, 8, 9]);

async function testCrypto() {
  return keyCryptoProvider(await importWorkspaceKey(TEST_WORKSPACE_KEY_BYTES));
}

function seedCustody(record: { key: CryptoKey } | null): void {
  setWorkspaceKeyStoreForTests({
    store: async () => {},
    load: async () => record,
    delete: async () => {},
  });
}

afterEach(() => {
  clearCryptoCustody();
  setWorkspaceKeyStoreForTests(null);
});

describe("sealAssetBytes", () => {
  it("always seals with an external iv + declared fields (blob = tag ‖ ct)", async () => {
    const sealed = await sealAssetBytes(await testCrypto(), BYTES, "image/jpeg");
    expect(sealed.fields).toEqual({
      encrypted: "1",
      mimeType: "image/jpeg",
      iv: expect.stringMatching(/^[A-Za-z0-9_-]+$/) as unknown as string,
    });
    expect(b64uDecode(sealed.fields.iv).length).toBe(12);
    expect(sealed.bytes.length).toBe(16 + BYTES.length);
    expect([...sealed.bytes]).not.toEqual([...BYTES]);
  });

  it("round-trips through openAssetIfSealed with the workspace key in custody", async () => {
    const key = await importWorkspaceKey(TEST_WORKSPACE_KEY_BYTES);
    seedCustody({ key });
    const sealed = await sealAssetBytes(await testCrypto(), BYTES, "image/jpeg");
    const opened = await openAssetIfSealed(WS, sealed.fields.iv, sealed.bytes);
    expect([...opened]).toEqual([...BYTES]);
  });
});

describe("openAssetIfSealed", () => {
  it("sealed without a key throws the honest locked error (fallback chip, never a render)", async () => {
    seedCustody(null);
    const sealed = await sealAssetBytes(await testCrypto(), BYTES, "image/jpeg");
    await expect(openAssetIfSealed(WS, sealed.fields.iv, sealed.bytes)).rejects.toBeInstanceOf(
      AssetSealedLockedError,
    );
  });

  it("a wrong cached key fails loud with a decryption error", async () => {
    const wrongKey = await importWorkspaceKey(new Uint8Array(32).fill(0x99));
    seedCustody({ key: wrongKey });
    const sealed = await sealAssetBytes(await testCrypto(), BYTES, "image/jpeg");
    await expect(openAssetIfSealed(WS, sealed.fields.iv, sealed.bytes)).rejects.toThrow(/decryption failed/i);
  });
});
