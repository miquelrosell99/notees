import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  accountAgreementPublicKeyFingerprint,
  createKdfRecord,
  decryptEnvelope,
  exportAccountAgreementPublicKey,
  generateAccountAgreementKeyPair,
  generateMasterKey,
  generateWorkspaceKey,
  newEnvelope,
  wrapAccountAgreementPrivateKey,
  wrapWorkspaceKey,
  wrapWorkspaceKeyForRecipient,
  type AccountAgreementPublicJwk,
  type RecipientWorkspaceKeyWrap,
} from "@notees/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveKeyedCrypto } from "../src/local-workspace.js";
import type { RecipientWorkspaceCustody, WorkspaceKeyPage } from "../src/recipient-custody.js";
import { cachedMasterKey, storeCachedWorkspaceCustody } from "../src/state.js";

const BASE = "http://recipient-custody.test";
const API_KEY = "nk_recipient_test";
const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_USER_ID = "33333333-3333-4333-8333-333333333333";
const PASSWORD = "correct horse battery staple";

let dir: string;
let statePath: string;
let stateKey: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notees-recipient-custody-test-"));
  statePath = join(dir, "state.json");
  stateKey = `default:${BASE}`;
  process.env.NOTEES_EMAIL = "recipient@example.test";
  process.env.NOTEES_PASSWORD = PASSWORD;
});

afterEach(() => {
  delete process.env.NOTEES_EMAIL;
  delete process.env.NOTEES_PASSWORD;
  rmSync(dir, { recursive: true, force: true });
});

async function recipientCustody(
  recipientId = USER_ID,
): Promise<{ custody: RecipientWorkspaceCustody; kdf: Awaited<ReturnType<typeof createKdfRecord>> }> {
  const master = await generateMasterKey();
  const kdf = await createKdfRecord(master, PASSWORD);
  const pair = await generateAccountAgreementKeyPair();
  const publicJwk = await exportAccountAgreementPublicKey(pair.publicKey);
  const recipientPublicJwk: AccountAgreementPublicJwk = publicJwk;
  const wrappedPrivateJwk = await wrapAccountAgreementPrivateKey(master, pair.privateKey);
  const wraps: Array<{ keyEpoch: number; wrap: RecipientWorkspaceKeyWrap }> = [];
  for (const keyEpoch of [0, 1]) {
    const wrap = await wrapWorkspaceKeyForRecipient(
      await crypto.subtle.importKey("jwk", recipientPublicJwk, { name: "ECDH", namedCurve: "P-256" }, true, []),
      await generateWorkspaceKey(),
      { workspaceId: WORKSPACE_ID, recipientId, keyEpoch },
    );
    wraps.push({ keyEpoch, wrap });
  }
  return {
    custody: {
      kind: "recipient",
      workspaceId: WORKSPACE_ID,
      currentEpoch: 1,
      wraps,
      account: {
        userId: USER_ID,
        publicJwk,
        wrappedPrivateJwk,
        fingerprint: accountAgreementPublicKeyFingerprint(publicJwk),
      },
    },
    kdf,
  };
}

function custodyFetch(custody: RecipientWorkspaceCustody, kdf: unknown, page?: WorkspaceKeyPage): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === `${BASE}/api/workspaces/${WORKSPACE_ID}/keys`) {
      return new Response(JSON.stringify(page ?? { currentEpoch: custody.currentEpoch, wraps: custody.wraps }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === `${BASE}/api/auth/keys`) {
      return new Response(
        JSON.stringify({
          publicJwk: custody.account.publicJwk,
          wrappedPrivateJwk: custody.account.wrappedPrivateJwk,
          fingerprint: accountAgreementPublicKeyFingerprint(custody.account.publicJwk),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === `${BASE}/api/auth/me`) {
      return new Response(JSON.stringify({ id: USER_ID }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === `${BASE}/api/api-keys/self/custody`) return new Response("not found", { status: 404 });
    if (url === `${BASE}/api/auth/unlock`) {
      const body = JSON.parse(String(init?.body)) as { password: string };
      if (body.password !== PASSWORD) return new Response("wrong password", { status: 401 });
      return new Response(JSON.stringify({ kdf }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function testEnvelope() {
  return newEnvelope({
    workspaceId: WORKSPACE_ID,
    actorId: USER_ID,
    deviceId: "recipient-test",
    client: "cli",
    hlc: { physical: 1, logical: 0 },
    affectedNodeIds: [],
    opType: "object.create",
    payload: { object: { id: "44444444-4444-4444-8444-444444444444", isClass: false, isEmbedded: true, contentAst: [] } },
    timestamp: new Date().toISOString(),
  });
}

describe("recipient workspace custody", () => {
  it("refuses a wrap addressed to another account instead of accepting ciphertext it cannot own", async () => {
    const { custody, kdf } = await recipientCustody(OTHER_USER_ID);
    const failure = await resolveKeyedCrypto({
      base: BASE,
      apiKey: API_KEY,
      workspaceId: WORKSPACE_ID,
      fetchImpl: custodyFetch(custody, kdf),
      statePath,
      stateKey,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("recipient wrap context does not match");
    expect(cachedMasterKey(statePath, stateKey)).toBeUndefined();
  });

  it("opens every historical epoch and uses the refreshed current epoch for new envelopes, snapshots, and assets", async () => {
    const { custody, kdf } = await recipientCustody();
    let page: WorkspaceKeyPage = { currentEpoch: 0, wraps: custody.wraps.filter((entry) => entry.keyEpoch === 0) };
    const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      custodyFetch(custody, kdf, page)(input, init)) as typeof fetch;
    const stale = await resolveKeyedCrypto({
      base: BASE,
      apiKey: API_KEY,
      workspaceId: WORKSPACE_ID,
      custody: { ...custody, currentEpoch: 0, wraps: custody.wraps.filter((entry) => entry.keyEpoch === 0) },
      fetchImpl,
      statePath,
      stateKey,
    });
    const epochZero = await stale.provider.encryptEnvelope(testEnvelope());
    expect(epochZero.keyEpoch).toBe(0);

    page = { currentEpoch: 1, wraps: custody.wraps };
    const refreshed = await resolveKeyedCrypto({
      base: BASE,
      apiKey: API_KEY,
      workspaceId: WORKSPACE_ID,
      fetchImpl,
      statePath,
      stateKey,
    });
    expect(refreshed.source).toBe("cache");
    const epochOne = await refreshed.provider.encryptEnvelope(testEnvelope());
    expect(epochOne.keyEpoch).toBe(1);
    expect((await refreshed.provider.decryptEnvelope(epochZero)).payload).toEqual(testEnvelope().payload);
    expect((await refreshed.provider.decryptEnvelope(epochOne)).payload).toEqual(testEnvelope().payload);

    const snapshot = new Uint8Array([1, 2, 3, 4]);
    expect(await refreshed.provider.decryptSnapshot(await stale.provider.encryptSnapshot(snapshot))).toEqual(snapshot);
    expect(await refreshed.provider.decryptSnapshot(await refreshed.provider.encryptSnapshot(snapshot))).toEqual(snapshot);

    const oldAsset = await stale.provider.encryptAsset(snapshot);
    const newAsset = await refreshed.provider.encryptAsset(snapshot);
    expect(oldAsset.keyEpoch).toBe(0);
    expect(newAsset.keyEpoch).toBe(1);
    expect(await refreshed.provider.decryptAsset(oldAsset.blob, oldAsset.iv, oldAsset.keyEpoch)).toEqual(snapshot);
    expect(await refreshed.provider.decryptAsset(newAsset.blob, newAsset.iv, newAsset.keyEpoch)).toEqual(snapshot);
  });

  it("reopens from the cached master and sealed custody records with the network unavailable", async () => {
    const { custody, kdf } = await recipientCustody();
    await resolveKeyedCrypto({
      base: BASE,
      apiKey: API_KEY,
      workspaceId: WORKSPACE_ID,
      fetchImpl: custodyFetch(custody, kdf),
      statePath,
      stateKey,
    });
    storeCachedWorkspaceCustody(statePath, stateKey, WORKSPACE_ID, custody);
    const offlineFetch = (async () => {
      throw new TypeError("offline");
    }) as typeof fetch;
    const reopened = await resolveKeyedCrypto({
      base: BASE,
      apiKey: API_KEY,
      workspaceId: WORKSPACE_ID,
      custody,
      fetchImpl: offlineFetch,
      statePath,
      stateKey,
    });
    expect(reopened.source).toBe("cache");
    const sealed = await reopened.provider.encryptEnvelope(testEnvelope());
    expect(sealed.keyEpoch).toBe(1);
    expect(sealed.payload).not.toEqual(testEnvelope().payload);
  });

  it("keeps singleton workspace wraps on the epoch-0 wire format", async () => {
    const master = await generateMasterKey();
    const kdf = await createKdfRecord(master, PASSWORD);
    const wrappedKey = await wrapWorkspaceKey(master, await generateWorkspaceKey());
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      if (url === `${BASE}/api/workspaces/${WORKSPACE_ID}/keys`) return new Response("not found", { status: 404 });
      if (url === `${BASE}/api/api-keys/self/custody`) return new Response("not found", { status: 404 });
      if (url === `${BASE}/api/auth/unlock`) {
        return new Response(JSON.stringify({ kdf }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const legacy = await resolveKeyedCrypto({
      base: BASE,
      apiKey: API_KEY,
      workspaceId: WORKSPACE_ID,
      wrappedKey,
      fetchImpl,
      statePath,
      stateKey,
    });
    const sealed = await legacy.provider.encryptEnvelope(testEnvelope());
    expect(sealed.keyEpoch).toBeUndefined();
    const opened = await decryptEnvelope(legacy.keyring.keys.get(0)!, sealed);
    expect(opened.payload).toEqual(testEnvelope().payload);
  });
});
