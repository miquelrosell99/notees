/**
 * IndexedDB persistence for the derived account master key (owner decision
 *replacing the memory-only ruling for UX): a reload
 * within a signed-in session must NOT require re-unlocking.
 *
 * - Database `notees-custody`, object store `keys`, ONE record:
 *   `{ id: "masterKey", key?: CryptoKey, keyBytes?: Uint8Array }`.
 * - Preferred shape: the UNWRAPPED master key, which `@notees/protocol`'s
 *   `unwrapMasterKey` produces `extractable: false` BY CONSTRUCTION — the
 *   record can never yield raw bytes, and no re-import dance is needed.
 * - Fallback shape (`keyBytes`): Firefox REFUSES to structured-clone a
 *   CryptoKey into IndexedDB (DataCloneError on put — live finding,
 *), so after a failed CryptoKey put the custody module stores
 *   the raw 32-byte key instead and restore re-imports it non-extractably.
 *   Threat model: the raw bytes are same-origin readable — exactly like the
 *   session token the app already keeps in localStorage; Chromium keeps the
 *   stronger non-extractable handle.
 * - Cleared at every session end via `clearCryptoCustody` (sign-out,
 *   forget-server, API-key sign-in, rejected credential) — session end
 *   reverts to the password. `delete` drops the whole record, either shape.
 * - Failure modes (no IndexedDB, no record, corrupt read) are SILENT: the
 *   memory-only fallback and the locked banner cover them.
 *
 * A SECOND store, `workspaceKeys`, holds DEVICE-CUSTODY keys by workspace and
 * key epoch — `{ id, keyEpoch, key?: CryptoKey, keyBytes?: Uint8Array }`, same
 * preferred/fallback shapes. Two kinds of workspaces land here: (a)
 * offline-born workspaces, keyed at creation (the "Work offline" path);
 * (b) ANY workspace opened online with a resolved key — the open path
 * persists it after a successful sealed open, so a later open WITHOUT
 * server knowledge (an outage, a reload whose master record is gone)
 * restores the key from custody and opens SEALED instead of keyless (the
 * outage-hole close; the resolver itself never writes here — persistence
 * is the open's job). These records are NOT session state: each key
 * protects content sealed under it (wire/outbox envelopes), so session
 * end (sign-out) must NOT
 * delete them — a fresh key would orphan that content (data-availability
 * ruling). They must not leak forever either, though: workspace removal
 * deletes the workspace's record (`deleteDeviceWorkspaceKey`, F1), and a
 * workspace re-created after the removal mints a FRESH key. See
 * `getDeviceWorkspaceKey`/`persistDeviceWorkspaceKey` below.
 *
 * The storage is behind a narrow interface so tests inject an in-memory fake
 * (`fake-indexeddb` is not a devDep). The seam stores and returns the RAW
 * RECORD (shape-agnostic) so the module-level functions own the key↔bytes
 * logic and tests exercise it through the fake.
 */

import { exportWorkspaceKey } from "@notees/protocol";

export interface MasterKeyRecord {
  key?: CryptoKey;
  keyBytes?: Uint8Array;
  /**
   * The master key's public fingerprint (masterKeyFp — a non-secret HMAC
   * tag), persisted alongside the key so a reload can answer key-continuity
   * questions without exporting the non-extractable handle. Records written
   * before this field existed simply lack it — the next password derive
   * re-pins (records are rewrite-on-derive).
   */
  fp?: string;
}

export interface MasterKeyStore {
  /**
   * Put the record (either shape). Rejects when IndexedDB is missing or the
   * put fails — including the Firefox CryptoKey structured-clone refusal,
   * which is the custody module's cue to fall back to `keyBytes`.
   */
  store(record: MasterKeyRecord): Promise<void>;
  /** The raw record (id-stamped), or null when absent/unavailable. Never rejects. */
  load(): Promise<unknown>;
  /** Delete the record. Never rejects. */
  delete(): Promise<void>;
}

const DB_NAME = "notees-custody";
const STORE_NAME = "keys";
const WORKSPACE_STORE_NAME = "workspaceKeys";
/** Version 3 keeps the existing stores and adds epoch-keyed record ids. */
const DB_VERSION = 3;
const RECORD_ID = "masterKey";

function openCustodyDb(): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore(STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(WORKSPACE_STORE_NAME)) {
          request.result.createObjectStore(WORKSPACE_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

class IdbMasterKeyStore implements MasterKeyStore {
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  private open(): Promise<IDBDatabase | null> {
    this.dbPromise ??= openCustodyDb();
    return this.dbPromise;
  }

  async store(record: MasterKeyRecord): Promise<void> {
    const db = await this.open();
    if (db === null) throw new Error("IndexedDB unavailable");
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      // The explicit key is required: Firefox rejects a keyless put on an
      // out-of-line store ("Data provided to an operation does not meet
      // requirements") where Chromium auto-generates one.
      tx.objectStore(STORE_NAME).put({ id: RECORD_ID, ...record }, RECORD_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("custody store failed"));
      tx.onabort = () => reject(tx.error ?? new Error("custody store aborted"));
    });
  }

  async load(): Promise<unknown> {
    const db = await this.open();
    if (db === null) return null;
    return new Promise<unknown>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const request = tx.objectStore(STORE_NAME).get(RECORD_ID);
        request.onsuccess = () => {
          const record = request.result as { id?: unknown } | undefined;
          resolve(record !== undefined && record !== null && record.id === RECORD_ID ? record : null);
        };
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async delete(): Promise<void> {
    const db = await this.open();
    if (db === null) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(RECORD_ID);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

let injected: MasterKeyStore | null | undefined;

function resolveStore(): MasterKeyStore | null {
  if (injected !== undefined) return injected;
  return typeof indexedDB !== "undefined" ? new IdbMasterKeyStore() : null;
}

/** Test seam: inject a fake store (null = force the no-IDB fallback, undefined = reset). */
export function setMasterKeyStoreForTests(store: MasterKeyStore | null | undefined): void {
  injected = store;
}

async function storeRecord(record: MasterKeyRecord): Promise<void> {
  const store = resolveStore();
  if (store === null) throw new Error("IndexedDB unavailable");
  await store.store(record);
}

/** Persist the (non-extractable) handle — the preferred shape. Rejects on failure (incl. the Firefox CryptoKey clone refusal). `fp` rides along for key continuity. */
export async function storeMasterKey(key: CryptoKey, fp?: string): Promise<void> {
  await storeRecord({ key, ...(fp !== undefined ? { fp } : {}) });
}

/** Persist the raw-bytes fallback shape (Firefox). Rejects on failure. */
export async function storeMasterKeyBytes(keyBytes: Uint8Array, fp?: string): Promise<void> {
  await storeRecord({ keyBytes, ...(fp !== undefined ? { fp } : {}) });
}

/** Load the persisted handle, or null (absent / unavailable / corrupt). Never rejects. */
export async function loadMasterKey(): Promise<CryptoKey | null> {
  const record = await loadMasterKeyRecord();
  return record?.key ?? null;
}

/**
 * The persisted handle AND its fingerprint, or null (absent / unavailable /
 * corrupt). Records from before the fp field carry `fp: null` — key
 * continuity skips them until the next derive re-pins. Never rejects.
 */
export async function loadMasterKeyRecord(): Promise<{ key: CryptoKey; fp: string | null } | null> {
  try {
    const store = resolveStore();
    if (store === null) return null;
    const raw = await store.load();
    if (raw === null || typeof raw !== "object") return null;
    const record = raw as MasterKeyRecord;
    const fp = typeof record.fp === "string" ? record.fp : null;
    if (record.key instanceof CryptoKey) return { key: record.key, fp };
    if (record.keyBytes instanceof Uint8Array) {
      // Firefox fallback record: re-import non-extractable with the master's
      // usages (parity with protocol's unwrapMasterKey).
      const key = await globalThis.crypto.subtle.importKey(
        "raw",
        record.keyBytes as BufferSource,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
      );
      return { key, fp };
    }
    return null;
  } catch {
    return null;
  }
}

/** Delete the persisted record. Never rejects. */
export async function deleteMasterKey(): Promise<void> {
  try {
    const store = resolveStore();
    if (store !== null) await store.delete();
  } catch {
    // Deletion is best-effort by design.
  }
}

// --- device workspace-key custody (Task 9; generalized to every workspace) -------------
//
// The `workspaceKeys` store holds device-custody keys by workspace and epoch
// (`{ id, keyEpoch, key?|keyBytes? }` — the identical Chromium-handle / Firefox-bytes
// shapes). Offline-born workspaces land here at creation ("Work offline" is
// born keyed); EVERY workspace opened online with a resolved key lands here
// too — the open path persists it (see `persistWorkspaceKeyForDevice` in
// crypto-custody) so a later open WITHOUT server knowledge (an outage, a
// reload whose master record is missing) restores the key and opens SEALED
// instead of keyless. Unlike the master record these SURVIVE session end:
// sign-out must not orphan the sealed content (the T9 data-availability
// ruling — the key protects wire/outbox envelopes sealed under it). F1 adds
// the cleanup seam the other way: workspace removal deletes the one record,
// so a custody record never outlives its workspace; a re-create mints a
// fresh key.

export interface WorkspaceKeyRecord {
  keyEpoch?: number;
  key?: CryptoKey;
  keyBytes?: Uint8Array;
}

export interface WorkspaceKeyStore {
  /** Put the record under its workspace/epoch id. Rejects on failure (incl. the Firefox CryptoKey clone refusal). */
  store(id: string, record: WorkspaceKeyRecord): Promise<void>;
  /** The raw record (id-stamped), or null when absent/unavailable. Never rejects. */
  load(id: string): Promise<unknown>;
  loadAll?(): Promise<unknown[]>;
  /** Delete the record. Never rejects. */
  delete(id: string): Promise<void>;
  deleteAll?(workspaceId: string): Promise<void>;
}

function workspaceKeyRecordId(workspaceId: string, keyEpoch: number): string {
  return keyEpoch === 0 ? workspaceId : `${workspaceId}:epoch:${keyEpoch}`;
}

class IdbWorkspaceKeyStore implements WorkspaceKeyStore {
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  private open(): Promise<IDBDatabase | null> {
    this.dbPromise ??= openCustodyDb();
    return this.dbPromise;
  }

  async store(id: string, record: WorkspaceKeyRecord): Promise<void> {
    const db = await this.open();
    if (db === null) throw new Error("IndexedDB unavailable");
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(WORKSPACE_STORE_NAME, "readwrite");
      // The explicit key is required: Firefox rejects a keyless put on an
      // out-of-line store, same as the master record above.
      tx.objectStore(WORKSPACE_STORE_NAME).put({ id, ...record }, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("custody store failed"));
      tx.onabort = () => reject(tx.error ?? new Error("custody store aborted"));
    });
  }

  async load(id: string): Promise<unknown> {
    const db = await this.open();
    if (db === null) return null;
    return new Promise<unknown>((resolve) => {
      try {
        const tx = db.transaction(WORKSPACE_STORE_NAME, "readonly");
        const request = tx.objectStore(WORKSPACE_STORE_NAME).get(id);
        request.onsuccess = () => {
          const record = request.result as { id?: unknown } | undefined;
          resolve(record !== undefined && record !== null && record.id === id ? record : null);
        };
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async loadAll(): Promise<unknown[]> {
    const db = await this.open();
    if (db === null) return [];
    return new Promise<unknown[]>((resolve) => {
      try {
        const tx = db.transaction(WORKSPACE_STORE_NAME, "readonly");
        const request = tx.objectStore(WORKSPACE_STORE_NAME).getAll();
        request.onsuccess = () => resolve(request.result as unknown[]);
        request.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }

  async deleteAll(workspaceId: string): Promise<void> {
    const records = await this.loadAll();
    await Promise.all(records.map((record) => {
      const id = (record as { id?: unknown }).id;
      if (typeof id === "string" && (id === workspaceId || id.startsWith(`${workspaceId}:epoch:`))) {
        return this.delete(id);
      }
      return Promise.resolve();
    }));
  }

  async delete(id: string): Promise<void> {
    const db = await this.open();
    if (db === null) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(WORKSPACE_STORE_NAME, "readwrite");
        tx.objectStore(WORKSPACE_STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

let injectedWorkspaceStore: WorkspaceKeyStore | null | undefined;

function resolveWorkspaceStore(): WorkspaceKeyStore | null {
  if (injectedWorkspaceStore !== undefined) return injectedWorkspaceStore;
  return typeof indexedDB !== "undefined" ? new IdbWorkspaceKeyStore() : null;
}

/** Test seam: inject a fake workspace-key store (null = force the no-IDB fallback, undefined = reset). */
export function setWorkspaceKeyStoreForTests(store: WorkspaceKeyStore | null | undefined): void {
  injectedWorkspaceStore = store;
}

/**
 * Persist a device-custody workspace key (offline-born at creation, or any
 * key resolved by a successful online open). Tries the CryptoKey handle
 * first; on the Firefox structured-clone refusal falls back to the raw-bytes
 * record (the workspace key is extractable by construction, so the bytes are
 * always obtainable). Rejects only when BOTH shapes fail.
 */
export async function persistDeviceWorkspaceKey(workspaceId: string, key: CryptoKey, keyEpoch = 0): Promise<void> {
  if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0) throw new Error(`Invalid workspace key epoch: ${keyEpoch}`);
  const store = resolveWorkspaceStore();
  if (store === null) throw new Error("IndexedDB unavailable");
  const id = workspaceKeyRecordId(workspaceId, keyEpoch);
  try {
    await store.store(id, { keyEpoch, key });
  } catch {
    await store.store(id, { keyEpoch, keyBytes: await exportWorkspaceKey(key) });
  }
}

/**
 * The persisted device-custody key for a workspace, or null (absent /
 * unavailable / corrupt). The bytes fallback re-imports EXTRACTABLE with the
 * workspace-key usages: the restored handle must both seal content and be
 * exportable/wrappable (the wrap publish and the engine init both ride it).
 * Never rejects.
 */
export async function getDeviceWorkspaceKey(workspaceId: string, keyEpoch = 0): Promise<CryptoKey | null> {
  try {
    const store = resolveWorkspaceStore();
    if (store === null) return null;
    const raw = await store.load(workspaceKeyRecordId(workspaceId, keyEpoch));
    if (raw === null || typeof raw !== "object") return null;
    const record = raw as WorkspaceKeyRecord;
    if (record.key instanceof CryptoKey) return record.key;
    if (record.keyBytes instanceof Uint8Array) {
      return await globalThis.crypto.subtle.importKey(
        "raw",
        record.keyBytes as BufferSource,
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"],
      );
    }
    return null;
  } catch {
    return null;
  }
}

export interface DeviceWorkspaceKeyring {
  currentEpoch: number;
  keys: Map<number, CryptoKey>;
}

export async function getDeviceWorkspaceKeyring(workspaceId: string): Promise<DeviceWorkspaceKeyring> {
  const store = resolveWorkspaceStore();
  const keys = new Map<number, CryptoKey>();
  if (store === null) return { currentEpoch: 0, keys };
  const records = store.loadAll !== undefined
    ? await store.loadAll()
    : [await store.load(workspaceId)];
  let currentEpoch = 0;
  for (const raw of records) {
    if (raw === null || typeof raw !== "object") continue;
    const record = raw as WorkspaceKeyRecord & { id?: unknown };
    const id = record.id;
    if (typeof id === "string" && id !== workspaceId && !id.startsWith(`${workspaceId}:epoch:`)) continue;
    const keyEpoch = record.keyEpoch ?? 0;
    if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0) continue;
    const key = await getDeviceWorkspaceKey(workspaceId, keyEpoch);
    if (key !== null) {
      keys.set(keyEpoch, key);
      currentEpoch = Math.max(currentEpoch, keyEpoch);
    }
  }
  return { currentEpoch, keys };
}

/**
 * Delete one workspace's custody record (workspace delete/forget). Missing
 * records are fine — resolves silently. Never rejects.
 */
export async function deleteDeviceWorkspaceKey(workspaceId: string): Promise<void> {
  try {
    const store = resolveWorkspaceStore();
    if (store !== null) {
      if (store.deleteAll !== undefined) await store.deleteAll(workspaceId);
      else await store.delete(workspaceId);
    }
  } catch {
    // Deletion is best-effort by design.
  }
}
