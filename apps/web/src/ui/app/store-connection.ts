/**
 * store-connection — the framework-free connection core.
 *
 * The body of the App's connect path minus React state: server/workspace
 * persistence, the WorkerClient-vs-WorkspaceClient decision by store mode,
 * the local-first bootstrapWorkspace swallow, credential persistence
 * decisions, the boot-path keep/rewrite, and the offline-registry write.
 * The caller (useWorkspaceConnection) applies the outcome to React state
 * and owns the realtime start + teardown.
 */

import sqlWasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import sqliteWasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";

import { exportWorkspaceKey, wrapWorkspaceKey } from "@notees/protocol";
import type { SerializedWorkspaceKeyring } from "@notees/sync";

import { WorkspaceClient } from "@/core/workspace-client/index.js";
import {
  clearWorkspaceKeys,
  currentMasterKey,
  persistWorkspaceKeyForDevice,
  readWorkspaceKeyring,
} from "@/core/crypto-custody.js";
import { AuthRequestError, createWorkspace, fetchWorkspaceKey, fetchWorkspaceKeyring, listWorkspaces, storeWorkspaceKey, type WorkspaceEntry } from "@/core/auth-api.js";
import { getDeviceWorkspaceKey, getDeviceWorkspaceKeyring } from "@/core/master-key-storage.js";
import { WorkerClient } from "@/core/worker-client.js";
import { createSyncActivityLog } from "@/core/sync-activity-log.js";
import { opfsStore } from "@/worker/opfs.js";
import { configureEditLeases } from "@/core/edit-leases.js";
import { markLocalWorkspaceCopy } from "@/core/workspace-registry.js";
import { configureLinkVisits } from "@/core/link-visits.js";
import { resumeSharedSpaceMirrors } from "@/core/shared-space-runtime.js";
import { localStoreHasContent } from "./local-store-content.js";
import { reconcileWorkspaceSeeds } from "../../features/classview/seedSweep.js";
import { readDeviceSetting, workspacePaddingSettingKey } from "../../features/settings/deviceSettings.js";
import { settingsSectionFromPath } from "../../features/settings/SettingsPage.js";
import { navFromPath } from "./routing.js";
import { STORAGE_KEYS, clearStored, getDeviceId, readStored, writeStored } from "./storage.js";
import { detectStoreMode, type StoreMode } from "./storeMode.js";
import type { AnyClient } from "./clients.js";

export type CredentialType = "session" | "apikey";

export interface ConnectOptions {
  isOffline: boolean;
  credentialType: CredentialType;
  label?: string;
  /**
   * Engine sync-phase messages during the open ("Fetching latest snapshot…",
   * "Catching up… N operations", "Synced") — the connecting screen renders
   * them as progress.
   */
  onSyncPhase?: ((phase: string, message: string) => void) | undefined;
  /**
   * Engine catch-up progress ({applied, total} per page) — the connecting
   * screen renders it as a progress bar + percentage.
   */
  onSyncProgress?: ((applied: number, total: number) => void) | undefined;
}

/** What the caller applies to React state once the store has opened. */
export interface ConnectOutcome {
  client: AnyClient;
  mode: StoreMode;
  /** True when the live credential is a session (API-key management needs one). */
  sessionSignedIn: boolean;
  workspaceName: string;
}

/**
 * Fail-loud open refusal: the workspace is encrypted and this session holds
 * no master key. Thrown BEFORE any client is created or storage is written —
 * a keyed workspace never opens keyless. The caller surfaces the unlock
 * re-prompt (re-login re-derives the master key, then re-opens).
 */
export class EncryptedWorkspaceLockedError extends Error {
  constructor(readonly workspaceId: string) {
    super("This workspace is encrypted — enter your password to open it.");
    this.name = "EncryptedWorkspaceLockedError";
  }
}

/**
 * Fail-loud open refusal: the workspace carries NO wrapped key (positive
 * knowledge — the key route answered 404, or an API-key session's listing row
 * reports `encrypted: false`) and Notees no longer opens unencrypted
 * workspaces. Thrown BEFORE any client is created or storage is written; the
 * caller surfaces the blocking key-this-workspace prompt (a password session
 * keys it and re-opens; an API-key session gets the sign-in direction). The
 * only alternatives are keying it or switching workspaces — there is no
 * plaintext open. Self-contained like `AdoptionOfferError`: carries
 * everything the prompt + reconnect need.
 */
export class PlaintextWorkspaceRefusedError extends Error {
  constructor(
    readonly url: string,
    readonly credential: string,
    readonly workspaceId: string,
    /** The workspace's display name (Error.name stays the class name). */
    readonly workspaceName: string,
    readonly credentialType: CredentialType,
  ) {
    super("This workspace is not encrypted — Notees only opens encrypted workspaces.");
    this.name = "PlaintextWorkspaceRefusedError";
  }
}

/**
 * The F2 adoption-offer pause: an offline-created workspace (custody holds
 * its device key, the local store holds content) opened online against a
 * server that has never seen it (the key route 404'd, or — API-key sessions —
 * the listing positively reported the server does not know it). Thrown
 * BEFORE any client is created or storage is written; the App surfaces the
 * offer modal: publishing confirms (`confirmWorkspaceAdoption` + reconnect);
 * keeping it local re-opens OFFLINE (the device-local keyed store — never a
 * plaintext online open). Carries everything the modal + reconnect need,
 * self-contained like `UnlockRequest`.
 */
export class AdoptionOfferError extends Error {
  constructor(
    readonly url: string,
    readonly credential: string,
    readonly workspaceId: string,
    /** The workspace's display name (Error.name stays the class name). */
    readonly workspaceName: string,
    readonly credentialType: CredentialType,
  ) {
    super("This workspace exists only on this device — offer to publish it to the server.");
    this.name = "AdoptionOfferError";
  }
}

/**
 * The adoption confirm needs a master key to wrap the device key under — an
 * API-key session (or a session whose master key is gone from memory) has no
 * password path to one. The modal shows this as its directional copy with the
 * confirm disabled; `confirmWorkspaceAdoption` throws it as the honest cause
 * rather than dying on a raw wrap.
 */
export const ADOPTION_NEEDS_PASSWORD_COPY =
  "Publishing needs the account master key — sign out and sign in with your email and password, then open this workspace again.";

/**
 * E2EE custody, unconditional and READ-ONLY on the open path. Keying has no
 * flag and no escape hatch — the NOTEES_E2EE kill switch and the
 * NOTEES_REQUIRE_KEYED server hatch are both retired; every workspace is
 * keyed. Keying itself is DELIBERATE: opening fetches the wrapped key and
 * unwraps it — a workspace whose key route answers 404 NEVER opens: the open
 * fails loud with `PlaintextWorkspaceRefusedError` (thrown before any client
 * exists) and the UI offers exactly two exits: key this workspace (a password
 * session) or switch away. The client NEVER lazy-stores a key outside the
 * two sanctioned writers: creation (the bundle rides the create payload) and
 * the deliberate key-this-workspace action (`ensureWorkspaceKey` /
 * `confirmWorkspaceAdoption`, see the App's blocking prompt).
 *
 * Offline workspaces are keyed at CREATION: the "Work offline" bootstrap
 * generates a device-local key and persists it in IndexedDB custody
 * (`master-key-storage.ts`, store `workspaceKeys`) before connecting, so the
 * open here RESTORES that key — locked is impossible (the key is
 * device-local, there is nothing to unwrap). Empty custody opens keyless,
 * indeterminate (never locked, never plaintext). A non-secure context cannot
 * mint that key at all — the bootstrap refuses, so no plaintext offline
 * workspace exists either.
 *
 * DEVICE CUSTODY (the outage-hole close): the same `workspaceKeys` store also
 * holds the key of ANY workspace opened online — `openStoreConnection`
 * persists the resolved key after a successful sealed open
 * (`persistWorkspaceKeyForDevice`). The RESOLVER below READS custody but
 * never writes (read-only ruling, pinned in tests): whenever the server
 * cannot give knowledge — a key-route network failure, a reload with no
 * master in memory and the key route unreachable — a custody hit restores
 * the key and the open stays SEALED, so edits made during an outage stay
 * sealed in the outbox instead of going out plaintext on recovery. The
 * threat-model line: a custody record is same-origin readable (exactly like
 * the persisted master handle and the session token) — device compromise
 * exposes the keys, in exchange for outage edits never degrading to
 * plaintext. Only a positive server answer overrides custody: a wrap that
 * fails to unwrap under the in-memory master still reports LOCKED (fail
 * loud, never silently degraded).
 *
 * The offline→online adoption offer (F2) rides the online 404 arm below: an
 * offline-created workspace opened online against a server that has never
 * seen it (the key route 404s) with content in the local store pauses the
 * open on an OFFER to publish — never a bare refusal, never a silent
 * auto-publish. Confirming POSTs the workspace CREATE under its EXISTING id
 * with the custody device key's wrap under the master (publish-not-mint, the
 * T9 invariant — `confirmWorkspaceAdoption`); the App then reconnects and the
 * outbox backlog drains sealed. The create's 409 (the workspace is somehow
 * server-known-but-keyless) falls back to the established key PUT. Declining
 * ("keep on this device") re-opens OFFLINE — the device-local keyed store —
 * never a plaintext online open; an EMPTY local store has nothing to publish
 * and its online open resolves plaintext, which refuses loud at the open
 * boundary like any other plaintext workspace (the key-this-workspace prompt
 * publishes the device key's wrap when one exists).
 *
 * With a session but NO master key in memory (a reload restored the session
 * without it), a keyed workspace whose key route answers opens from DEVICE
 * CUSTODY when a record exists — no unlock re-prompt on a device that
 * already holds the key; only a custody MISS reports `locked` and the open
 * fails loud into the unlock re-prompt (fail-loud ruling: never open
 * keyless). A session WITH the master key whose stored key fails to unwrap
 * under it (e.g. the account password changed on another device) fails loud
 * the same way — custody does NOT override a positive server answer. With
 * NO master in memory (the session arm), a key-route NETWORK failure is
 * neither locked nor keyless: no knowledge arrives, so a custody hit opens
 * SEALED and a custody miss opens the local copy indeterminate (never
 * locked, never plaintext) — local-first on an outage, no refusal and no
 * false not-encrypted claim. (With a master IN memory and no custody, the
 * uncertain failure still defaults to LOCKED — a keyed workspace must never
 * degrade into plaintext writes.) API-key sessions cannot unwrap
 * (the key route is user custody) — the workspaces listing's `encrypted`
 * flag decides there; when the listing positively reports the server does
 * not know the workspace, the same adoption offer surfaces with the
 * directional copy (confirm needs a master key — disabled), and a known
 * plaintext workspace refuses the open the same way (with the sign-in
 * direction instead of a Key action).
 */
export interface WorkspaceKeyResolution {
  /** The raw 32-byte active-epoch workspace key, when this open is sealed. */
  key: Uint8Array | undefined;
  /** Every epoch key this member holds (online password sessions). */
  keyring?: SerializedWorkspaceKeyring;
  /** The workspace IS encrypted and this session cannot supply the key. */
  locked: boolean;
  /**
   * The workspace carries NO wrapped key — positive knowledge (the key route
   * answered 404, or an API-key session's listing row reports
   * `encrypted: false`), never a guess. The open refuses loud on it
   * (`PlaintextWorkspaceRefusedError`); the resolution exists only to make
   * that refusal a deliberate, informed boundary rather than an accident.
   */
  plaintext: boolean;
}

async function resolvedDeviceKeyring(workspaceId: string): Promise<WorkspaceKeyResolution | null> {
  const restored = await getDeviceWorkspaceKeyring(workspaceId);
  const active = restored.keys.get(restored.currentEpoch);
  if (active === undefined) return null;
  const epochs: Array<{ epoch: number; key: Uint8Array }> = [];
  for (const [epoch, key] of [...restored.keys.entries()].sort((a, b) => a[0] - b[0])) {
    epochs.push({ epoch, key: await exportWorkspaceKey(key) });
  }
  return {
    key: await exportWorkspaceKey(active),
    ...(restored.currentEpoch > 0 || epochs.length > 1
      ? { keyring: { activeEpoch: restored.currentEpoch, epochs } }
      : {}),
    locked: false,
    plaintext: false,
  };
}

export async function resolveWorkspaceKey(
  url: string,
  credential: string,
  workspaceId: string,
  options: ConnectOptions,
): Promise<WorkspaceKeyResolution> {
  if (options.isOffline) {
    // Device-local custody restores the offline workspace's sealed keyring;
    // empty custody fails closed (never plaintext).
    const restored = await resolvedDeviceKeyring(workspaceId);
    return restored ?? { key: undefined, locked: true, plaintext: false };
  }
  const master = currentMasterKey();
  if (master !== null) {
    try {
      const keyring = await readWorkspaceKeyring(url, credential, workspaceId, master);
      // 404: the server holds no wrap. If THIS DEVICE created the workspace
      // offline, its content is sealed with the device-local key — the open
      // pauses on the F2 adoption offer when the local store has content
      // (confirming publishes the device key's wrap under the master, see
      // confirmWorkspaceAdoption); an empty store or empty custody resolves
      // plaintext and refuses loud at the open boundary (the
      // key-this-workspace prompt publishes the device key's wrap when one
      // exists, or mints a fresh key otherwise).
      if (keyring === null) {
        const deviceKey = await getDeviceWorkspaceKey(workspaceId);
        if (deviceKey === null) return { key: undefined, locked: false, plaintext: true };
        if (await localStoreHasContent(workspaceId)) {
          throw new AdoptionOfferError(
            url,
            credential,
            workspaceId,
            options.label ?? "Workspace",
            options.credentialType,
          );
        }
        return { key: undefined, locked: false, plaintext: true };
      }
      const active =
        keyring.epochs.find((entry) => entry.epoch === keyring.activeEpoch) ??
        keyring.epochs[keyring.epochs.length - 1];
      if (active === undefined) return { key: undefined, locked: true, plaintext: false };
      const paddingBucket = readDeviceSetting<number>(workspacePaddingSettingKey(workspaceId), 0);
      return {
        key: active.key,
        keyring: paddingBucket > 0 ? { ...keyring, paddingBucket } : keyring,
        locked: false,
        plaintext: false,
      };
    } catch (error) {
      if (error instanceof AdoptionOfferError) throw error;
      if (error instanceof AuthRequestError && (error.status === 401 || error.status === 403)) {
        return { key: undefined, locked: true, plaintext: false };
      }
      console.warn(
        `[notees-web] workspace key unavailable for ${workspaceId}; refusing the open (fail loud):`,
        error instanceof Error ? error.message : String(error),
      );
      // A wrong-master/unwrap failure proves the workspace is keyed; a
      // network failure does not — probe before reporting "locked". When
      // the original failure was NOT an HTTP error (a crypto/unwrap failure)
      // and the probe cannot settle it, default to locked so the open never
      // degrades silently without the unlock re-prompt.
      const [wrapped, keyringRow] = await Promise.all([
        fetchWorkspaceKey(url, credential, workspaceId).catch(() => undefined),
        fetchWorkspaceKeyring(url, credential, workspaceId).catch(() => undefined),
      ]);
      if (wrapped !== undefined || (keyringRow !== undefined && keyringRow.keys.length > 0)) {
        return { key: undefined, locked: true, plaintext: false };
      }
      // The server gave no answer: device custody may hold the workspace key
      // from an earlier sealed open — the outage reopen stays SEALED instead
      // of degrading to locked (a keyed workspace must never degrade into
      // plaintext writes, and custody lets it stay keyed without the server).
      const custody = await resolvedDeviceKeyring(workspaceId);
      if (custody !== null) return custody;
      return { key: undefined, locked: true, plaintext: false };
    }
  }
  if (options.credentialType === "session") {
    // Without the master key in memory, device custody opens sealed when the
    // server holds a wrap — provided custody covers the server's active epoch.
    try {
      const [wrapped, wireKeyring] = await Promise.all([
        fetchWorkspaceKey(url, credential, workspaceId),
        fetchWorkspaceKeyring(url, credential, workspaceId).catch((error: unknown) => {
          if (error instanceof AuthRequestError) throw error;
          return undefined;
        }),
      ]);
      const serverEpoch = wireKeyring?.activeEpoch ?? 0;
      const hasServerWrap = wrapped !== undefined || (wireKeyring !== undefined && wireKeyring.keys.length > 0);
      if (hasServerWrap) {
        const custody = await resolvedDeviceKeyring(workspaceId);
        if (custody !== null && (custody.keyring?.activeEpoch ?? 0) >= serverEpoch) return custody;
        return { key: undefined, locked: true, plaintext: false };
      }
      return { key: undefined, locked: false, plaintext: true };
    } catch (error) {
      if (error instanceof AuthRequestError) throw error;
      const custody = await resolvedDeviceKeyring(workspaceId);
      if (custody !== null) return custody;
      return { key: undefined, locked: true, plaintext: false };
    }
  }
  // API-key session: no password path and the key route is user custody (the
  // operator key gets 403) — the workspaces listing carries the encrypted
  // flag instead. A keyed workspace refuses the open; a known plaintext
  // workspace refuses the open too (with the sign-in direction instead of a
  // Key action); the modal copy directs to signing in with email + password.
  let listing: { workspaces: WorkspaceEntry[] } | null = null;
  try {
    listing = await listWorkspaces(url, credential);
  } catch {
    // Unreachable ≠ unknown: without a server answer a listing miss is not
    // positive knowledge, so no adoption offer may fire on this arm.
    listing = null;
  }
  const entry = listing?.workspaces.find((item) => item.id === workspaceId);
  const encrypted = entry?.encrypted === true;
  if (listing !== null && entry === undefined) {
    // The server answered and does not know this workspace: an offline-created
    // workspace with local content earns the adoption offer — the apikey arm
    // renders it with the directional copy and the confirm disabled (no
    // master key exists to wrap under).
    const deviceKey = await getDeviceWorkspaceKey(workspaceId);
    if (deviceKey !== null && (await localStoreHasContent(workspaceId))) {
      throw new AdoptionOfferError(
        url,
        credential,
        workspaceId,
        options.label ?? "Workspace",
        options.credentialType,
      );
    }
  }
  return {
    key: undefined,
    locked: listing === null || encrypted,
    plaintext: entry !== undefined && !encrypted,
  };
}

/**
 * The adoption OFFER's confirm arm (F2): publish an offline-created workspace
 * to the server. POSTs the workspace CREATE under its EXISTING id with the
 * custody device key's wrap under the master — publish-not-mint (the T9
 * invariant: the key already exists, nothing is generated). The create's 409
 * (the id is taken — the workspace is server-known-but-keyless, e.g. adopted
 * earlier by a relay write) falls back to the established key PUT, the F1
 * publish path. The caller reconnects on success so the open re-resolves as a
 * normal keyed open and the outbox backlog drains sealed.
 */
export async function confirmWorkspaceAdoption(
  url: string,
  credential: string,
  workspaceId: string,
  name: string,
): Promise<void> {
  const master = currentMasterKey();
  if (master === null) throw new Error(ADOPTION_NEEDS_PASSWORD_COPY);
  const deviceKey = await getDeviceWorkspaceKey(workspaceId);
  if (deviceKey === null) {
    throw new Error("This workspace has no device-local key to publish.");
  }
  const wrapped = await wrapWorkspaceKey(master.key, deviceKey);
  try {
    await createWorkspace(url, credential, name, wrapped, workspaceId);
  } catch (error) {
    if (error instanceof AuthRequestError && error.status === 409) {
      // Server-known-but-keyless: the create cannot adopt the id; publish the
      // wrap onto the existing row instead (the established PUT path).
      await storeWorkspaceKey(url, credential, workspaceId, wrapped);
      return;
    }
    throw error;
  }
}

/**
 * Boot a client for `workspaceId`. `credential` is the session token (or
 * operator API key); `isOffline` builds an OfflineTransport instead. The
 * worker store is keyed by workspace id, so adopting "this device's"
 * offline workspace later reuses the same OPFS file and its unpushed
 * backlog drains through the normal outbox push.
 */
export async function openStoreConnection(
  url: string,
  credential: string,
  workspaceId: string,
  options: ConnectOptions,
): Promise<ConnectOutcome> {
  // Key custody resolves BEFORE anything is persisted: a keyed workspace
  // without a key fails loud here — no client, no storage writes, nothing —
  // and the caller surfaces the unlock re-prompt. A keyless workspace fails
  // loud the same way — Notees never opens unencrypted — and the caller
  // surfaces the key-this-workspace prompt instead.
  const resolution = await resolveWorkspaceKey(url, credential, workspaceId, options);
  if (resolution.plaintext) {
    throw new PlaintextWorkspaceRefusedError(
      url,
      credential,
      workspaceId,
      options.label ?? "Workspace",
      options.credentialType,
    );
  }
  if (resolution.locked || resolution.key === undefined) {
    throw new EncryptedWorkspaceLockedError(workspaceId);
  }
  const workspaceKey = resolution.key;
  // Device custody (the outage-hole close): an online open that resolved a
  // key persists it device-side, so a later open WITHOUT server knowledge
  // (an outage, a reload whose master record is missing) restores the key
  // and opens SEALED — outage edits stay sealed in the outbox instead of
  // going out unsealed on recovery. Warn-and-continue on failure: an
  // un-persisted key locks a later outage open, never opens it unkeyed.
  // (The offline arm's key came FROM custody — no rewrite needed.)
  if (!options.isOffline) {
    try {
      if (resolution.keyring !== undefined) {
        for (const entry of resolution.keyring.epochs) {
          await persistWorkspaceKeyForDevice(workspaceId, entry.key, entry.epoch);
        }
      } else {
        await persistWorkspaceKeyForDevice(workspaceId, workspaceKey);
      }
    } catch (error) {
      console.warn(
        `[notees-web] workspace key for ${workspaceId} not persisted to device custody — an outage reopen will require unlock:`,
        error,
      );
    }
  }
  // Workspace switch: drop the previous workspace's raw keys from the
  // in-memory cache (the master key stays). The per-workspace cache would
  // otherwise hold keys for every workspace opened this session; on a switch
  // the old keys are dead weight and a same-workspace re-open re-derives
  // them from the wrapped row anyway.
  const previousWorkspaceId = readStored(STORAGE_KEYS.workspaceId);
  if (previousWorkspaceId !== "" && previousWorkspaceId !== workspaceId) {
    clearWorkspaceKeys();
  }
  writeStored(STORAGE_KEYS.serverUrl, url);
  writeStored(STORAGE_KEYS.workspaceId, workspaceId);
  // The device's persistent identity — the same value the sync layer stamps
  // as the envelope deviceId — also keys the advisory edit leases below.
  const deviceId = getDeviceId();
  // The advisory edit-lease channel binds to the live connection (offline
  // opens clear it: no server, no leases, editing unaffected — the feature
  // is invisible without a server by contract).
  configureEditLeases(
    options.isOffline ? null : { serverUrl: url, credential, workspaceId, deviceId },
  );
  const mode = detectStoreMode();
  let nextClient: AnyClient | null = null;
  let pendingKeyring: SerializedWorkspaceKeyring | undefined;
  // A peer's `workspace.key.rotate` op advances the active epoch: fetch the
  // fresh wrap from /keys, swap the engine's provider, and refresh device
  // custody so an outage reopen keeps the new epoch. Fired during initial
  // catch-up too — before `nextClient` is assigned — so buffer until init returns.
  const handleKeyEpochRotate = (): void => {
    void (async () => {
      const master = currentMasterKey();
      if (master === null) return;
      try {
        const keyring = await readWorkspaceKeyring(url, credential, workspaceId, master);
        if (keyring === null) return;
        if (nextClient === null) {
          pendingKeyring = keyring;
          return;
        }
        await nextClient.updateWorkspaceKeyring(keyring);
        const active =
          keyring.epochs.find((entry) => entry.epoch === keyring.activeEpoch) ??
          keyring.epochs[keyring.epochs.length - 1];
        if (active !== undefined) await persistWorkspaceKeyForDevice(workspaceId, active.key);
      } catch (error) {
        console.warn(
          `[notees-web] keyring refresh after rotation failed for ${workspaceId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
  };
  if (mode === "worker") {
    // The read-replica worker (reader-worker.ts): the interactive read
    // surface routes to a second worker running its own in-memory replica,
    // so picker search and page reads never queue behind the writer's sync
    // applies, persist exports, or snapshot seals. Both store modes get it —
    // the replica is sql.js in-memory on either backend.
    const spawnReader = () =>
      new Worker(new URL("../../worker/reader-worker.ts", import.meta.url), { type: "module" });
    nextClient = await WorkerClient.create(
      options.isOffline
        ? {
            serverUrl: "",
            apiKey: "",
            workspaceId,
            sqlWasmUrl,
            sqliteWasmUrl,
            offline: true,
            deviceId,
            spawnReader,
            workspaceKey,
          }
        : {
            serverUrl: url,
            apiKey: credential,
            workspaceId,
            sqlWasmUrl,
            sqliteWasmUrl,
            deviceId,
            spawnReader,
            workspaceKey,
            ...(resolution.keyring !== undefined ? { workspaceKeyring: resolution.keyring } : {}),
            onKeyEpochRotate: handleKeyEpochRotate,
            ...(options.onSyncPhase !== undefined ? { onSyncPhase: options.onSyncPhase } : {}),
            ...(options.onSyncProgress !== undefined ? { onSyncProgress: options.onSyncProgress } : {}),
          },
    );
  } else {
    nextClient = options.isOffline
      ? await WorkspaceClient.createOffline({
          workspaceId,
          sqlJsConfig: { locateFile: () => sqlWasmUrl },
          deviceId,
          workspaceKey,
          ...(resolution.keyring !== undefined ? { workspaceKeyring: resolution.keyring } : {}),
          activityLog: createSyncActivityLog(opfsStore(), `${workspaceId}-sync-activity.json`),
        })
      : await WorkspaceClient.createHttp({
          serverUrl: url,
          apiKey: credential,
          workspaceId,
          sqlJsConfig: { locateFile: () => sqlWasmUrl },
          deviceId,
          workspaceKey,
          ...(resolution.keyring !== undefined ? { workspaceKeyring: resolution.keyring } : {}),
          onKeyEpochRotate: handleKeyEpochRotate,
          ...(options.onSyncPhase !== undefined ? { onSyncPhase: options.onSyncPhase } : {}),
          ...(options.onSyncProgress !== undefined ? { onSyncProgress: options.onSyncProgress } : {}),
          activityLog: createSyncActivityLog(opfsStore(), `${workspaceId}-sync-activity.json`),
        });
    // The worker path bootstraps during init; the in-process path syncs
    // here. Local-first on both: an unreachable relay must not block boot
    // from local bytes (WorkerCore.create already swallows the same
    // failure) — the sync error surfaces through the status callbacks and
    // the realtime reconnect catches up on recovery.
    try {
      await nextClient.bootstrapWorkspace(workspaceId);
    } catch {
      // Working locally until the server recovers.
    }
  }
  const settledKeyring = pendingKeyring;
  if (settledKeyring !== undefined) {
    await nextClient.updateWorkspaceKeyring(settledKeyring);
    const active =
      settledKeyring.epochs.find((entry) => entry.epoch === settledKeyring.activeEpoch) ??
      settledKeyring.epochs[settledKeyring.epochs.length - 1];
    if (active !== undefined) await persistWorkspaceKeyForDevice(workspaceId, active.key);
  }
  let sessionSignedIn = false;
  if (options.credentialType === "session") {
    writeStored(STORAGE_KEYS.sessionToken, credential);
    clearStored(STORAGE_KEYS.apiKey);
    sessionSignedIn = true;
  } else if (options.credentialType === "apikey") {
    writeStored(STORAGE_KEYS.apiKey, credential);
    clearStored(STORAGE_KEYS.sessionToken);
  }
  // Keep meaningful URLs across connect: a hub route (/journal, /inbox, …),
  // a node deep link, the full-page search, or a settings section
  // (/settings/<section>) survives workspace (re)connects; anything else
  // (e.g. /workspaces after entering) resolves to the app root. replaceState
  // (no new entry): the manager's landing navigation owns the history slot.
  const bootPath = window.location.pathname;
  const keepPath =
    navFromPath(bootPath) !== null ||
    bootPath === "/search" ||
    settingsSectionFromPath(bootPath) !== null ||
    /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bootPath);
  window.history.replaceState({ view: "app" }, "", keepPath ? bootPath : "/");
  // The boot reached local bytes: this device now holds a copy of the
  // workspace, so the offline registry may offer it while the server
  // can't answer.
  markLocalWorkspaceCopy(workspaceId);
  // Bind the device-local link-navigation overlay to this workspace.
  configureLinkVisits(workspaceId);
  // The seed reconcile (the seed-convergence hardening): both creation paths
  // completed the initial bootstrap above — the store is log-complete, so a
  // missing seed row means the LOG lacks it (never "still syncing"). Reconcile
  // the full manifest (classes + pages + schemas + bindings + extends) through
  // the one write path: a converged workspace writes nothing; a seed-incomplete
  // log heals for the whole fleet — any sweeping client converges every
  // projection. Fire-and-forget — a reconcile failure must never break a
  // connect (the next open retries; every step is existence-checked/idempotent).
  void reconcileWorkspaceSeeds(nextClient)
    .then((result) => {
      if (result.authored > 0) {
        console.info(
          `[notees-web] seed sweep authored ${result.authored} envelope(s) for ${workspaceId} ` +
            `(${result.plan.classCreates.length} classes, ${result.plan.schemaCreates.length} schemas, ` +
            `${result.plan.bindingCreates.length} bindings, ${result.plan.pageCreates.length} pages) — the log was seed-incomplete`,
        );
      }
    })
    .catch((error: unknown) => {
      console.warn(
        `[notees-web] seed sweep for ${workspaceId} failed (non-fatal; retried on next open):`,
        error,
      );
    });
  if (!options.isOffline) {
    void resumeSharedSpaceMirrors(nextClient, { serverUrl: url, credential, deviceId });
  }
  return {
    client: nextClient,
    mode,
    sessionSignedIn,
    workspaceName: options.label ?? "Workspace",
  };
}
