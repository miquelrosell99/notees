/**
 * Crypto custody — client-side key custody for the E2EE boundary.
 *
 * The account master key lives in a module-level single slot (one account
 * per session), unwrapped from the login response's kdf record at auth time
 * and persisted (non-extractable handle / Firefox raw-bytes fallback) so a
 * reload within the signed-in session doesn't re-ask the password. Raw
 * workspace keys live in this module's in-memory cache during the session
 * (never localStorage) and are cleared on sign-out. On top of that, the
 * DEVICE-CUSTODY store (`master-key-storage.ts`) holds keys by workspace and
 * epoch — offline-born keys from creation, and recipient or legacy keys
 * resolved by a successful online open. A later open WITHOUT server knowledge
 * (an outage, a reload whose master record is missing) restores the epoch
 * keyring and opens SEALED instead of keyless: edits made offline stay sealed
 * in the outbox rather than going out plaintext on recovery. Custody
 * records SURVIVE session end by design: they protect content sealed under
 * them, and sign-out is a session boundary, not a workspace removal —
 * clearing them would orphan that content behind a fresh key
 * (data-availability ruling). Cleanup rides workspace removal only
 * (`deleteDeviceWorkspaceKey`, F1).
 * `ensureWorkspaceKey` fetches the wrapped key (unwrap) or generates + wraps
 * + stores one (404), returning the raw 32-byte key for the worker init
 * message.
 */

import {
  accountAgreementPublicKeyFingerprint,
  exportAccountAgreementPublicKey,
  exportWorkspaceKey,
  generateAccountAgreementKeyPair,
  generateWorkspaceKey,
  importAccountAgreementPublicKey,
  importWorkspaceKey,
  masterKeyFp,
  openWorkspaceKeyForRecipient,
  unwrapAccountAgreementPrivateKey,
  unwrapMasterKeyWithBytes,
  unwrapWorkspaceKey,
  wrapAccountAgreementPrivateKey,
  wrapWorkspaceKey,
  wrapWorkspaceKeyForRecipient,
  type AccountAgreementPublicJwk,
  type KdfRecord,
  type RecipientWorkspaceKeyWrap,
} from "@notees/protocol";
import { uuidv7 } from "uuidv7";

import {
  AuthRequestError,
  fetchAccountIdentity,
  fetchMe,
  fetchUserPublicKey,
  fetchWorkspaceKey,
  fetchWorkspaceRecipientWraps,
  publishAccountIdentity,
  rotateWorkspaceKeyEpoch,
  storeWorkspaceKey,
} from "./auth-api.js";
import {
  deleteMasterKey,
  getDeviceWorkspaceKey,
  getDeviceWorkspaceKeyring,
  loadMasterKeyRecord,
  persistDeviceWorkspaceKey,
  storeMasterKey,
  storeMasterKeyBytes,
} from "./master-key-storage.js";
import type { WorkspaceEpochKey, WorkspaceEpochKeyList } from "./workspace-client/types.js";
export type { WorkspaceEpochKey, WorkspaceEpochKeyList } from "./workspace-client/types.js";

/**
 * Opaque handle on the account master key (one per session). `fp` is the
 * key's public fingerprint (masterKeyFp — a non-secret HMAC tag): present
 * after a password derive, restored from custody when the record carries it,
 * and the anchor of key-continuity pinning (a server that swaps the wrapped
 * master cannot reproduce the pinned fp).
 */
export interface MasterKeyHandle {
  readonly key: CryptoKey;
  readonly fp: string | null;
}

let masterKeySlot: MasterKeyHandle | null = null;

export interface AccountIdentityHandle {
  userId: string;
  publicJwk: AccountAgreementPublicJwk;
  fingerprint: string;
  privateKey: CryptoKey;
}

interface AccountIdentityCacheEntry extends AccountIdentityHandle {
  masterKey: CryptoKey;
}

const accountIdentityCache = new Map<string, AccountIdentityCacheEntry>();
const accountIdentityFlights = new Map<string, { masterKey: CryptoKey; flight: Promise<AccountIdentityHandle> }>();
/** Raw workspace keys, in memory only, keyed by workspace id. */
const workspaceKeyCache = new Map<string, CryptoKey>();
/** In-flight ensure flights, keyed by workspace id: concurrent first-opens
 * share ONE flight (first write wins server-side, so they converge on the
 * same key instead of racing two PUTs). */
const inFlightEnsures = new Map<string, Promise<Uint8Array>>();

/**
 * Unwrap the account master key from the login kdf record. Throws at the
 * verifier on a wrong password (Review Focus 2: the failure surfaces as a
 * login error, never a silent custody skip). Holds the key in the session
 * slot, replacing any previous account's key.
 */
export async function deriveMasterKey(password: string, kdf: KdfRecord): Promise<MasterKeyHandle> {
  // One scrypt for both faces of the key: the non-extractable handle the
  // session works with, and the raw bytes — fallback material for storage
  // layers that refuse to structured-clone a CryptoKey (Firefox + IndexedDB).
  // The bytes are handed to persistence and dropped; nothing retains them.
  // The fingerprint (a non-secret HMAC tag) is retained on the handle: it
  // anchors key-continuity pinning without ever exporting the key again.
  const { key, bytes } = await unwrapMasterKeyWithBytes(password, kdf);
  const handle: MasterKeyHandle = { key, fp: masterKeyFp(bytes) };
  masterKeySlot = handle;
  workspaceKeyCache.clear();
  accountIdentityCache.clear();
  accountIdentityFlights.clear();
  // Persist the handle so a reload within the signed-in session doesn't
  // require re-unlocking: the non-extractable CryptoKey on Chromium, the
  // raw-bytes record as the Firefox fallback. Bounded-await: the fast-path
  // write is guaranteed done before this resolves; a stall can never block
  // login/unlock past the cap. Never throws — the memory-only fallback and
  // the locked banner cover a failed write.
  await persistMasterKey(key, bytes, handle.fp);
  return handle;
}

/** The persistence stall cap: a slow custody store never blocks derive past this. */
const MASTER_KEY_PERSIST_TIMEOUT_MS = 1000;

/**
 * Store the derived handle with a bounded await, one warning on failure, and
 * one deferred macrotask retry (transient stalls recover silently). Fully
 * self-contained: never rejects, so deriveMasterKey's contract is unchanged.
 * `rawBytes` is the fallback material for storage layers refusing CryptoKey
 * structured-clone (Firefox); it exists only inside this call.
 */
async function persistMasterKey(key: CryptoKey, rawBytes: Uint8Array, fp: string | null): Promise<void> {
  const warn = (error: unknown) => {
    console.warn(
      "[notees-web] master key not persisted — reloads will ask for the password again:",
      error,
    );
  };
  // Firefox refuses to structured-clone a CryptoKey into IndexedDB
  // (DataCloneError on put). After the first refusal this run switches to
  // the raw-bytes record, so the deferred retry skips the doomed put.
  let mode: "key" | "bytes" = "key";
  const attempt = async (): Promise<void> => {
    if (mode === "key") {
      try {
        await storeMasterKey(key, fp ?? undefined);
        return;
      } catch {
        mode = "bytes";
      }
    }
    await storeMasterKeyBytes(rawBytes, fp ?? undefined);
  };
  try {
    await Promise.race([
      attempt(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`custody store stalled past ${MASTER_KEY_PERSIST_TIMEOUT_MS}ms`)),
          MASTER_KEY_PERSIST_TIMEOUT_MS,
        ),
      ),
    ]);
  } catch (error) {
    warn(error);
    // One deferred retry on a macrotask — a transient stall (storage pressure,
    // a busy IDB transaction) recovers silently; a systemic failure (storage
    // disabled, quota) warns once more. The record write stays idempotent.
    setTimeout(() => {
      void attempt().catch(warn);
    }, 0);
  }
}

/**
 * Re-hydrate the master key slot from IndexedDB after a reload (boot session
 * validation, session-credential path only). Fully silent: no record, a
 * missing IndexedDB, or a corrupt read all leave the slot untouched (the
 * locked banner covers it). Returns whether the slot was restored.
 */
export async function restoreMasterKeyFromStorage(): Promise<boolean> {
  try {
    const record = await loadMasterKeyRecord();
    if (record === null) return false;
    masterKeySlot = { key: record.key, fp: record.fp };
    workspaceKeyCache.clear();
    accountIdentityCache.clear();
    accountIdentityFlights.clear();
    return true;
  } catch {
    return false;
  }
}

/** The session's master key, or null when the session is keyless (API-key sign-in). */
export function currentMasterKey(): MasterKeyHandle | null {
  return masterKeySlot;
}

function identityCacheKey(serverUrl: string, userId: string): string {
  return `${serverUrl.replace(/\/$/, "")}\n${userId}`;
}

/**
 * Lazily restore or create the account's agreement identity. The private bundle
 * never leaves the client unwrapped; every cached private key is tied to the
 * exact master-key handle that opened it.
 */
export async function ensureAccountIdentity(
  serverUrl: string,
  token: string,
  userId?: string,
): Promise<AccountIdentityHandle> {
  const master = currentMasterKey();
  if (master === null) throw new Error("Account identity requires the unlocked account master key.");
  assertKeyingAvailable();
  const resolvedUserId = userId ?? (await fetchMe(serverUrl, token)).id;
  const cacheKey = identityCacheKey(serverUrl, resolvedUserId);
  const cached = accountIdentityCache.get(cacheKey);
  if (cached?.masterKey === master.key) return cached;
  const shared = accountIdentityFlights.get(cacheKey);
  if (shared?.masterKey === master.key) return shared.flight;
  const flight = (async (): Promise<AccountIdentityHandle> => {
    let existing = await fetchAccountIdentity(serverUrl, token);
    let publicJwk: AccountAgreementPublicJwk;
    let privateKey: CryptoKey;
    if (existing === undefined) {
      const pair = await generateAccountAgreementKeyPair();
      publicJwk = await exportAccountAgreementPublicKey(pair.publicKey);
      const wrappedPrivateJwk = await wrapAccountAgreementPrivateKey(master.key, pair.privateKey);
      try {
        await publishAccountIdentity(serverUrl, token, {
          publicJwk,
          wrappedPrivateJwk,
          fingerprint: accountAgreementPublicKeyFingerprint(publicJwk),
        });
        privateKey = pair.privateKey;
      } catch (error) {
        if (!(error instanceof AuthRequestError) || error.status !== 409) throw error;
        existing = await fetchAccountIdentity(serverUrl, token);
        if (existing === undefined) throw new Error("The account identity disappeared after a publication race.");
        const wrapped = existing.wrappedPrivateJwk ?? existing.wrappedPrivateKey;
        if (wrapped === undefined) throw new Error("The account identity response has no wrapped private key.");
        privateKey = await unwrapAccountAgreementPrivateKey(master.key, wrapped);
        publicJwk = existing.publicJwk;
      }
    } else {
      publicJwk = existing.publicJwk;
      try {
        const wrapped = existing.wrappedPrivateJwk ?? existing.wrappedPrivateKey;
        if (wrapped === undefined) throw new Error("The account identity response has no wrapped private key.");
        privateKey = await unwrapAccountAgreementPrivateKey(master.key, wrapped);
      } catch {
        throw new Error("The account identity private key does not open under this account master key.");
      }
    }
    const handle: AccountIdentityCacheEntry = {
      userId: resolvedUserId,
      publicJwk,
      fingerprint: accountAgreementPublicKeyFingerprint(publicJwk),
      privateKey,
      masterKey: master.key,
    };
    accountIdentityCache.set(cacheKey, handle);
    return handle;
  })();
  const tracked = flight.finally(() => {
    if (accountIdentityFlights.get(cacheKey)?.flight === tracked) accountIdentityFlights.delete(cacheKey);
  });
  accountIdentityFlights.set(cacheKey, { masterKey: master.key, flight: tracked });
  return tracked;
}

/** Fire-and-forget publication used after password unlock; opening a recipient workspace awaits the same flight. */
export function publishAccountIdentityAfterUnlock(serverUrl: string, token: string, userId: string): void {
  void ensureAccountIdentity(serverUrl, token, userId).catch((error: unknown) => {
    console.warn(
      "[notees-web] account encryption identity is not published yet; recipient sharing will retry on open:",
      error instanceof Error ? error.message : String(error),
    );
  });
}

export class WorkspaceHandoffRequiredError extends Error {
  constructor(readonly workspaceId: string) {
    super("This workspace invitation is waiting for the owner to hand off your encryption key.");
    this.name = "WorkspaceHandoffRequiredError";
  }
}

export class WorkspaceRecipientKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceRecipientKeyError";
  }
}

function assertEpochList(list: WorkspaceEpochKeyList): void {
  if (!Number.isSafeInteger(list.currentEpoch) || list.currentEpoch < 0 || list.keys.length === 0) {
    throw new Error("Workspace key custody has no usable current epoch.");
  }
  const epochs = new Set<number>();
  for (const entry of list.keys) {
    if (!Number.isSafeInteger(entry.keyEpoch) || entry.keyEpoch < 0 || entry.key.length !== 32) {
      throw new Error("Workspace key custody contains an invalid epoch key.");
    }
    if (epochs.has(entry.keyEpoch)) throw new Error(`Duplicate workspace key epoch ${entry.keyEpoch}.`);
    epochs.add(entry.keyEpoch);
  }
  if (!epochs.has(list.currentEpoch)) {
    throw new Error(`Workspace key custody is missing the current epoch ${list.currentEpoch}.`);
  }
}

async function persistEpochList(workspaceId: string, list: WorkspaceEpochKeyList): Promise<void> {
  assertEpochList(list);
  for (const entry of list.keys) {
    await persistDeviceWorkspaceKey(workspaceId, await importWorkspaceKey(entry.key), entry.keyEpoch);
  }
}

async function cacheEpochList(workspaceId: string, list: WorkspaceEpochKeyList): Promise<void> {
  assertEpochList(list);
  const current = list.keys.find((entry) => entry.keyEpoch === list.currentEpoch)!;
  workspaceKeyCache.set(workspaceId, await importWorkspaceKey(current.key));
}

async function legacyEpochList(
  serverUrl: string,
  token: string,
  workspaceId: string,
  master: MasterKeyHandle,
): Promise<WorkspaceEpochKeyList | null> {
  const raw = await readWorkspaceKey(serverUrl, token, workspaceId, master);
  return raw === null ? null : { currentEpoch: 0, keys: [{ keyEpoch: 0, key: raw }] };
}

/** Adopt the creator's legacy singleton as epoch 0 without changing the key or log. */
export async function migrateLegacyWorkspaceKey(
  serverUrl: string,
  token: string,
  workspaceId: string,
): Promise<WorkspaceEpochKeyList> {
  const master = currentMasterKey();
  if (master === null) throw new Error("Legacy key migration requires the unlocked account master key.");
  const recipient = await fetchWorkspaceRecipientWraps(serverUrl, token, workspaceId);
  if (recipient?.legacyWrappedKey === undefined) {
    throw new Error("Legacy key migration found no creator singleton workspace key.");
  }
  const key = await unwrapOrWrongMaster(master, recipient.legacyWrappedKey.wrappedKey);
  const legacy = { currentEpoch: 0, keys: [{ keyEpoch: 0, key: await exportWorkspaceKey(key) }] };
  await cacheEpochList(workspaceId, legacy);
  await persistEpochList(workspaceId, legacy);
  return legacy;
}

/** Resolve every caller wrap by its own epoch; a positive response never falls back to an older device key. */
export async function readWorkspaceKeyring(
  serverUrl: string,
  token: string,
  workspaceId: string,
  options: { userId?: string } = {},
): Promise<WorkspaceEpochKeyList | null> {
  const master = currentMasterKey();
  if (master === null) throw new Error("Recipient key resolution requires the unlocked account master key.");
  const recipient = await fetchWorkspaceRecipientWraps(serverUrl, token, workspaceId).catch((error: unknown) => {
    if (error instanceof AuthRequestError && (error.status === 401 || error.status === 403)) {
      throw new WorkspaceRecipientKeyError("The relay refused this account's workspace key custody.");
    }
    throw error;
  });
  if (recipient === undefined) {
    const legacy = await legacyEpochList(serverUrl, token, workspaceId, master);
    if (legacy !== null) await cacheEpochList(workspaceId, legacy);
    return legacy;
  }
  const identity = await ensureAccountIdentity(serverUrl, token, options.userId);
  if (recipient.wraps.length === 0 && recipient.legacyWrappedKey !== undefined) {
    return migrateLegacyWorkspaceKey(serverUrl, token, workspaceId);
  }
  const callerWraps = recipient.wraps.filter((wrap) => wrap.recipientId === identity.userId);
  if (callerWraps.length === 0) {
    if (recipient.wraps.length > 0) throw new WorkspaceRecipientKeyError("The workspace key wraps belong to a different recipient.");
    throw new WorkspaceHandoffRequiredError(workspaceId);
  }
  const keys: WorkspaceEpochKey[] = [];
  for (const wrap of callerWraps) {
    let opened: CryptoKey;
    try {
      opened = await openWorkspaceKeyForRecipient(identity.privateKey, wrap, {
        workspaceId,
        recipientId: identity.userId,
        keyEpoch: wrap.keyEpoch,
      });
    } catch {
      throw new WorkspaceRecipientKeyError(`The workspace key for epoch ${wrap.keyEpoch} was not wrapped for this account identity.`);
    }
    keys.push({ keyEpoch: wrap.keyEpoch, key: await exportWorkspaceKey(opened) });
  }
  const list = { currentEpoch: recipient.currentEpoch, keys };
  try {
    await cacheEpochList(workspaceId, list);
  } catch (error) {
    if (error instanceof WorkspaceRecipientKeyError) throw error;
    throw new WorkspaceRecipientKeyError(error instanceof Error ? error.message : String(error));
  }
  return list;
}

export async function refreshWorkspaceKeyring(
  serverUrl: string,
  token: string,
  workspaceId: string,
): Promise<WorkspaceEpochKeyList> {
  const refreshed = await readWorkspaceKeyring(serverUrl, token, workspaceId);
  if (refreshed === null) throw new Error("The workspace no longer has recipient key custody.");
  await persistEpochList(workspaceId, refreshed);
  return refreshed;
}

export async function recipientWrapForWorkspaceKey(
  serverUrl: string,
  token: string,
  workspaceId: string,
  workspaceKey: CryptoKey,
  keyEpoch = 0,
  recipientUserId?: string,
): Promise<{ userId: string; wrap: RecipientWorkspaceKeyWrap }> {
  const identity = await ensureAccountIdentity(serverUrl, token);
  const userId = recipientUserId ?? identity.userId;
  const publicJwk = userId === identity.userId
    ? identity.publicJwk
    : (await fetchUserPublicKey(serverUrl, token, userId)).publicJwk;
  const publicKey = await importAccountAgreementPublicKey(publicJwk);
  return {
    userId,
    wrap: await wrapWorkspaceKeyForRecipient(publicKey, workspaceKey, {
      workspaceId,
      recipientId: userId,
      keyEpoch,
    }),
  };
}

/** Mint, atomically publish, and persist the next epoch; historical keys stay available for replay. */
export async function rotateWorkspaceEpoch(
  serverUrl: string,
  token: string,
  workspaceId: string,
  currentEpoch: number,
  retainedUserIds: string[],
  removeUserIds: string[],
  historicalKeys: WorkspaceEpochKey[] = [],
): Promise<WorkspaceEpochKeyList> {
  const epoch = currentEpoch + 1;
  const workspaceKey = await generateWorkspaceKey();
  const wraps = await Promise.all(
    [...new Set(retainedUserIds)].map((userId) =>
      recipientWrapForWorkspaceKey(serverUrl, token, workspaceId, workspaceKey, epoch, userId),
    ),
  );
  await rotateWorkspaceKeyEpoch(serverUrl, token, workspaceId, {
    expectedEpoch: currentEpoch,
    newEpoch: epoch,
    wraps: wraps.map((entry) => entry.wrap),
    removeUserIds: [...new Set(removeUserIds)],
  });
  const keys: WorkspaceEpochKey[] = historicalKeys.map((entry) => ({ keyEpoch: entry.keyEpoch, key: entry.key.slice() }));
  if (keys.length === 0) {
    const existing = await getDeviceWorkspaceKeyring(workspaceId);
    for (const [keyEpoch, key] of existing.keys) {
      keys.push({ keyEpoch, key: await exportWorkspaceKey(key) });
    }
  }
  keys.push({ keyEpoch: epoch, key: await exportWorkspaceKey(workspaceKey) });
  const list = { currentEpoch: epoch, keys };
  await cacheEpochList(workspaceId, list);
  await persistEpochList(workspaceId, list);
  return list;
}

export function isWorkspaceFingerprintVerified(serverUrl: string, userId: string, fingerprint: string): boolean {
  try {
    return localStorage.getItem(`notees.sharing.verified.${serverUrl.replace(/\/$/, "")}.${userId}`) === fingerprint;
  } catch {
    return false;
  }
}

export function setWorkspaceFingerprintVerified(
  serverUrl: string,
  userId: string,
  fingerprint: string,
): void {
  localStorage.setItem(`notees.sharing.verified.${serverUrl.replace(/\/$/, "")}.${userId}`, fingerprint);
}

/**
 * Non-secure contexts (plain-http LAN access) withhold Web Crypto's `subtle`
 * surface, so any keying arm would die on a raw "cannot read properties of
 * undefined". Both keying entries assert the surface first and throw this
 * honest cause instead — the boot form and the creation surfaces surface it
 * through their existing error channels.
 */
export const SECURE_CONTEXT_KEYING_COPY =
  "This browser context has no Web Crypto — use HTTPS or localhost to key a workspace.";

/** Web Crypto's `subtle` surface exists only in secure contexts. */
function assertKeyingAvailable(): void {
  if (globalThis.crypto?.subtle === undefined) throw new Error(SECURE_CONTEXT_KEYING_COPY);
}

/**
 * The wrapped key bundle a new workspace carries, or null when the session
 * is keyless (API-key sign-in) — the caller then fires the create WITHOUT a
 * bundle and the SERVER decides: keying is mandatory (no hatch), so the
 * pinned 422 `keying_required` body (its own directional sentence) surfaces
 * through the caller's existing error channel. The client never pre-flights:
 * the refusal stays server-side, verbatim. With the master key in memory: a
 * fresh workspace key wrapped under the master — the same generate + wrap
 * `ensureWorkspaceKey` performs on its 404 arm, minus the pre-flight PUT
 * (the bundle rides the creation payload itself; the server stores it with
 * the mint). There is no 409 to adopt against: a creation either stores its
 * bundle or the workspace does not exist.
 */
export async function keyBundleForCreate(
  serverUrl?: string,
  token?: string,
): Promise<{ wrappedKey: string; workspaceKey: Uint8Array; id?: string; recipientWrap?: RecipientWorkspaceKeyWrap } | null> {
  const master = currentMasterKey();
  if (master === null) return null;
  // Minting needs Web Crypto: outside a secure context (plain-http LAN) the
  // honest no-Web-Crypto error names the cause — never a raw TypeError.
  assertKeyingAvailable();
  const workspaceKey = await generateWorkspaceKey();
  let id: string | undefined;
  let recipientWrap: RecipientWorkspaceKeyWrap | undefined;
  if (serverUrl !== undefined && token !== undefined) {
    try {
      id = uuidv7();
      const recipient = await recipientWrapForWorkspaceKey(serverUrl, token, id, workspaceKey);
      recipientWrap = recipient.wrap;
    } catch (error) {
      if (!(error instanceof AuthRequestError) || (error.status !== 404 && error.status < 500)) throw error;
      id = undefined;
    }
  }
  return {
    wrappedKey: await wrapWorkspaceKey(master.key, workspaceKey),
    workspaceKey: await exportWorkspaceKey(workspaceKey),
    ...(id !== undefined ? { id } : {}),
    ...(recipientWrap !== undefined ? { recipientWrap } : {}),
  };
}

/**
 * The workspace's raw 32-byte key: fetch + unwrap when the server holds a
 * wrapped key; generate + wrap + store when keyless (404). Concurrent calls
 * for the same workspace share one flight. A PUT rejected with 409 (first
 * write wins — a concurrent device stored its key first) re-fetches the
 * winner's key and unwraps THAT; a stored key that does not open under this
 * master is a real error state (thrown, never silently degraded).
 */
export async function ensureWorkspaceKey(
  serverUrl: string,
  token: string,
  workspaceId: string,
  master: MasterKeyHandle,
): Promise<Uint8Array> {
  const cached = workspaceKeyCache.get(workspaceId);
  if (cached !== undefined) return exportWorkspaceKey(cached);
  const shared = inFlightEnsures.get(workspaceId);
  if (shared !== undefined) return shared;
  const flight = ensureWorkspaceKeyFlight(serverUrl, token, workspaceId, master).finally(() => {
    inFlightEnsures.delete(workspaceId);
  });
  inFlightEnsures.set(workspaceId, flight);
  return flight;
}

/**
 * The READ-ONLY legacy-custody open path: fetch the wrapped key and unwrap it,
 * never generating or storing one. Resolves null when the server has no legacy
 * wrapped key so the caller can continue recipient-wrap resolution or fail
 * closed. A stored key that does not open under this master is a real error
 * state. The unwrapped key is cached for later opens and the asset path.
 */
export async function readWorkspaceKey(
  serverUrl: string,
  token: string,
  workspaceId: string,
  master: MasterKeyHandle,
): Promise<Uint8Array | null> {
  const cached = workspaceKeyCache.get(workspaceId);
  if (cached !== undefined) return exportWorkspaceKey(cached);
  const wrapped = await fetchWorkspaceKey(serverUrl, token, workspaceId);
  if (wrapped === undefined) return null;
  const workspaceKey = await unwrapOrWrongMaster(master, wrapped);
  workspaceKeyCache.set(workspaceId, workspaceKey);
  return exportWorkspaceKey(workspaceKey);
}

async function ensureWorkspaceKeyFlight(
  serverUrl: string,
  token: string,
  workspaceId: string,
  master: MasterKeyHandle,
): Promise<Uint8Array> {
  const wrapped = await fetchWorkspaceKey(serverUrl, token, workspaceId);
  let workspaceKey: CryptoKey;
  if (wrapped === undefined) {
    workspaceKey = await generateWorkspaceKey();
    try {
      await storeWorkspaceKey(
        serverUrl,
        token,
        workspaceId,
        await wrapWorkspaceKey(master.key, workspaceKey),
      );
    } catch (error) {
      // First write wins: 409 means a concurrent device stored its key
      // first — adopt the winner's key instead of splitting the workspace.
      if (error instanceof AuthRequestError && error.status === 409) {
        const winner = await fetchWorkspaceKey(serverUrl, token, workspaceId);
        if (winner === undefined) {
          throw new Error("workspace key disappeared between the 409 and the re-fetch");
        }
        workspaceKey = await unwrapOrWrongMaster(master, winner);
      } else {
        throw error;
      }
    }
  } else {
    workspaceKey = await unwrapOrWrongMaster(master, wrapped);
  }
  workspaceKeyCache.set(workspaceId, workspaceKey);
  return exportWorkspaceKey(workspaceKey);
}

async function unwrapOrWrongMaster(master: MasterKeyHandle, wrapped: string): Promise<CryptoKey> {
  try {
    return await unwrapWorkspaceKey(master.key, wrapped);
  } catch {
    throw new Error(
      "wrong master key for this workspace: the stored key was wrapped for a different account password",
    );
  }
}

/**
 * The cached raw workspace key for a workspace (the in-memory server-path
 * cache, falling back to device custody for offline/custody-restored opens),
 * or null when locked. Main-thread (the asset REST channel never enters the
 * worker, so both store modes resolve through here).
 */
export async function getCachedWorkspaceKey(workspaceId: string): Promise<Uint8Array | null> {
  const cached = workspaceKeyCache.get(workspaceId);
  if (cached !== undefined) return exportWorkspaceKey(cached);
  const deviceKey = await getDeviceWorkspaceKey(workspaceId);
  return deviceKey === null ? null : exportWorkspaceKey(deviceKey);
}

/** Resolve the exact epoch declared by a sealed asset, never substituting the newest key. */
export async function getCachedWorkspaceKeyAtEpoch(
  workspaceId: string,
  keyEpoch: number,
): Promise<Uint8Array | null> {
  if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0) return null;
  const restored = await getDeviceWorkspaceKeyring(workspaceId);
  const key = restored.keys.get(keyEpoch);
  if (key !== undefined) return exportWorkspaceKey(key);
  if (keyEpoch === 0 && restored.keys.size === 0) {
    const legacy = workspaceKeyCache.get(workspaceId);
    if (legacy !== undefined) return exportWorkspaceKey(legacy);
  }
  return null;
}

/**
 * The device-custody key of an offline-born workspace, restoring it from
 * custody or GENERATING + persisting one when custody is empty (Task 9).
 * This is CREATION-time keying — the "Work offline" workspace is born keyed —
 * not the open-time keying the no-auto-key ruling forbids. Deliberately does
 * NOT touch `workspaceKeyCache`: the cache belongs to the server read path
 * (a cached device key would suppress the first-sync wrap publish), and
 * custody itself is the offline cache. A persist failure warns and still
 * returns the session key — the content seals for this session; the next
 * open retries. Records survive session end by design (no account owns them
 * — the key protects content sealed under it); cleanup rides workspace
 * removal only (`deleteDeviceWorkspaceKey`, F1).
 */
export async function ensureOfflineWorkspaceKey(workspaceId: string): Promise<Uint8Array> {
  const existing = await getDeviceWorkspaceKey(workspaceId);
  if (existing !== null) return exportWorkspaceKey(existing);
  // Minting needs Web Crypto: outside a secure context (plain-http LAN) the
  // honest no-Web-Crypto error names the cause — never a raw TypeError.
  assertKeyingAvailable();
  const key = await generateWorkspaceKey();
  try {
    await persistDeviceWorkspaceKey(workspaceId, key);
  } catch (error) {
    console.warn(
      "[notees-web] offline workspace key not persisted — reloads will require an unlocked custody record:",
      error,
    );
  }
  return exportWorkspaceKey(key);
}

/**
 * Persist a workspace key resolved by a successful ONLINE open into device
 * custody — the outage-hole close. A later open WITHOUT server knowledge
 * (the relay unreachable, a reload whose master record is missing) restores
 * the key from custody and opens SEALED: edits made during the outage stay
 * sealed in the outbox instead of going out plaintext on recovery. The
 * threat-model line, stated plainly: the record is same-origin readable
 * (exactly like the persisted master handle and the session token), so this
 * trades "device compromise exposes the keys" for "outage edits are sealed" —
 * the same trade every offline-first E2EE client makes. The CALLER warns on
 * failure (this throws): an un-persisted key makes the next offline open fail
 * closed until custody can be resolved again.
 */
export async function persistWorkspaceKeyForDevice(
  workspaceId: string,
  rawKey: Uint8Array,
  keyEpoch = 0,
): Promise<void> {
  await persistDeviceWorkspaceKey(workspaceId, await importWorkspaceKey(rawKey), keyEpoch);
}

/** Drop the raw workspace keys (keeps the master key — a per-workspace refresh). */
export function clearWorkspaceKeys(): void {
  workspaceKeyCache.clear();
}

/** Full custody reset: master key + every raw workspace key + the persisted
 * handle. Called on sign-out (and every other session end) — the persisted
 * record is deleted too, so the next session reverts to the password. The
 * offline workspace-key records are deliberately NOT touched: they protect
 * content sealed under them and belong to the workspace, not the session
 * (see the module header). */
export function clearCryptoCustody(): Promise<void> {
  masterKeySlot = null;
  workspaceKeyCache.clear();
  accountIdentityCache.clear();
  accountIdentityFlights.clear();
  return deleteMasterKey();
}

/** Test seam: clear the in-memory slot only (simulates a reload with the
 * IndexedDB record still present). */
export function __clearMasterKeySlotForTests(): void {
  masterKeySlot = null;
  accountIdentityCache.clear();
  accountIdentityFlights.clear();
}
