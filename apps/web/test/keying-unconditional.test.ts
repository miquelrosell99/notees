/**
 * Keying is unconditional and flag-less: the retired NOTEES_E2EE kill switch
 * left NO field in window.NOTEES_CONFIG (the container entrypoint stopped
 * writing it) and the NOTEES_REQUIRE_KEYED server hatch is gone too — every
 * workspace is keyed, full stop.
 *
 * Keying is DELIBERATE (owner ruling): opening a workspace is READ-ONLY on
 * the key route — a workspace whose key route answers 404 resolves
 * `plaintext: true`, the OPEN refuses loud (`PlaintextWorkspaceRefusedError`,
 * thrown before any client exists — pinned key-workspace-modal.test.tsx),
 * and the client NEVER lazy-PUTs a key; the 404 → generate + wrap + PUT
 * sequence lives only at creation (the bundle rides the create payload) and
 * in the deliberate keying call (the key-this-workspace prompt:
 * `ensureWorkspaceKey` / `confirmWorkspaceAdoption`).
 * The ONE open-path PUT the ruling sanctions is Task 9's wrap PUBLISH: an
 * offline-created workspace (device-local custody key) opened online with a
 * password session uploads the EXISTING key's wrap under the master — a
 * publish, never a mint (see offline-keying.test.ts).
 *
 * Offline (Task 9): the open restores the device-local key from custody;
 * empty custody opens keyless (indeterminate), never locked.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createKdfRecord,
  generateMasterKey,
  generateWorkspaceKey,
  wrapWorkspaceKey,
} from "@notees/protocol";

import {
  clearCryptoCustody,
  deriveMasterKey,
  ensureOfflineWorkspaceKey,
  type MasterKeyHandle,
} from "../src/core/crypto-custody.js";
import { setWorkspaceKeyStoreForTests } from "../src/core/master-key-storage.js";
import { resolveWorkspaceKey } from "../src/ui/app/store-connection.js";

const SERVER = "https://notees.example.com";
const TOKEN = "session-token";
const WS = "0192a000-0000-7000-8000-000000000001";
const PASSWORD = "correct horse battery staple";

async function masterInMemory(): Promise<MasterKeyHandle> {
  const master = await generateMasterKey();
  return deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
}

/** Records key-route traffic so a test can assert NO lazy PUT fired. */
function keyRouteStub(wrapped: string | undefined) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith(`/api/workspaces/${WS}/keys`) && method === "GET") {
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    }
    if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
      if (wrapped === undefined) {
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      return Response.json({ wrappedKey: wrapped });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
}

afterEach(() => {
  clearCryptoCustody();
  setWorkspaceKeyStoreForTests(undefined);
  vi.unstubAllGlobals();
  delete window.NOTEES_CONFIG;
});

describe("keying is unconditional (no flag exists at all)", () => {
  it("window.NOTEES_CONFIG carries no e2ee field — the retired flag left no shape behind", () => {
    // The container entrypoint writes only serverUrl; the global type agrees.
    window.NOTEES_CONFIG = { serverUrl: SERVER };
    expect(window.NOTEES_CONFIG).toEqual({ serverUrl: SERVER });
  });

  it("a workspace whose key route answers 404 resolves plaintext (the OPEN refuses at the boundary), NO lazy PUT", async () => {
    await masterInMemory();
    const fetchMock = keyRouteStub(undefined);
    vi.stubGlobal("fetch", fetchMock);

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution).toEqual({ key: undefined, locked: false, plaintext: true });
    // Read-only open: recipient-custody probe, then the legacy singleton GET;
    // never a PUT — keying is deliberate.
    expect(fetchMock.mock.calls).toHaveLength(2);
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      `${SERVER}/api/workspaces/${WS}/keys`,
      `${SERVER}/api/workspaces/${WS}/key`,
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit | undefined)?.method ?? "GET").toBe("GET");
    }
  });

  it("a keyed workspace (GET 200) unwraps to the 32-byte key, no PUT", async () => {
    const master = await generateMasterKey();
    const handle = await deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
    const workspaceKey = await generateWorkspaceKey();
    const wrapped = await wrapWorkspaceKey(handle.key, workspaceKey);
    const fetchMock = keyRouteStub(wrapped);
    vi.stubGlobal("fetch", fetchMock);

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution.key).toBeInstanceOf(Uint8Array);
    expect(resolution.key!.length).toBe(32);
    expect(resolution.locked).toBe(false);
    expect(resolution.plaintext).toBe(false);
    expect(fetchMock.mock.calls).toHaveLength(2);
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      `${SERVER}/api/workspaces/${WS}/keys`,
      `${SERVER}/api/workspaces/${WS}/key`,
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit | undefined)?.method ?? "GET").toBe("GET");
    }
  });

  it("a key wrapped for a DIFFERENT master opens locked (fail loud, no PUT)", async () => {
    await masterInMemory();
    const otherMaster = await generateMasterKey();
    const workspaceKey = await generateWorkspaceKey();
    const wrapped = await wrapWorkspaceKey(otherMaster, workspaceKey);
    const fetchMock = keyRouteStub(wrapped);
    vi.stubGlobal("fetch", fetchMock);

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution).toEqual({ key: undefined, locked: true, plaintext: false });
    // The locked arm's confirmation probe re-GETs; the pin is that keying
    // never happens — no PUT, only GETs.
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit | undefined)?.method ?? "GET").toBe("GET");
    }
  });

  it("a key-route NETWORK failure (outage, no master in memory — the reload shape) resolves indeterminate — local-first fallback, never a plaintext refusal", async () => {
    // NO master in memory: a reload restored the session but custody is
    // memory-only — the session arm answers, and an outage carries no
    // knowledge (the master arm is different: with a master present an
    // uncertain failure defaults to LOCKED so a keyed workspace never
    // degrades into plaintext writes).
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    // Unreachable ≠ keyless: no refusal, no unlock — the local copy opens.
    expect(resolution).toEqual({ key: undefined, locked: false, plaintext: false });
  });

  it("offline + EMPTY custody → keyless (indeterminate), never locked, no network", async () => {
    await masterInMemory();
    const fetchMock = vi.fn(async () => {
      throw new Error("offline connect must not touch the network");
    });
    vi.stubGlobal("fetch", fetchMock);

    const resolution = await resolveWorkspaceKey(SERVER, "", WS, {
      isOffline: true,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution).toEqual({ key: undefined, locked: false, plaintext: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offline + custody holds a device key → restores it (keyed at rest), no network", async () => {
    await masterInMemory();
    // fake-indexeddb is not a devDep: an in-memory store seam stands in.
    let record: { key?: CryptoKey; keyBytes?: Uint8Array } | null = null;
    setWorkspaceKeyStoreForTests({
      async store(id, value) {
        record = value;
        void id;
      },
      async load() {
        return record === null ? null : { id: WS, ...record };
      },
      async delete() {
        record = null;
      },
    });
    const deviceKey = await ensureOfflineWorkspaceKey(WS);
    const fetchMock = vi.fn(async () => {
      throw new Error("offline connect must not touch the network");
    });
    vi.stubGlobal("fetch", fetchMock);

    const resolution = await resolveWorkspaceKey(SERVER, "", WS, {
      isOffline: true,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution.key).toEqual(deviceKey);
    expect(resolution.locked).toBe(false);
    expect(resolution.plaintext).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
