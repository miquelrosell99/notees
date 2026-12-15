/**
 * The key-resolution decision table, executable.
 *
 * `docs/developers/deployment.md` carries the normative table ("Key-resolution
 * decision table") and this suite IS the table: one entry per row, so adding
 * an arm to `resolveWorkspaceKey` means adding a row here. Each row stages
 * exactly the named conditions (a fetch stub answering the key route or the
 * listing, the custody seam hit/miss, a master in the slot or not) and pins
 * the resolution. The four invariants from the doc hold across the rows:
 * real key material or no key; plaintext only on positive knowledge; custody
 * never overrides a positive server answer; and the resolver never writes
 * custody (asserted at the end of every row).
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  b64uEncode,
  createKdfRecord,
  exportWorkspaceKey,
  generateKeyDistributionKeypair,
  generateMasterKey,
  generateWorkspaceKey,
  sealKeyForPublicKey,
  wrapWorkspaceKey,
  type KeyDistributionKeypair,
} from "@notees/protocol";

import { clearCryptoCustody, deriveMasterKey } from "../src/core/crypto-custody.js";
import {
  setWorkspaceKeyStoreForTests,
  type WorkspaceKeyRecord,
} from "../src/core/master-key-storage.js";
import { setLocalStoreContentProbeForTests } from "../src/ui/app/local-store-content.js";
import { resolveWorkspaceKey, AdoptionOfferError } from "../src/ui/app/store-connection.js";

const SERVER = "https://notees.example.com";
const TOKEN = "session-token";
const WS = "0192a000-0000-7000-8000-000000000001";
const PASSWORD = "table-password-1";

type ServerAnswer =
  | "wrap-ok"
  | "wrap-wrong-master"
  | "network-fail"
  | "404"
  | "http-error"
  | "listing-encrypted"
  | "listing-plaintext"
  | "listing-unknown"
  | "listing-unreachable"
  | "keyring-ok"
  | "keyring-wrong-master";

interface Row {
  name: string;
  arm: "offline" | "session-master" | "session" | "apikey";
  server: ServerAnswer;
  custody: "hit" | "miss";
  content?: boolean;
  expect: { key: "yes" | null; locked: boolean; plaintext: boolean } | "offer";
}

const ROWS: Row[] = [
  { name: "offline + custody hit → key restored (sealed open)", arm: "offline", server: "network-fail", custody: "hit", expect: { key: "yes", locked: false, plaintext: false } },
  { name: "offline + custody miss → locked (fail closed)", arm: "offline", server: "network-fail", custody: "miss", expect: { key: null, locked: true, plaintext: false } },
  { name: "master + wrap 200 → key", arm: "session-master", server: "wrap-ok", custody: "miss", expect: { key: "yes", locked: false, plaintext: false } },
  { name: "master + wrong unwrap + custody hit → LOCKED (positive answer beats custody)", arm: "session-master", server: "wrap-wrong-master", custody: "hit", expect: { key: null, locked: true, plaintext: false } },
  { name: "master + network failure + custody hit → key restored", arm: "session-master", server: "network-fail", custody: "hit", expect: { key: "yes", locked: false, plaintext: false } },
  { name: "master + network failure + custody miss → locked (non-HTTP failure)", arm: "session-master", server: "network-fail", custody: "miss", expect: { key: null, locked: true, plaintext: false } },
  { name: "master + HTTP error (non-404) + custody miss → locked", arm: "session-master", server: "http-error", custody: "miss", expect: { key: null, locked: true, plaintext: false } },
  { name: "master + 404 + custody + content → adoption offer", arm: "session-master", server: "404", custody: "hit", content: true, expect: "offer" },
  { name: "master + 404 + custody + empty → plaintext (open refusal)", arm: "session-master", server: "404", custody: "hit", content: false, expect: { key: null, locked: false, plaintext: true } },
  { name: "master + 404 + no custody → plaintext (open refusal)", arm: "session-master", server: "404", custody: "miss", expect: { key: null, locked: false, plaintext: true } },
  { name: "session + wrap 200 + custody hit → key restored (no unlock re-prompt)", arm: "session", server: "wrap-ok", custody: "hit", expect: { key: "yes", locked: false, plaintext: false } },
  { name: "session + wrap 200 + custody miss → LOCKED (the unlock modal's home)", arm: "session", server: "wrap-ok", custody: "miss", expect: { key: null, locked: true, plaintext: false } },
  { name: "session + network failure + custody hit → key restored", arm: "session", server: "network-fail", custody: "hit", expect: { key: "yes", locked: false, plaintext: false } },
  { name: "session + network failure + custody miss → locked (fail closed)", arm: "session", server: "network-fail", custody: "miss", expect: { key: null, locked: true, plaintext: false } },
  { name: "session + 404 → plaintext (open refusal)", arm: "session", server: "404", custody: "miss", expect: { key: null, locked: false, plaintext: true } },
  { name: "apikey + listing encrypted → LOCKED (no password path)", arm: "apikey", server: "listing-encrypted", custody: "hit", expect: { key: null, locked: true, plaintext: false } },
  { name: "apikey + listing plaintext → plaintext (open refusal)", arm: "apikey", server: "listing-plaintext", custody: "hit", expect: { key: null, locked: false, plaintext: true } },
  { name: "apikey + listing unknown + custody + content → adoption offer", arm: "apikey", server: "listing-unknown", custody: "hit", content: true, expect: "offer" },
  { name: "apikey + listing unreachable → locked (a miss is not knowledge)", arm: "apikey", server: "listing-unreachable", custody: "hit", expect: { key: null, locked: true, plaintext: false } },
  { name: "master + /keys multi-epoch 200 → active-epoch key + full keyring", arm: "session-master", server: "keyring-ok", custody: "miss", expect: { key: "yes", locked: false, plaintext: false } },
  { name: "master + /keys 200 with wrong-master sealed wrap → LOCKED (positive answer beats custody)", arm: "session-master", server: "keyring-wrong-master", custody: "hit", expect: { key: null, locked: true, plaintext: false } },
];

let custodyWrites = 0;
let stagedMaster: CryptoKey;
let stagedPair: KeyDistributionKeypair;

async function importTestKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
}

function stage(row: Row, wrapped: string, workspaceKey: CryptoKey) {
  const custodyRecord: WorkspaceKeyRecord | null =
    row.custody === "hit" ? { key: workspaceKey } : null;
  setWorkspaceKeyStoreForTests({
    async store() {
      custodyWrites += 1;
    },
    async load() {
      return custodyRecord;
    },
    async delete() {},
  });
  setLocalStoreContentProbeForTests(async () => row.content === true);

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/auth/me/keys") && method === "GET") {
      if (row.server === "keyring-ok" || row.server === "keyring-wrong-master") {
        return Response.json({
          publicKey: b64uEncode(stagedPair.publicKey),
          wrappedPrivateKey: await wrapWorkspaceKey(stagedMaster, await importTestKey(stagedPair.privateKey)),
        });
      }
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    }
    if (url.endsWith(`/api/workspaces/${WS}/keys`) && method === "GET") {
      if (row.server === "keyring-ok") {
        return Response.json({
          activeEpoch: 1,
          keys: [
            { epoch: 0, wrappedKey: wrapped },
            { epoch: 1, wrappedKey: await sealKeyForPublicKey(stagedPair.publicKey, await exportWorkspaceKey(workspaceKey)) },
          ],
        });
      }
      if (row.server === "keyring-wrong-master") {
        const foreign = await generateMasterKey();
        const wrong = await wrapWorkspaceKey(foreign, await generateWorkspaceKey());
        return Response.json({ activeEpoch: 1, keys: [{ epoch: 1, wrappedKey: wrong }] });
      }
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    }
    if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
      switch (row.server) {
        case "wrap-ok":
          return Response.json({ wrappedKey: wrapped });
        case "wrap-wrong-master": {
          // A wrap under a master that never enters the session slot: the
          // in-memory master cannot open it (the wrong-master ruling).
          const foreign = await generateMasterKey();
          const wrong = await wrapWorkspaceKey(foreign, await generateWorkspaceKey());
          return Response.json({ wrappedKey: wrong });
        }
        case "404":
          return Response.json({ error: { message: "not found" } }, { status: 404 });
        case "http-error":
          return Response.json({ error: { message: "forbidden" } }, { status: 403 });
        default:
          throw new TypeError("Failed to fetch");
      }
    }
    if (url.endsWith("/api/workspaces") && method === "GET") {
      switch (row.server) {
        case "listing-encrypted":
          return Response.json({ workspaces: [{ id: WS, name: "W", role: "owner", createdAt: 1, envelopeCount: 0, latestSeq: 0, encrypted: true }] });
        case "listing-plaintext":
          return Response.json({ workspaces: [{ id: WS, name: "W", role: "owner", createdAt: 1, envelopeCount: 0, latestSeq: 0, encrypted: false }] });
        case "listing-unknown":
          return Response.json({ workspaces: [] });
        default:
          throw new TypeError("Failed to fetch");
      }
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
}

afterEach(() => {
  clearCryptoCustody();
  setWorkspaceKeyStoreForTests(undefined);
  setLocalStoreContentProbeForTests(undefined);
  vi.unstubAllGlobals();
  custodyWrites = 0;
});

describe("key-resolution decision table (deployment.md is normative)", () => {
  for (const row of ROWS) {
    it(row.name, async () => {
      // Genuine material, no slot side effects: a master + the workspace key
      // wrapped under it (the wrap the server's key route will answer with).
      const masterKey = await generateMasterKey();
      const workspaceKey = await generateWorkspaceKey();
      const wrapped = await wrapWorkspaceKey(masterKey, workspaceKey);
      stagedMaster = masterKey;
      stagedPair = await generateKeyDistributionKeypair();
      stage(row, wrapped, workspaceKey);

      // The session's master: only the master arms carry one.
      if (row.arm === "session-master") {
        await deriveMasterKey(PASSWORD, await createKdfRecord(masterKey, PASSWORD));
      } else {
        clearCryptoCustody();
      }

      const credentialType = row.arm === "apikey" ? "apikey" : "session";
      const outcome = await resolveWorkspaceKey(
        SERVER,
        credentialType === "apikey" ? "nk-key" : TOKEN,
        WS,
        { isOffline: row.arm === "offline", credentialType, label: "W" },
      ).then(
        (resolution) => resolution,
        (error: unknown) => error,
      );

      if (row.expect === "offer") {
        expect(outcome).toBeInstanceOf(AdoptionOfferError);
      } else {
        const resolution = outcome as { key: Uint8Array | undefined; locked: boolean; plaintext: boolean };
        expect(resolution.locked).toBe(row.expect.locked);
        expect(resolution.plaintext).toBe(row.expect.plaintext);
        if (row.expect.key === "yes") {
          expect(resolution.key).toEqual(await exportWorkspaceKey(workspaceKey));
        } else {
          expect(resolution.key).toBeUndefined();
        }
      }
      // Invariant 4 across every row: the resolver never writes custody.
      expect(custodyWrites).toBe(0);
    });
  }
});
