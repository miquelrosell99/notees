import { afterEach, describe, expect, it, vi } from "vitest";
import {
  b64uDecode,
  b64uEncode,
  createKdfRecord,
  exportWorkspaceKey,
  generateKeyDistributionKeypair,
  generateMasterKey,
  generateWorkspaceKey,
  openSealedKey,
  sealKeyForPublicKey,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
} from "@notees/protocol";

import {
  clearCryptoCustody,
  deriveMasterKey,
  ensureAccountPrivateSeed,
  prepareWorkspaceKeyRotation,
  readWorkspaceKeyring,
  setWorkspacePaddingBucket,
} from "../src/core/crypto-custody.js";

const SERVER = "https://notees.example.com";
const TOKEN = "session-token";
const WS = "0192a000-0000-7000-8000-000000000001";
const PASSWORD = "correct horse battery staple";

afterEach(() => {
  vi.unstubAllGlobals();
  clearCryptoCustody();
});

async function makeMaster() {
  const master = await generateMasterKey();
  const kdf = await createKdfRecord(master, PASSWORD);
  const handle = await deriveMasterKey(PASSWORD, kdf);
  return { master, handle };
}

describe("workspace keyring custody (web)", () => {
  it("provisions the X25519 account keypair on 404 (wrapped under the master) and reuses the session cache", async () => {
    const { master, handle } = await makeMaster();
    let stored: { publicKey: string; wrappedPrivateKey: string } | null = null;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push(`${method} ${url}`);
        if (url.endsWith("/api/auth/me/keys") && method === "GET") {
          return stored === null
            ? Response.json({ error: { message: "none" } }, { status: 404 })
            : Response.json(stored);
        }
        if (url.endsWith("/api/auth/me/keys") && method === "PUT") {
          stored = JSON.parse(String(init?.body)) as { publicKey: string; wrappedPrivateKey: string };
          return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    const seed = await ensureAccountPrivateSeed(SERVER, TOKEN, handle);
    expect(seed.length).toBe(32);
    expect(stored).not.toBeNull();
    const unwrappedSeed = await exportWorkspaceKey(await unwrapWorkspaceKey(master, stored!.wrappedPrivateKey));
    expect([...unwrappedSeed]).toEqual([...seed]);

    const again = await ensureAccountPrivateSeed(SERVER, TOKEN, handle);
    expect(again).toBe(seed);
    expect(calls.filter((c) => c.startsWith("GET"))).toHaveLength(1);
  });

  it("opens a multi-epoch keyring mixing master-wrapped (60B) and X25519-sealed (92B) wraps", async () => {
    const { master, handle } = await makeMaster();
    const pair = await generateKeyDistributionKeypair();
    const k0 = await generateWorkspaceKey();
    const k1 = await generateWorkspaceKey();
    const k0Bytes = await exportWorkspaceKey(k0);
    const k1Bytes = await exportWorkspaceKey(k1);
    const wrappedPrivateKey = await wrapWorkspaceKey(master, await importWorkspaceKeyForTest(pair.privateKey));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/auth/me/keys")) {
          return Response.json({ publicKey: b64uEncode(pair.publicKey), wrappedPrivateKey });
        }
        if (url.endsWith(`/api/workspaces/${WS}/keys`)) {
          return Response.json({
            activeEpoch: 1,
            keys: [
              { epoch: 0, wrappedKey: await wrapWorkspaceKey(master, k0) },
              { epoch: 1, wrappedKey: await sealKeyForPublicKey(pair.publicKey, k1Bytes) },
            ],
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const keyring = await readWorkspaceKeyring(SERVER, TOKEN, WS, handle);
    expect(keyring?.activeEpoch).toBe(1);
    expect(keyring?.epochs.map((e) => e.epoch)).toEqual([0, 1]);
    expect(keyring?.epochs[0]!.key).toEqual(k0Bytes);
    expect(keyring?.epochs[1]!.key).toEqual(k1Bytes);
  });

  it("prepareWorkspaceKeyRotation wraps for self via master and peers via X25519, honoring removeUserId", async () => {
    const { master, handle } = await makeMaster();
    const selfPair = await generateKeyDistributionKeypair();
    const peer = await generateKeyDistributionKeypair();
    const peer2 = await generateKeyDistributionKeypair();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/auth/me/keys")) {
          return Response.json({
            publicKey: b64uEncode(selfPair.publicKey),
            wrappedPrivateKey: await wrapWorkspaceKey(master, await importWorkspaceKeyForTest(selfPair.privateKey)),
          });
        }
        if (url.endsWith(`/api/workspaces/${WS}/members`)) {
          return Response.json({
            activeEpoch: 2,
            members: [
              { userId: "u-self", email: "me@example.com", displayName: null, role: "owner", keyPublic: null, hasKey: true },
              { userId: "u-peer", email: "peer@example.com", displayName: null, role: "owner", keyPublic: b64uEncode(peer.publicKey), hasKey: true },
              { userId: "u-gone", email: "gone@example.com", displayName: null, role: "member", keyPublic: b64uEncode(peer2.publicKey), hasKey: true },
            ],
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const rotation = await prepareWorkspaceKeyRotation(SERVER, TOKEN, WS, handle, "u-self", {
      removeUserId: "u-gone",
    });
    expect(rotation.newEpoch).toBe(3);
    expect(rotation.wraps.map((w) => w.userId)).toEqual(["u-self", "u-peer"]);

    const selfKey = await unwrapWorkspaceKey(master, rotation.wraps[0]!.wrappedKey);
    expect(await exportWorkspaceKey(selfKey)).toEqual(rotation.newKeyBytes);
    const peerOpened = await openSealedKey(peer.privateKey, rotation.wraps[1]!.wrappedKey);
    expect(peerOpened).toEqual(rotation.newKeyBytes);
    expect(b64uDecode(rotation.wraps[1]!.wrappedKey).length).toBe(92);
  });

  it("refuses rotation when a remaining member has no X25519 public key", async () => {
    const { master, handle } = await makeMaster();
    const selfPair = await generateKeyDistributionKeypair();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/api/auth/me/keys")) {
          return Response.json({
            publicKey: b64uEncode(selfPair.publicKey),
            wrappedPrivateKey: await wrapWorkspaceKey(master, await importWorkspaceKeyForTest(selfPair.privateKey)),
          });
        }
        return Response.json({
          activeEpoch: 0,
          members: [
            { userId: "u-self", email: "me@example.com", displayName: null, role: "owner", keyPublic: null, hasKey: true },
            { userId: "u-peer", email: "peer@example.com", displayName: null, role: "owner", keyPublic: null, hasKey: false },
          ],
        });
      }),
    );
    await expect(prepareWorkspaceKeyRotation(SERVER, TOKEN, WS, handle, "u-self")).rejects.toThrow(
      /peer@example\.com has not signed in/,
    );
  });

  it("setWorkspacePaddingBucket updates the cached keyring immutably", async () => {
    const { master, handle } = await makeMaster();
    const k0 = await generateWorkspaceKey();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/auth/me/keys")) {
          const pair = await generateKeyDistributionKeypair();
          return Response.json({
            publicKey: b64uEncode(pair.publicKey),
            wrappedPrivateKey: await wrapWorkspaceKey(master, await importWorkspaceKeyForTest(pair.privateKey)),
          });
        }
        if (url.endsWith(`/api/workspaces/${WS}/keys`)) {
          return Response.json({
            activeEpoch: 0,
            keys: [{ epoch: 0, wrappedKey: await sealKeyForPublicKeyForTest(master, k0) }],
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    const loaded = await readWorkspaceKeyring(SERVER, TOKEN, WS, handle);
    expect(loaded?.paddingBucket).toBeUndefined();
    const updated = setWorkspacePaddingBucket(WS, 1024);
    expect(updated?.paddingBucket).toBe(1024);
    expect(loaded?.paddingBucket).toBeUndefined();
  });
});

async function importWorkspaceKeyForTest(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
}

async function sealKeyForPublicKeyForTest(master: CryptoKey, key: CryptoKey): Promise<string> {
  // 60-byte master wrap exercises the fallback arm in the padding test.
  return wrapWorkspaceKey(master, key);
}
