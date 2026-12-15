/**
 * Crypto custody — client-side key custody for the E2EE boundary.
 *
 * The account master key lives in a module-level single slot (one account
 * per session), unwrapped from the login response's kdf record at auth time
 * and persisted (non-extractable handle / Firefox raw-bytes fallback) so a
 * reload within the signed-in session doesn't re-ask the password. Raw
 * workspace keys live in this module's in-memory cache during the session
 * (never localStorage — Review Focus 4) and are cleared on sign-out. On top
 * of that, the DEVICE-CUSTODY store (`master-key-storage.ts`) holds one key
 * per workspace — offline-born keys from creation, and ANY key resolved by
 * a successful online open (`persistWorkspaceKeyForDevice`, called from the
 * open path) — so a later open WITHOUT server knowledge (an outage, a
 * reload whose master record is missing) restores the key and opens SEALED
 * instead of keyless: edits made offline stay sealed in the outbox rather
 * than going out plaintext on recovery (the outage-hole close). Custody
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
  b64uDecode,
  b64uEncode,
  deriveSubtreeWriteToken,
  exportWorkspaceKey,
  generateKeyDistributionKeypair,
  generateSubtreeKeyBytes,
  generateWorkspaceKey,
  importWorkspaceKey,
  masterKeyFp,
  openSealedKey,
  sealKeyForPublicKey,
  SEALED_KEY_RAW_BYTES,
  subtreeKeyIdOf,
  unwrapMasterKeyWithBytes,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
  writeCapabilityHashOf,
  type KdfRecord,
} from "@notees/protocol";
import type { SerializedWorkspaceKeyring } from "@notees/sync";
import { uuidv7 } from "uuidv7";

import {
  fetchAccountKeypair,
  fetchWorkspaceKey,
  fetchWorkspaceKeyring,
  listSubtreeKeys,
  listWorkspaceMembers,
  putSubtreeKey,
  storeAccountKeypair,
  storeWorkspaceKey,
  AuthRequestError,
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
import type { WorkspaceEpochKeyList } from "./workspace-client/types.js";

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
/** Raw 32-byte X25519 account seed, in memory only, bound to the master key's fingerprint. */
let accountSeedSlot: { masterFp: string | null; seed: Uint8Array } | null = null;
/** Raw workspace keys, in memory only, keyed by workspace id. */
const workspaceKeyCache = new Map<string, CryptoKey>();
/** Last resolved keyring per workspace (in memory only; never persisted). */
const workspaceKeyringCache = new Map<string, SerializedWorkspaceKeyring>();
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
  accountSeedSlot = null;
  workspaceKeyCache.clear();
  workspaceKeyringCache.clear();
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
    accountSeedSlot = null;
    workspaceKeyCache.clear();
    workspaceKeyringCache.clear();
    return true;
  } catch {
    return false;
  }
}

/** The session's master key, or null when the session is keyless (API-key sign-in). */
export function currentMasterKey(): MasterKeyHandle | null {
  return masterKeySlot;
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
): Promise<{ wrappedKey: string; workspaceKey: Uint8Array; id?: string } | null> {
  const master = currentMasterKey();
  if (master === null) return null;
  // Minting needs Web Crypto: outside a secure context (plain-http LAN) the
  // honest no-Web-Crypto error names the cause — never a raw TypeError.
  assertKeyingAvailable();
  const workspaceKey = await generateWorkspaceKey();
  const workspaceKeyBytes = await exportWorkspaceKey(workspaceKey);
  return {
    wrappedKey: await wrapWorkspaceKey(master.key, workspaceKey),
    workspaceKey: workspaceKeyBytes,
    ...(serverUrl !== undefined && token !== undefined ? { id: uuidv7() } : {}),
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
 * The READ-ONLY open path (keying is deliberate): fetch the wrapped key and
 * unwrap it — NEVER generate or store one. Resolves null when the server
 * holds no wrapped key (404): the workspace is plaintext and stays plaintext
 * until the user keys it (creation carries the bundle; the banner action
 * calls `ensureWorkspaceKey`). A stored key that does not open under this
 * master is a real error state (thrown, never silently degraded). Caches the
 * unwrapped key like `ensureWorkspaceKey`, so later opens and the asset path
 * reuse it without another GET.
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
  const inMemory = workspaceKeyringCache.get(workspaceId)?.epochs.find((entry) => entry.epoch === keyEpoch);
  if (inMemory !== undefined) return inMemory.key;
  const deviceKey = await getDeviceWorkspaceKey(workspaceId, keyEpoch);
  return deviceKey === null ? null : exportWorkspaceKey(deviceKey);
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
      "[notees-web] offline workspace key not persisted — reloads will open this workspace keyless:",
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
 * failure (this throws): an un-persisted key degrades to today's keyless
 * outage fallback, never the open.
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
  accountSeedSlot = null;
  workspaceKeyCache.clear();
  workspaceKeyringCache.clear();
  return deleteMasterKey();
}

/** Test seam: clear the in-memory slot only (simulates a reload with the
 * IndexedDB record still present). */
export function __clearMasterKeySlotForTests(): void {
  masterKeySlot = null;
  accountSeedSlot = null;
}

// --- account X25519 key-distribution keypair + multi-epoch workspace keyring ----

/** Fire-and-forget X25519 keypair publication after password unlock. */
export function publishAccountIdentityAfterUnlock(serverUrl: string, token: string, _userId: string): void {
  const master = currentMasterKey();
  if (master === null) return;
  void ensureAccountPrivateSeed(serverUrl, token, master).catch((error: unknown) => {
    console.warn(
      "[notees-web] account encryption keypair is not published yet; sharing will retry on open:",
      error instanceof Error ? error.message : String(error),
    );
  });
}

/**
 * READ-ONLY account keypair fetch (the workspace-open path): unwraps the
 * stored X25519 seed under the master key, or returns null on 404 — never
 * mints or PUTs a keypair during an open.
 */
export async function readAccountPrivateSeed(
  serverUrl: string,
  token: string,
  master: MasterKeyHandle,
): Promise<Uint8Array | null> {
  if (accountSeedSlot !== null && accountSeedSlot.masterFp === master.fp) {
    return accountSeedSlot.seed;
  }
  const existing = await fetchAccountKeypair(serverUrl, token);
  if (existing === undefined) return null;
  const seed = await exportWorkspaceKey(await unwrapOrWrongMaster(master, existing.wrappedPrivateKey));
  accountSeedSlot = { masterFp: master.fp, seed };
  return seed;
}

/**
 * Deliberate key-management actions (rotate, invite, publish): the account's
 * raw 32-byte X25519 private seed, minted + wrapped + stored on first use
 * (first write wins; a concurrent 409 adopts the winner's keypair). Memory-
 * only for the session, bound to the master key's fingerprint.
 */
export async function ensureAccountPrivateSeed(
  serverUrl: string,
  token: string,
  master: MasterKeyHandle,
): Promise<Uint8Array> {
  assertKeyingAvailable();
  if (accountSeedSlot !== null && accountSeedSlot.masterFp === master.fp) {
    return accountSeedSlot.seed;
  }
  const existing = await fetchAccountKeypair(serverUrl, token);
  if (existing !== undefined) {
    const seed = await exportWorkspaceKey(await unwrapOrWrongMaster(master, existing.wrappedPrivateKey));
    accountSeedSlot = { masterFp: master.fp, seed };
    return seed;
  }
  const pair = await generateKeyDistributionKeypair();
  try {
    await storeAccountKeypair(serverUrl, token, {
      publicKey: b64uEncode(pair.publicKey),
      wrappedPrivateKey: await wrapWorkspaceKey(master.key, await importWorkspaceKey(pair.privateKey)),
    });
    accountSeedSlot = { masterFp: master.fp, seed: pair.privateKey };
    return pair.privateKey;
  } catch (error) {
    if (error instanceof AuthRequestError && error.status === 409) {
      const winner = await fetchAccountKeypair(serverUrl, token);
      if (winner === undefined) throw new Error("account keypair disappeared after a 409 conflict");
      const seed = await exportWorkspaceKey(await unwrapOrWrongMaster(master, winner.wrappedPrivateKey));
      accountSeedSlot = { masterFp: master.fp, seed };
      return seed;
    }
    throw error;
  }
}

/**
 * Resolve every epoch wrap this member holds (`GET /workspaces/:id/keys`):
 * 92-byte wraps open with the account X25519 seed, 60-byte wraps with the
 * master key. Falls back to the single-key `/key` route (epoch 0) when the
 * workspace predates per-member keyring rows. Returns null on a 404.
 */
export async function readWorkspaceKeyring(
  serverUrl: string,
  token: string,
  workspaceId: string,
  master: MasterKeyHandle,
): Promise<SerializedWorkspaceKeyring | null> {
  let seed: Uint8Array | null = null;
  try {
    seed = await readAccountPrivateSeed(serverUrl, token, master);
  } catch (error) {
    // Master-wrapped (60-byte) epoch keys still open without the X25519 seed;
    // only a 92-byte sealed wrap below fails loud when the seed is missing.
    console.warn(
      "[notees-web] account keypair unavailable; trying master-wrapped workspace keys:",
      error instanceof Error ? error.message : String(error),
    );
  }
  const wire = await fetchWorkspaceKeyring(serverUrl, token, workspaceId);
  if (wire !== undefined && wire.keys.length > 0) {
    const epochs: Array<{ epoch: number; key: Uint8Array }> = [];
    for (const row of wire.keys) {
      const raw = b64uDecode(row.wrappedKey);
      const key =
        raw.length === SEALED_KEY_RAW_BYTES
          ? await (async () => {
              if (seed === null) throw new Error("sealed workspace key requires the account keypair");
              return importWorkspaceKey(await openSealedKey(seed, row.wrappedKey));
            })()
          : await unwrapOrWrongMaster(master, row.wrappedKey);
      epochs.push({ epoch: row.epoch, key: await exportWorkspaceKey(key) });
    }
    epochs.sort((a, b) => a.epoch - b.epoch);
    const active = epochs.find((entry) => entry.epoch === wire.activeEpoch) ?? epochs[epochs.length - 1]!;
    workspaceKeyCache.set(workspaceId, await importWorkspaceKey(active.key));
    const subtree = seed !== null ? await readSubtreeWraps(serverUrl, token, workspaceId, seed) : {};
    const resolved: SerializedWorkspaceKeyring = {
      activeEpoch: wire.activeEpoch,
      epochs,
      ...subtree,
      ...(workspaceKeyringCache.get(workspaceId)?.paddingBucket !== undefined
        ? { paddingBucket: workspaceKeyringCache.get(workspaceId)!.paddingBucket }
        : {}),
    };
    workspaceKeyringCache.set(workspaceId, resolved);
    return resolved;
  }
  const single = await readWorkspaceKey(serverUrl, token, workspaceId, master);
  if (single === null) return null;
  const resolved: SerializedWorkspaceKeyring = {
    activeEpoch: 0,
    epochs: [{ epoch: 0, key: single }],
    ...(workspaceKeyringCache.get(workspaceId)?.paddingBucket !== undefined
      ? { paddingBucket: workspaceKeyringCache.get(workspaceId)!.paddingBucket }
      : {}),
  };
  workspaceKeyringCache.set(workspaceId, resolved);
  return resolved;
}

/** Epoch-list view of the v4 keyring for shared-space asset re-encryption; persists every epoch to device custody. */
export async function readWorkspaceEpochKeyList(
  serverUrl: string,
  token: string,
  workspaceId: string,
): Promise<WorkspaceEpochKeyList | null> {
  const master = currentMasterKey();
  if (master === null) return null;
  const keyring = await readWorkspaceKeyring(serverUrl, token, workspaceId, master);
  if (keyring === null) return null;
  for (const entry of keyring.epochs) {
    await persistDeviceWorkspaceKey(workspaceId, await importWorkspaceKey(entry.key), entry.epoch);
  }
  return {
    currentEpoch: keyring.activeEpoch,
    keys: keyring.epochs.map((entry) => ({ keyEpoch: entry.epoch, key: entry.key })),
  };
}

/**
 * Mint K_{n+1} and wrap it for every remaining workspace member: self via
 * the account master key, every other member via their published X25519
 * public key. Fails loud before any server write when a member has no
 * keypair yet.
 */
export async function prepareWorkspaceKeyRotation(
  serverUrl: string,
  token: string,
  workspaceId: string,
  master: MasterKeyHandle,
  selfUserId: string,
  options: { removeUserId?: string } = {},
): Promise<{
  newEpoch: number;
  newKeyBytes: Uint8Array;
  wraps: Array<{ userId: string; wrappedKey: string }>;
}> {
  assertKeyingAvailable();
  await ensureAccountPrivateSeed(serverUrl, token, master);
  const { activeEpoch, members } = await listWorkspaceMembers(serverUrl, token, workspaceId);
  const remaining = members.filter((member) => member.userId !== options.removeUserId);
  const newKey = await generateWorkspaceKey();
  const newKeyBytes = await exportWorkspaceKey(newKey);
  const wraps: Array<{ userId: string; wrappedKey: string }> = [];
  for (const member of remaining) {
    if (member.userId === selfUserId) {
      wraps.push({ userId: member.userId, wrappedKey: await wrapWorkspaceKey(master.key, newKey) });
    } else if (member.keyPublic !== null) {
      wraps.push({
        userId: member.userId,
        wrappedKey: await sealKeyForPublicKey(b64uDecode(member.keyPublic), newKeyBytes),
      });
    } else {
      throw new Error(
        `${member.email} has not signed in with a key-capable client yet — cannot rotate until they do`,
      );
    }
  }
  return { newEpoch: activeEpoch + 1, newKeyBytes, wraps };
}

/** Cache a freshly rotated active key in memory + device custody (called after the server accepts the rotation). */
export async function adoptRotatedWorkspaceKey(
  workspaceId: string,
  keyring: SerializedWorkspaceKeyring,
): Promise<void> {
  const active = keyring.epochs.find((entry) => entry.epoch === keyring.activeEpoch);
  if (active === undefined) throw new Error("rotated keyring is missing its active epoch");
  workspaceKeyCache.set(workspaceId, await importWorkspaceKey(active.key));
  workspaceKeyringCache.set(workspaceId, keyring);
}

/** The last resolved keyring for a workspace (in memory only), or null. */
export function getWorkspaceKeyring(workspaceId: string): SerializedWorkspaceKeyring | null {
  return workspaceKeyringCache.get(workspaceId) ?? null;
}

async function readSubtreeWraps(
  serverUrl: string,
  token: string,
  workspaceId: string,
  seed: Uint8Array,
): Promise<Pick<SerializedWorkspaceKeyring, "subtreeKeys" | "writeCapabilities">> {
  try {
    const { keys } = await listSubtreeKeys(serverUrl, token, workspaceId);
    const subtreeKeys: Array<{ keyId: string; key: Uint8Array }> = [];
    const writeCapabilities: Array<{ keyId: string; token: string }> = [];
    for (const row of keys) {
      const raw = await openSealedKey(seed, row.wrappedKey);
      subtreeKeys.push({ keyId: row.keyId, key: raw });
      if (row.canWrite) {
        writeCapabilities.push({ keyId: row.keyId, token: b64uEncode(deriveSubtreeWriteToken(raw)) });
      }
    }
    return { subtreeKeys, writeCapabilities };
  } catch (error) {
    console.warn(
      "[notees-web] subtree key wraps unavailable:",
      error instanceof Error ? error.message : String(error),
    );
    return {};
  }
}

/**
 * Ensure a subtree capability key exists for `rootNodeId`, sealed to every
 * current workspace member (self via X25519 too, so every peer derives the
 * same write token from the key). Returns the raw 32-byte subtree key + its
 * public keyId. Fails loud if any member lacks an X25519 keypair.
 */
export async function ensureSubtreeKeyForRoot(
  serverUrl: string,
  token: string,
  workspaceId: string,
  master: MasterKeyHandle,
  rootNodeId: string,
  options: { role?: "read" | "edit"; extraGranteeUserIds?: string[] } = {},
): Promise<{ keyId: string; subtreeKeyBytes: Uint8Array }> {
  const seed = await ensureAccountPrivateSeed(serverUrl, token, master);
  const existingKeyring = getWorkspaceKeyring(workspaceId);
  const { keys } = await listSubtreeKeys(serverUrl, token, workspaceId);
  const existing = keys.find((row) => row.rootNodeId === rootNodeId);
  if (existing !== undefined) {
    const cached = existingKeyring?.subtreeKeys?.find((entry) => entry.keyId === existing.keyId);
    const raw = cached !== undefined ? cached.key : await openSealedKey(seed, existing.wrappedKey);
    if (
      existing.canWrite &&
      existingKeyring !== null &&
      !(existingKeyring.writeCapabilities ?? []).some((entry) => entry.keyId === existing.keyId)
    ) {
      workspaceKeyringCache.set(workspaceId, {
        ...existingKeyring,
        writeCapabilities: [
          ...(existingKeyring.writeCapabilities ?? []),
          { keyId: existing.keyId, token: b64uEncode(deriveSubtreeWriteToken(raw)) },
        ],
      });
    }
    return { keyId: existing.keyId, subtreeKeyBytes: raw };
  }
  const { members } = await listWorkspaceMembers(serverUrl, token, workspaceId);
  const subtreeKeyBytes = generateSubtreeKeyBytes();
  const keyId = subtreeKeyIdOf(subtreeKeyBytes);
  const writeTokenHash = writeCapabilityHashOf(deriveSubtreeWriteToken(subtreeKeyBytes));
  const role = options.role ?? "edit";
  const wraps = await Promise.all(
    members.map(async (member) => {
      if (member.keyPublic === null) {
        throw new Error(`${member.email} has not signed in with a key-capable client yet — cannot seal subtree key`);
      }
      return {
        userId: member.userId,
        wrappedKey: await sealKeyForPublicKey(b64uDecode(member.keyPublic), subtreeKeyBytes),
        role,
        ...(role === "edit" ? { writeTokenHash } : {}),
      };
    }),
  );
  await putSubtreeKey(serverUrl, token, workspaceId, keyId, { rootNodeId, wraps });
  const keyring = getWorkspaceKeyring(workspaceId);
  if (keyring !== null) {
    const subtreeKeys = [...(keyring.subtreeKeys ?? []).filter((e) => e.keyId !== keyId), { keyId, key: subtreeKeyBytes }];
    const writeCapabilities = [
      ...(keyring.writeCapabilities ?? []).filter((e) => e.keyId !== keyId),
      ...(role === "edit" ? [{ keyId, token: b64uEncode(deriveSubtreeWriteToken(subtreeKeyBytes)) }] : []),
    ];
    workspaceKeyringCache.set(workspaceId, { ...keyring, subtreeKeys, writeCapabilities });
  }
  return { keyId, subtreeKeyBytes };
}

/** Set the size-bucket padding multiple (0 = off) on the cached keyring and return the updated copy. */
export function setWorkspacePaddingBucket(
  workspaceId: string,
  paddingBucket: number,
): SerializedWorkspaceKeyring | null {
  const current = workspaceKeyringCache.get(workspaceId);
  if (current === undefined) return null;
  const next: SerializedWorkspaceKeyring = { ...current, paddingBucket };
  workspaceKeyringCache.set(workspaceId, next);
  return next;
}
