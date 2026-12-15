/**
 * Device workspace-key custody — the outage-hole close.
 *
 * A successful ONLINE open persists the resolved workspace key to IndexedDB
 * custody (`persistWorkspaceKeyForDevice`, called by `openStoreConnection`),
 * and the resolver READS custody (never writes — the read-only ruling is
 * pinned here) whenever the server cannot give knowledge:
 *
 *  - session arm, no master, key route answers 200 → a custody hit opens
 *    SEALED without the unlock re-prompt (a custody miss reports locked, the
 *    unlock modal's home)
 *  - session arm, key route NETWORK failure → a custody hit restores the key
 *    (the sealed outage reopen); a miss stays the indeterminate local-first
 *    fallback
 *  - master arm, uncertain failure, probe cannot settle → a custody hit opens
 *    SEALED instead of the locked default
 *  - a POSITIVE server answer overrides custody: a wrap that fails to unwrap
 *    under the in-memory master still reports LOCKED (fail loud, never
 *    silently degraded)
 *
 * App level: a keyed online open persists the unwrapped key into custody, and
 * the persisted bytes ARE the open's key (the outage reopen seals with them).
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import {
  createKdfRecord,
  exportWorkspaceKey,
  generateMasterKey,
  generateWorkspaceKey,
  wrapWorkspaceKey,
} from "@notees/protocol";

import {
  clearCryptoCustody,
  currentMasterKey,
  deriveMasterKey,
  getCachedWorkspaceKey,
  persistWorkspaceKeyForDevice,
  type MasterKeyHandle,
} from "../src/core/crypto-custody.js";
import {
  getDeviceWorkspaceKey,
  persistDeviceWorkspaceKey,
  setWorkspaceKeyStoreForTests,
  type WorkspaceKeyRecord,
  type WorkspaceKeyStore,
} from "../src/core/master-key-storage.js";
import { resolveWorkspaceKey } from "../src/ui/app/store-connection.js";
import { App } from "../src/ui/App.js";

// The in-process store boots sql.js under jsdom (process defined): point the
// ?url asset imports at the real files (unlock-flow / app-smoke pattern).
vi.mock("sql.js/dist/sql-wasm.wasm?url", () => ({
  default: `${process.cwd()}/node_modules/sql.js/dist/sql-wasm.wasm`,
}));
vi.mock("@sqlite.org/sqlite-wasm/sqlite3.wasm?url", () => ({
  default: `${process.cwd()}/node_modules/@sqlite.org/sqlite-wasm/sqlite3.wasm`,
}));

const SERVER = "https://notees.example.com";
const TOKEN = "session-token";
const WS = "0192a000-0000-7000-8000-000000000001";
const PASSWORD = "correct horse battery staple";

/** In-memory custody seam: counts store() calls so the read-only ruling is pinable. */
function fakeCustody(initial: WorkspaceKeyRecord | null = null) {
  let record: WorkspaceKeyRecord | null = initial;
  const store: WorkspaceKeyStore & { store: ReturnType<typeof vi.fn> } = {
    store: vi.fn(async (_id: string, rec: WorkspaceKeyRecord) => {
      record = rec;
    }),
    load: vi.fn(async () => record),
    delete: vi.fn(async () => {
      record = null;
    }),
  };
  return { store, writes: () => store.store.mock.calls.length };
}

async function masterInMemory(): Promise<MasterKeyHandle> {
  const master = await generateMasterKey();
  return deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
}

/** A master + the workspace key wrapped under it, as the server's GET would answer. */
async function keyedServerMaterial() {
  const master = await generateMasterKey();
  const handle = await deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
  const workspaceKey = await generateWorkspaceKey();
  const wrapped = await wrapWorkspaceKey(handle.key, workspaceKey);
  return { handle, workspaceKey, wrapped };
}

function keyRouteStub(wrapped: string | undefined) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if ((url.endsWith("/api/auth/me/keys") || url.endsWith(`/api/workspaces/${WS}/keys`)) && method === "GET") {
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
  localStorage.clear();
  delete window.NOTEES_CONFIG;
});

describe("device custody — the resolver reads it, never writes", () => {
  it("session arm: keyed workspace + no master + custody HIT → opens sealed from custody (no unlock re-prompt)", async () => {
    const { workspaceKey, wrapped } = await keyedServerMaterial();
    const custody = fakeCustody({ key: workspaceKey });
    setWorkspaceKeyStoreForTests(custody.store);
    vi.stubGlobal("fetch", keyRouteStub(wrapped));
    // No master in memory — the reload-without-a-record shape.

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution.locked).toBe(false);
    expect(resolution.plaintext).toBe(false);
    expect(resolution.key).toEqual(await exportWorkspaceKey(workspaceKey));
    // Read-only ruling: the resolver never writes custody.
    expect(custody.writes()).toBe(0);
  });

  it("session arm: key-route NETWORK failure + custody HIT → the outage reopen stays sealed", async () => {
    const { workspaceKey } = await keyedServerMaterial();
    const custody = fakeCustody({ key: workspaceKey });
    setWorkspaceKeyStoreForTests(custody.store);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution).toEqual({
      key: await exportWorkspaceKey(workspaceKey),
      locked: false,
      plaintext: false,
    });
    expect(custody.writes()).toBe(0);
  });

  it("master arm: uncertain failure + probe cannot settle + custody HIT → sealed, not locked", async () => {
    const { workspaceKey } = await keyedServerMaterial();
    const custody = fakeCustody({ key: workspaceKey });
    setWorkspaceKeyStoreForTests(custody.store);
    // A master in memory (so the MASTER arm runs) — irrelevant while the
    // server cannot answer, but the custody restore must beat the locked
    // default.
    await masterInMemory();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution).toEqual({
      key: await exportWorkspaceKey(workspaceKey),
      locked: false,
      plaintext: false,
    });
    expect(custody.writes()).toBe(0);
  });

  it("a POSITIVE server answer overrides custody: wrap present + wrong master → still LOCKED (fail loud)", async () => {
    const { workspaceKey, wrapped } = await keyedServerMaterial();
    const custody = fakeCustody({ key: workspaceKey });
    setWorkspaceKeyStoreForTests(custody.store);
    vi.stubGlobal("fetch", keyRouteStub(wrapped));
    // A master under which the server's wrap does NOT open.
    const foreign = await generateMasterKey();
    await deriveMasterKey(PASSWORD, await createKdfRecord(foreign, PASSWORD));

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    // Custody held the genuine key, but the server positively answered — the
    // wrong-master ruling stands (never silently degraded).
    expect(resolution).toEqual({ key: undefined, locked: true, plaintext: false });
  });
});

describe("device custody — the open persists (persistWorkspaceKeyForDevice)", () => {
  it("round-trip: persist a raw key → getDeviceWorkspaceKey returns it (bytes-equal)", async () => {
    const { workspaceKey } = await keyedServerMaterial();
    const raw = await exportWorkspaceKey(workspaceKey);
    const custody = fakeCustody();
    setWorkspaceKeyStoreForTests(custody.store);

    await persistWorkspaceKeyForDevice(WS, raw);

    const restored = await getDeviceWorkspaceKey(WS);
    expect(restored).not.toBeNull();
    expect(await exportWorkspaceKey(restored!)).toEqual(raw);
    expect(custody.writes()).toBe(1);
  });

  it("the Firefox shape: a CryptoKey-clone refusal falls back to the raw-bytes record", async () => {
    const { workspaceKey } = await keyedServerMaterial();
    const raw = await exportWorkspaceKey(workspaceKey);
    let record: WorkspaceKeyRecord | null = null;
    let refusedHandle = false;
    const store: WorkspaceKeyStore = {
      async store(_id, rec) {
        if (!refusedHandle && rec.key !== undefined) {
          refusedHandle = true;
          throw new Error("DataCloneError (structured clone refused)");
        }
        record = rec;
      },
      async load() {
        return record;
      },
      async delete() {
        record = null;
      },
    };
    setWorkspaceKeyStoreForTests(store);

    await persistWorkspaceKeyForDevice(WS, raw);

    const restored = await getDeviceWorkspaceKey(WS);
    expect(await exportWorkspaceKey(restored!)).toEqual(raw);
  });
});

describe("mixed-epoch device custody", () => {
  function epochStore() {
    const records = new Map<string, WorkspaceKeyRecord & { id: string }>();
    const store: WorkspaceKeyStore = {
      async store(id, record) {
        records.set(id, { id, ...record });
      },
      async load(id) {
        return records.get(id) ?? null;
      },
      async loadAll() {
        return [...records.values()];
      },
      async delete(id) {
        records.delete(id);
      },
    };
    return store;
  }

  it("reopens offline with every persisted epoch and the newest write epoch", async () => {
    const store = epochStore();
    setWorkspaceKeyStoreForTests(store);
    const epoch0 = await generateWorkspaceKey();
    const epoch1 = await generateWorkspaceKey();
    await persistDeviceWorkspaceKey(WS, epoch0, 0);
    await persistDeviceWorkspaceKey(WS, epoch1, 1);
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution.locked).toBe(false);
    expect(resolution.keyring?.activeEpoch).toBe(1);
    expect(resolution.keyring?.epochs.map((entry) => entry.epoch)).toEqual([0, 1]);
    expect(resolution.key).toEqual(await exportWorkspaceKey(epoch1));
  });

  it("fails closed on removal instead of reopening new writes with an old custody key", async () => {
    const store = epochStore();
    setWorkspaceKeyStoreForTests(store);
    await persistDeviceWorkspaceKey(WS, await generateWorkspaceKey(), 0);
    await masterInMemory();
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ error: { message: "membership revoked" } }, { status: 403 }),
    ));

    const resolution = await resolveWorkspaceKey(SERVER, TOKEN, WS, {
      isOffline: false,
      credentialType: "session",
      label: "Workspace",
    });

    expect(resolution).toEqual({ key: undefined, locked: true, plaintext: false });
  });
});

/**
 * App level: a keyed online open persists the unwrapped key to device
 * custody, and the persisted bytes ARE the open's key.
 */
const APP_EMAIL = "admin@example.com";
const APP_PASSWORD = "right-password-1";
let appKdf: unknown;

beforeAll(async () => {
  const master = await generateMasterKey();
  appKdf = await createKdfRecord(master, APP_PASSWORD);
});

function appFetchMock() {
  let storedWrappedKey: string | null = "pending";
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/server-info")) {
      return Response.json({ setupRequired: true, version: "test", name: "notees-server" });
    }
    if (url.endsWith("/api/setup") && method === "POST") {
      return Response.json(
        {
          token: "session-token",
          expiresAt: Date.now() + 86_400_000,
          user: {
            id: "0192a000-0000-7000-8000-0000000000u1",
            email: APP_EMAIL,
            displayName: null,
            name: null,
            surnames: null,
            avatarUrl: null,
            isAdmin: true,
          },
          kdf: appKdf,
        },
        { status: 201 },
      );
    }
    if (url.endsWith("/api/workspaces") && !url.includes("/key") && method === "GET") {
      return Response.json({
        workspaces: [
          {
            id: WS,
            name: "Vault",
            role: "owner",
            createdAt: 1,
            envelopeCount: 0,
            latestSeq: 0,
            encrypted: true,
          },
        ],
      });
    }
    if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
      if (storedWrappedKey === "pending") {
        // Mint the wrap under the SAME master the login just derived.
        const master = currentMasterKey();
        if (master === null) throw new Error("test harness: no master in memory");
        const workspaceKey = await generateWorkspaceKey();
        storedWrappedKey = await wrapWorkspaceKey(master.key, workspaceKey);
      }
      return Response.json({ wrappedKey: storedWrappedKey });
    }
    if (url.includes("/api/relay/v2/snapshot?")) {
      return Response.json({
        snapshotId: "",
        hlc: { physical: 0, logical: 0 },
        hasSnapshot: false,
        restoreEpoch: 0,
        upToSeq: null,
      });
    }
    if (url.endsWith("/api/relay/v2/catch-up")) {
      return Response.json({
        envelopes: [],
        nextAfterSeq: null,
        hasMore: false,
        restoreEpoch: 0,
        totalRemaining: 0,
      });
    }
    if (url.includes("/api/relay/v2/snapshot/data?")) {
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/api/relay/v2/tickets")) {
      return Response.json({ ticket: "ticket" });
    }
    if ((url.endsWith("/api/auth/me/keys") || url.endsWith(`/api/workspaces/${WS}/keys`)) && method === "GET") {
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  return fetchMock;
}

describe("device custody (App level)", () => {
  it("a keyed online open persists the workspace key — and it is the open's key", async () => {
    const custody = fakeCustody();
    setWorkspaceKeyStoreForTests(custody.store);
    window.NOTEES_CONFIG = { serverUrl: SERVER };
    vi.stubGlobal("fetch", appFetchMock());
    render(<App />);

    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: SERVER },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(await screen.findByLabelText(/^email$/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: APP_EMAIL } });
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: APP_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/^confirm password$/i), {
      target: { value: APP_PASSWORD },
    });
    fireEvent.click(screen.getByRole("button", { name: /create account/i }));
    expect(await screen.findByText("Your workspaces")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Open Vault" }));
    // The ready shell names the workspace — the open resolved a key.
    expect(await screen.findByText("VAULT")).toBeInTheDocument();

    // The open persisted the resolved key to custody, and the persisted
    // bytes are exactly the key this session opened with.
    expect(custody.writes()).toBe(1);
    const persisted = await getDeviceWorkspaceKey(WS);
    expect(persisted).not.toBeNull();
    const openKey = await getCachedWorkspaceKey(WS);
    expect(openKey).not.toBeNull();
    expect(await exportWorkspaceKey(persisted!)).toEqual(openKey);
  });
});
