/**
 * Key-continuity pinning (TOFU) — the active-attacker defense.
 *
 * The account master key's public fingerprint pins per (server, account) on
 * first sight; a later derive that fingerprints differently is refused
 * before any workspace opens (KeyFingerprintMismatchError → the sign-in
 * form's error line). Legitimate cause: account re-created / backup restored
 * — the escape hatch is the deliberate pin reset (Settings → Security).
 *
 * Pins:
 *  - unit: first-seen records, match is silent, mismatch throws, reset
 *    re-pins, pins are scoped per server + email, a null fp skips
 *  - custody: deriveMasterKey exposes the fp and persists it with the record
 *    (a reload restores the handle WITH its fp)
 *  - App level: a seeded bogus pin blocks sign-in with the pinned copy; after
 *    the reset the same sign-in proceeds and re-pins
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { createKdfRecord, generateMasterKey } from "@notees/protocol";

import { App } from "../src/ui/App.js";
import {
  KeyFingerprintMismatchError,
  KEY_MISMATCH_COPY,
  assertKeyContinuity,
  checkKeyContinuity,
  pinnedKeyFp,
  resetKeyPin,
} from "../src/core/key-continuity.js";
import {
  __clearMasterKeySlotForTests,
  clearCryptoCustody,
  currentMasterKey,
  deriveMasterKey,
  restoreMasterKeyFromStorage,
} from "../src/core/crypto-custody.js";
import { setMasterKeyStoreForTests, loadMasterKeyRecord } from "../src/core/master-key-storage.js";

// The in-process store boots sql.js under jsdom (process defined): point the
// ?url asset imports at the real files (unlock-flow / app-smoke pattern).
vi.mock("sql.js/dist/sql-wasm.wasm?url", () => ({
  default: `${process.cwd()}/node_modules/sql.js/dist/sql-wasm.wasm`,
}));
vi.mock("@sqlite.org/sqlite-wasm/sqlite3.wasm?url", () => ({
  default: `${process.cwd()}/node_modules/@sqlite.org/sqlite-wasm/sqlite3.wasm`,
}));

const SERVER = "https://notees.example.com";
const EMAIL = "admin@example.com";
const PASSWORD = "continuity-password-1";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  delete window.NOTEES_CONFIG;
  clearCryptoCustody();
  setMasterKeyStoreForTests(undefined);
});

describe("key continuity (unit)", () => {
  it("first sight records the pin; a match is silent; a mismatch throws; reset re-pins", () => {
    expect(checkKeyContinuity(SERVER, EMAIL, "fp-one")).toBe("first-seen");
    expect(pinnedKeyFp(SERVER, EMAIL)).toBe("fp-one");
    expect(checkKeyContinuity(SERVER, EMAIL, "fp-one")).toBe("match");
    expect(checkKeyContinuity(SERVER, EMAIL, "fp-two")).toBe("mismatch");
    // The pin stands through a mismatch — only a deliberate reset moves it.
    expect(pinnedKeyFp(SERVER, EMAIL)).toBe("fp-one");
    resetKeyPin(SERVER, EMAIL);
    expect(pinnedKeyFp(SERVER, EMAIL)).toBeNull();
    expect(checkKeyContinuity(SERVER, EMAIL, "fp-two")).toBe("first-seen");
  });

  it("pins are scoped per server + account (case-insensitive)", () => {
    checkKeyContinuity(SERVER, EMAIL, "fp-one");
    expect(checkKeyContinuity("https://other.example.com", EMAIL, "fp-other")).toBe("first-seen");
    expect(checkKeyContinuity(SERVER, "other@example.com", "fp-third")).toBe("first-seen");
    // Same account, differently-cased address: same pin.
    expect(checkKeyContinuity(SERVER.toUpperCase(), EMAIL.toUpperCase(), "fp-one")).toBe("match");
  });

  it("a null fp (a pre-fp custody record) is a silent match, not a mismatch", () => {
    checkKeyContinuity(SERVER, EMAIL, "fp-one");
    expect(checkKeyContinuity(SERVER, EMAIL, null)).toBe("match");
  });

  it("assertKeyContinuity throws the typed error with the directional copy", async () => {
    checkKeyContinuity(SERVER, EMAIL, "fp-one");
    const master = await generateMasterKey();
    const handle = await deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
    expect(handle.fp).not.toBeNull();
    expect(() => assertKeyContinuity(SERVER, EMAIL)).toThrow(KeyFingerprintMismatchError);
    expect(() => assertKeyContinuity(SERVER, EMAIL)).toThrow(KEY_MISMATCH_COPY);
  });

  it("the fp persists with the custody record — a reload restores handle AND fp", async () => {
    let record: unknown = null;
    setMasterKeyStoreForTests({
      async store(rec) {
        record = rec;
      },
      async load() {
        return record;
      },
      async delete() {
        record = null;
      },
    });
    const master = await generateMasterKey();
    const handle = await deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
    // Read the record the custody module just wrote (through the real seam).
    const stored = await loadMasterKeyRecord();
    expect(stored?.fp).toBe(handle.fp);
    // Simulate a reload: drop the memory slot only (the persisted record
    // survives — clearCryptoCustody would delete it, that is sign-out).
    __clearMasterKeySlotForTests();
    await restoreMasterKeyFromStorage();
    expect(currentMasterKey()?.fp).toBe(handle.fp);
  });
});

/**
 * App level: the login harness. The server has an existing account (no
 * setup); the login response carries the kdf record minted under the
 * password's master.
 */
let loginKdf: unknown;

beforeAll(async () => {
  const master = await generateMasterKey();
  loginKdf = await createKdfRecord(master, PASSWORD);
});

function loginFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/server-info")) {
      return Response.json({ setupRequired: false, version: "test", name: "notees-server" });
    }
    if (url.endsWith("/api/auth/login") && method === "POST") {
      return Response.json({
        token: "session-token",
        expiresAt: Date.now() + 86_400_000,
        user: {
          id: "0192a000-0000-7000-8000-0000000000u1",
          email: EMAIL,
          displayName: null,
          name: null,
          surnames: null,
          avatarUrl: null,
          isAdmin: true,
        },
        kdf: loginKdf,
      });
    }
    if (url.endsWith("/api/workspaces") && !url.includes("/key") && method === "GET") {
      return Response.json({ workspaces: [] });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
}

async function signIn(password: string): Promise<void> {
  fireEvent.change(await screen.findByLabelText(/^email$/i), { target: { value: EMAIL } });
  fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: /^sign in$/i }));
}

describe("key continuity (App level)", () => {
  it("a seeded bogus pin blocks sign-in with the directional copy; after the reset the same sign-in proceeds and re-pins", async () => {
    window.NOTEES_CONFIG = { serverUrl: SERVER };
    vi.stubGlobal("fetch", loginFetchMock());
    render(<App />);

    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: SERVER },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(await screen.findByLabelText(/^email$/i)).toBeInTheDocument();

    // Seed a pin that cannot match (as a swapped server key would).
    checkKeyContinuity(SERVER, EMAIL, "bogus-fingerprint");
    await signIn(PASSWORD);
    expect(await screen.findByText(KEY_MISMATCH_COPY)).toBeInTheDocument();
    // Refused BEFORE entering: the workspace picker never appears.
    expect(screen.queryByText("Your workspaces")).toBeNull();

    // The deliberate escape hatch: reset the pin. The same sign-in now
    // proceeds and re-pins the real fingerprint.
    resetKeyPin(SERVER, EMAIL);
    await signIn(PASSWORD);
    expect(await screen.findByText("Your workspaces")).toBeInTheDocument();
    expect(pinnedKeyFp(SERVER, EMAIL)).toBe(currentMasterKey()?.fp);
  });

  it("no pin yet → the first sign-in proceeds and records the pin", async () => {
    window.NOTEES_CONFIG = { serverUrl: SERVER };
    vi.stubGlobal("fetch", loginFetchMock());
    render(<App />);
    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: SERVER },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    await signIn(PASSWORD);
    expect(await screen.findByText("Your workspaces")).toBeInTheDocument();
    expect(pinnedKeyFp(SERVER, EMAIL)).not.toBeNull();
  });
});
