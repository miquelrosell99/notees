/**
 * The local-first workspace session: the CLI's content surface since the
 * server retired its object/content API. One derived SQLite store
 * per workspace lives under the CLI data dir (`<state-dir>/stores/`), the
 * vendored @notees/sync SyncEngine (HLC + seq cursor, snapshot shortcut,
 * durable local op log) keeps it converged with the relay, and EVERY content
 * read compiles/runs locally — objects, children, backlinks, search/FTS,
 * the query language (@notees/query over the local store). Writes author
 * envelopes (protocol v3), apply locally through the store appliers, and
 * push through the engine's outbox; acknowledged envelopes clear the durable
 * log, so an interrupted run never loses a write.
 *
 * Keyed (E2EE) workspaces: the workspace key is user custody. With a user
 * credential (session token or user API key) the wrapped key is fetched; the
 * envelope crypto then resolves from the CACHED master key (state file, the
 * web client's persisted-custody parity — no password needed) or, on first
 * use, from NOTEES_EMAIL + NOTEES_PASSWORD (/auth/unlock re-derives the KDF
 * record; the master key unwraps locally and its bytes are cached for later
 * invocations). An operator credential can never read a workspace key (403
 * by design) and a workspace whose key this credential cannot unwrap is
 * refused loudly; every workspace is keyed — E2EE is the only mode — and an
 * unkeyed (pre-E2EE legacy) workspace is refused outright, never served plaintext.
 *
 * The read projections below are the retired server content reads
 * (routes-objects.ts, commit) ported to run over the local derived
 * store — response shapes are byte-compatible with what the REST API
 * returned, so the command layer and `--json` contract are unchanged.
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  SYSTEM_PROPERTY_UUIDS,
  buildSystemSeedEnvelopes,
  dateNodeDisplayLabel,
  deriveDisplayName,
  fullTitleOf,
  parseDateNodeId,
  stringifyContentAst,
} from "@notees/domain";
import { renderContent } from "@notees/export/markdown";
import {
  Clock,
  b64uDecode,
  b64uEncode,
  compareHlc,
  decryptAssetBytes,
  deriveMachineKey,
  encryptAssetBytes,
  generateKeyDistributionKeypair,
  importMasterKey,
  importWorkspaceKey,
  maxHlc,
  newEnvelope,
  openSealedKey,
  SEALED_KEY_RAW_BYTES,
  unwrapMasterKeyWithBytes,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
  type ContentAst,
  type Envelope,
  type Hlc,
  type KdfRecord,
} from "@notees/protocol";
import { parseQueryAst, runAggregate, runQuery } from "@notees/query";
import {
  MergeGuardError,
  MergeStalePreviewError,
  Store,
  assertMergePlanCurrent,
  mergePlanFingerprint,
  planMerge,
  visiblePropertyValueRows,
  type ChangeSummary,
  type NodeRow,
  type SqliteDB,
  type StoreBackend,
} from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import {
  HttpTransport,
  PrunedRebuildSkippedError,
  SqliteOutboxPersistence,
  SyncEngine,
  SyncMeta,
  TransportError,
  runPushForAck,
  keyCryptoProvider,
  keyringCryptoProvider,
  type EnvelopeCrypto,
  type SyncPushOutcome,
  type SharedSpaceMirrorCatchUp,
  type SharedSpaceMirrorCursor,
  type WorkspaceKeyring,
  FreshnessError,
  type FreshnessTarget,
} from "@notees/sync";

import { CliError, EXIT } from "./exit-codes.js";
import { acquireStoreLock, registerExitCleanup, releaseStoreLock } from "./store-lock.js";
import { cachedMasterKey, serverState, storeCachedMasterKey } from "./state.js";
import { deriveUuid, uuidv7 } from "./uuid.js";

/** The device identity stamped on CLI-authored envelopes. */
const CLI_DEVICE_ID = "notees-cli";
/** The wire `client` claim for CLI-authored envelopes (shape-stable). */
const CLI_CLIENT = "cli";

export interface LocalWorkspaceOptions {
  server: string;
  apiKey: string;
  /** The resolved workspace uuid (x-workspace-id on every relay call). */
  workspaceId: string;
  /** Directory holding the per-workspace derived stores. */
  storeDir: string;
  /**
   * Write-ack barrier: when the session authored envelopes (any verb), a
   * `close()` first pushes through to relay acknowledgement and fails loud
   * (durable intent stays queued) when unacknowledged non-quarantined writes
   * remain. `false` opts out (e.g. `--offline` or explicitly non-mutating
   * surfaces like `sync status`).
   */
  writeBarrier?: boolean;
  /**
   * Directory holding the separate durable outbox SQLite files (outside
   * projection lifetime). Defaults to sibling `<dirname(storeDir)>/outbox`
   * (i.e. `<state-dir>/outbox/<workspaceId>.db` for standard `<state-dir>/stores`).
   */
  outboxDir?: string;
  /** Explicit outbox SQLite file path override (tests / custom layouts). */
  outboxPath?: string;
  fetchImpl?: typeof fetch;
  /** Sync-progress sink (the `notees sync` human output). */
  onSyncPhase?: (phase: string, message: string) => void;
  /**
   * CLI state seams for the master-key cache (keyed workspaces): when both
   * are given, a successful password unlock persists the master key and
   * later invocations resolve the envelope crypto from the cache alone.
   */
  statePath?: string;
  stateKey?: string;
  /**
   * `notees serve`: a failed bootstrap sync with an EXISTING store file
   * serves the last synced projection (offline-first) instead of dying.
   * A missing store still fails loud — there is nothing to serve.
   */
  bestEffortSync?: boolean;
  /**
   * S5 one-shot isolation: open a PRIVATE per-invocation projection in a
   * fresh temp directory (snapshot shortcut + tail catch-up through the
   * freshness barrier) and never touch `<storeDir>/<workspaceId>.db`. The
   * temp directory is removed on `close()` (and at process exit when close
   * never runs — one-shot commands). Unsent write intent still lives in the
   * separate durable outbox, so nothing a one-shot wrote is ever lost with
   * the projection. Persistent openers (serve/shell/sync/offline reads) omit
   * this and instead hold the shared persistent-store lock.
   */
  ephemeral?: boolean;
  /** Warning sink for the best-effort path (and future advisory notes). */
  onWarning?: (message: string) => void;
  /** Benign diagnostic sink (e.g. the once-per-store pruned-log rebuild note). */
  onDiagnostic?: (message: string) => void;
  /** Emit benign sync diagnostics even when the store already recorded them. */
  verbose?: boolean;
  /** Fresh isolated shared-space targets receive only their mirror bootstrap. */
  seedEmpty?: boolean;
}

export interface CliCryptoProvider extends EnvelopeCrypto {
  encryptAsset(bytes: Uint8Array): Promise<{ iv: Uint8Array; blob: Uint8Array; keyEpoch: number }>;
  decryptAsset(iv: Uint8Array, blob: Uint8Array, keyEpoch?: number): Promise<Uint8Array>;
}

function withAssetCrypto(
  provider: EnvelopeCrypto,
  keyForEpoch: (epoch: number) => Promise<MasterCryptoKey>,
  currentEpoch: () => number,
): CliCryptoProvider {
  return {
    ...provider,
    encryptAsset: async (bytes) => {
      const keyEpoch = currentEpoch();
      const sealed = await encryptAssetBytes(await keyForEpoch(keyEpoch), bytes);
      return { ...sealed, keyEpoch };
    },
    decryptAsset: async (iv, bytes, keyEpoch = 0) => decryptAssetBytes(await keyForEpoch(keyEpoch), iv, bytes),
  };
}

interface ApiObject {
  id: string;
  workspaceId: string;
  isClass: boolean;
  isEmbedded: boolean;
  parentId: string | null;
  classIds: string[];
  tagIds: string[];
  name: string | null;
  /** Set when the node's whole content is a single mention token (a link row, not an entity). */
  linkTarget: string | null;
  titleKind: "link" | "content";
  icon: string | null;
  color: string | null;
  coverAssetId: string | null;
  bannerAssetId: string | null;
  aliasedNodeId: string | null;
  isActive: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  hlc: { physical: number; logical: number };
}

export interface ListObjectsQuery {
  isClass?: boolean;
  isEmbedded?: boolean;
  class?: string;
  parent?: string;
  trashed?: boolean;
  q?: string;
  property?: string;
  limit?: number;
  cursor?: string;
}

export interface SearchObjectsQuery {
  q: string;
  isClass?: boolean;
  isEmbedded?: boolean;
  limit?: number;
  cursor?: string | null;
}

/** True when the ref is already a workspace id (uuid) — no resolution. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function contentAstOf(row: Pick<NodeRow, "content">): ContentAst {
  return (row.content === null ? [] : (JSON.parse(row.content) as ContentAst)) as ContentAst;
}

/**
 * A node's whole content being one mention token makes it a link row (e.g. a
 * journal context block pointing at an Organization), never the entity itself
 * — `name` still flattens to the target's current title, so callers need the
 * explicit target id + kind to tell the two apart.
 */
function contentLinkHint(contentAst: ContentAst): { linkTarget: string | null; titleKind: "link" | "content" } {
  const sole = contentAst.length === 1 ? contentAst[0] : undefined;
  if (sole !== undefined && sole.type === "mention") {
    return { linkTarget: sole.targetNodeId, titleKind: "link" };
  }
  return { linkTarget: null, titleKind: "content" };
}

/**
 * A file backend for the CLI's short-lived sessions: the stock better-sqlite3
 * backend restores a snapshot onto a TEMP file (right for the browser's
 * disposable worker stores, wrong for a CLI whose whole session is one
 * invocation — the durable store file would never advance, every command
 * would re-restore, and the durable local op log would live on the discarded
 * temp image). This backend writes the serialized image into the REAL file
 * via a staged sibling temp file + fsync + atomic rename, so the store on
 * disk always carries the restored state and a failed stage leaves the prior
 * database file untouched (never an unlinked/missing main-file window).
 */
export function durableFileBackend(path: string): StoreBackend {
  const base = betterSqlite3Backend(path);
  return {
    ftsModule: base.ftsModule,
    open: () => base.open(),
    openScratch: () => base.openScratch(),
    restore(bytes: Uint8Array): SqliteDB {
      const tmpPath = `${path}.restore-${process.pid}-${Date.now()}.tmp`;
      try {
        writeFileSync(tmpPath, bytes);
        const fd = openSync(tmpPath, "r");
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        for (const suffix of ["-wal", "-shm"]) {
          rmSync(path + suffix, { force: true });
        }
        renameSync(tmpPath, path);
      } catch (error) {
        rmSync(tmpPath, { force: true });
        throw error;
      }
      return base.open();
    },
    reset: () => base.reset(),
  };
}

/**
 * Open the local-first session for a workspace: custody probe (the workspace
 * is keyed by definition — E2EE is the only mode; the probe resolves the
 * wrapped key for this credential or refuses loud), derived store open,
 * engine bootstrap (replay the durable unpushed backlog, sync push+pull,
 * client-side seed of an empty store), and return the session. Every content
 * command starts here; the sync means reads are fresh and writes ride the
 * outbox.
 */
export async function openLocalWorkspace(options: LocalWorkspaceOptions): Promise<LocalWorkspace> {
  const base = options.server.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  // S5: one-shot ephemeral projections open a private temp-dir store and
  // never touch the persistent file; persistent openers hold the shared
  // store lock. The durable outbox location is resolved from the ORIGINAL
  // storeDir either way (the temp dir must never host write intent).
  const durableOutboxDir = options.outboxDir ?? join(dirname(options.storeDir), "outbox");
  let lockPath: string | null = null;
  let ephemeralDir: string | null = null;
  let effectiveStoreDir = options.storeDir;
  if (options.ephemeral === true) {
    // A test-run token (stamped by the CLI suite's global setup, inherited
    // by forked workers) groups one suite's projections for exact teardown;
    // real CLI runs fall back to the pid.
    const token = process.env.NOTEES_PROJECTION_TOKEN ?? String(process.pid);
    ephemeralDir = mkdtempSync(join(tmpdir(), `notees-projection-${token}-`));
    effectiveStoreDir = ephemeralDir;
    // One-shots never call close(): the exit hook removes the projection so
    // a full workspace copy never lingers in /tmp (lock release rides the
    // same hook).
    registerExitCleanup(() => {
      if (ephemeralDir !== null) {
        try {
          rmSync(ephemeralDir, { recursive: true, force: true });
        } catch {
          // best-effort
        }
      }
    });
  } else {
    lockPath = acquireStoreLock(options.storeDir, options.workspaceId);
  }
  mkdirSync(effectiveStoreDir, { recursive: true });
  const storePath = join(effectiveStoreDir, `${options.workspaceId}.db`);

  // The custody probe needs the server (E2EE-only: no offline keyless
  // guess). A NETWORK failure with an existing store + the best-effort
  // contract serves the last synced projection (offline-first); auth and
  // custody failures stay loud through the normal path.
  let custody: Awaited<ReturnType<typeof probeCustody>>;
  try {
    custody = await probeCustody(base, options.apiKey, options.workspaceId, fetchImpl);
  } catch (error) {
    if (options.bestEffortSync === true && existsSync(storePath) && error instanceof CliError && error.exitCode === EXIT.network) {
      // Serve offline below: custody stays unresolved and the bootstrap
      // sync failure takes the best-effort branch (the engine is never
      // constructed without the key).
      custody = null as unknown as Awaited<ReturnType<typeof probeCustody>>;
    } else {
      throw error;
    }
  }
  let crypto: CliCryptoProvider | undefined;
  let keySource: KeySource | null = null;
  let refreshCrypto: (() => Promise<CliCryptoProvider>) | undefined;
  if (custody !== null && custody.keyed) {
    if (custody.wrappedKey === undefined) {
      throw new CliError(
        EXIT.auth,
        `workspace ${options.workspaceId} is encrypted and this credential cannot read its key ` +
          "(workspace keys are user custody — sign in with `notees auth login` so the CLI holds a user credential)",
      );
    }
    const resolved = await resolveKeyedCrypto({
      base,
      apiKey: options.apiKey,
      workspaceId: options.workspaceId,
      wrappedKey: custody.wrappedKey,
      fetchImpl,
      ...(options.statePath !== undefined && options.stateKey !== undefined
        ? { statePath: options.statePath, stateKey: options.stateKey }
        : {}),
    });
    crypto = resolved.provider;
    keySource = resolved.source;
    const masterKey = resolved.masterKey;
    refreshCrypto = () =>
      workspaceCryptoFromMaster(masterKey, custody.wrappedKey!, {
        base,
        apiKey: options.apiKey,
        workspaceId: options.workspaceId,
        fetchImpl,
      });
  } else if (custody !== null) {
    // E2EE is the only mode: an unkeyed workspace is a pre-E2EE legacy row —
    // an unkeyed workspace is refused outright, never a plaintext session.
    throw new CliError(
      EXIT.domain,
      `workspace ${options.workspaceId} shows no sealed snapshot — it predates E2EE; ` +
        "plaintext sessions are unsupported (E2EE is the only mode)",
    );
  }

  // Store.open (better-sqlite3) creates the store file EAGERLY — capture
  // existence BEFORE the open, else the best-effort check below is vacuous
  // (a first run against an unreachable server would "serve" a store that
  // did not exist until this very call).
  const hadStore = existsSync(storePath);
  const store = Store.open(durableFileBackend(storePath));
  const transport = new HttpTransport({
    baseUrl: base,
    apiKey: options.apiKey,
    workspaceId: options.workspaceId,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });
  const clock = new Clock(CLI_DEVICE_ID);
  const sessionOptions: LocalWorkspaceOptions =
    options.ephemeral === true && options.outboxDir === undefined
      ? { ...options, storeDir: effectiveStoreDir, outboxDir: durableOutboxDir }
      : { ...options, storeDir: effectiveStoreDir };
  const session = new LocalWorkspace(sessionOptions, store, transport, clock, crypto, refreshCrypto);
  session.keySource = keySource;
  try {
    await session.bootstrap();
  } catch (error) {
    if (options.bestEffortSync === true && hadStore) {
      const message = error instanceof Error ? error.message : String(error);
      session.bootstrapSyncError = message;
      options.onWarning?.(`initial sync failed — serving the last synced store (${message})`);
    } else {
      store.close();
      if (lockPath !== null) releaseStoreLock(lockPath);
      if (ephemeralDir !== null) rmSync(ephemeralDir, { recursive: true, force: true });
      throw mapSyncError(error, base);
    }
  }
  // S5 ownership cleanup: release the persistent-store lock and remove the
  // ephemeral projection exactly once, after the session's own close()
  // (barrier push included). Idempotent — one-shot commands may never call
  // close(), in which case the module exit hooks release the lock and the
  // OS tmp reaper collects the temp dir.
  const innerClose = session.close.bind(session);
  let closed = false;
  session.close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await innerClose();
    } finally {
      if (lockPath !== null) releaseStoreLock(lockPath);
      if (ephemeralDir !== null) rmSync(ephemeralDir, { recursive: true, force: true });
    }
  };
  return session;
}

/** How the envelope crypto for the workspace was resolved (surfaced by `notees auth unlock`). */
export type KeySource = "cache" | "machine" | "password";

export interface ResolveKeyedCryptoOptions {
  base: string;
  apiKey: string;
  workspaceId: string;
  wrappedKey: string;
  fetchImpl: typeof fetch;
  /** Both seams enable the master-key cache (state file, mode 0600). */
  statePath?: string;
  stateKey?: string;
}

/**
 * Resolve the envelope crypto for a keyed workspace. The CACHED master key
 * is tried first — a hit needs neither the password nor an /auth/unlock
 * round-trip; then MACHINE-KEY custody (a key minted with custody unwraps
 * the master key from its own token — no password, nothing cached); on miss
 * the password path re-derives the master key (/auth/unlock answers the KDF
 * record, the unwrap runs locally) and caches the raw bytes for later
 * invocations — the web client's persisted-custody parity (IndexedDB there,
 * the CLI state file here). A stale cache (rotated password, replaced key)
 * fails the unwrap locally and falls through, same as a failed machine
 * unwrap, to the password path, which overwrites the cache on success.
 */
export async function resolveKeyedCrypto(
  options: ResolveKeyedCryptoOptions,
): Promise<{ provider: CliCryptoProvider; source: KeySource; masterKey: MasterCryptoKey }> {
  const conn: KeyringConn = {
    base: options.base,
    apiKey: options.apiKey,
    ...(options.statePath !== undefined && options.stateKey !== undefined
      ? { sessionToken: serverState(options.statePath, options.stateKey).credential?.sessionToken }
      : {}),
    workspaceId: options.workspaceId,
    fetchImpl: options.fetchImpl,
  };
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    const fromCache = await unlockFromCache(options.statePath, options.stateKey, options.wrappedKey, conn);
    if (fromCache !== undefined) return { ...fromCache, source: "cache" };
  }

  // Machine-key custody: a key minted with custody opens the workspace with
  // no password (the token itself unwraps the master key) — tried before the
  // password path; a human key (404) or any failure falls through.
  const fromMachine = await unlockFromMachineKey(
    options.base,
    options.apiKey,
    options.workspaceId,
    options.wrappedKey,
    options.fetchImpl,
    conn.sessionToken,
  );
  if (fromMachine !== undefined) return { ...fromMachine, source: "machine" };

  const email = process.env.NOTEES_EMAIL;
  const password = process.env.NOTEES_PASSWORD;
  if (email === undefined || email.length === 0 || password === undefined || password.length === 0) {
    throw new CliError(
      EXIT.auth,
      `workspace ${options.workspaceId} is encrypted — set NOTEES_EMAIL and NOTEES_PASSWORD so the CLI can ` +
        "re-derive the master key and unwrap the workspace key " +
        "(or unlock once with `notees auth unlock` to cache the master key; `notees auth lock` clears it)",
    );
  }
  const kdfRecord = await fetchKdfRecord(options.base, options.apiKey, options.fetchImpl);
  const { key, bytes } = await unwrapMasterKeyWithBytes(password, kdfRecord);
  const provider = await workspaceCryptoFromMaster(key, options.wrappedKey, conn);
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    try {
      storeCachedMasterKey(options.statePath, options.stateKey, b64uEncode(bytes));
    } catch {
      // Cache write is best-effort, same as the web client's custody store.
    }
  }
  return { provider, source: "password", masterKey: key };
}

interface KeyringConn {
  base: string;
  apiKey: string;
  sessionToken?: string | undefined;
  workspaceId: string;
  fetchImpl: typeof fetch;
}

/** Cache hit → the envelope crypto + master, or undefined (no cache / stale bytes). */
async function unlockFromCache(
  statePath: string,
  stateKey: string,
  wrappedKey: string,
  conn: KeyringConn,
): Promise<{ provider: CliCryptoProvider; masterKey: MasterCryptoKey } | undefined> {
  const cached = cachedMasterKey(statePath, stateKey);
  if (cached === undefined) return undefined;
  try {
    const masterKey = await importMasterKey(b64uDecode(cached.bytes));
    return { provider: await workspaceCryptoFromMaster(masterKey, wrappedKey, conn), masterKey };
  } catch {
    return undefined;
  }
}

/**
 * Machine-key custody (`GET /api-keys/self/custody`, the key authenticates
 * itself): the token derives the key that unwraps the stored master key,
 * which unwraps the workspace key — the key alone opens the workspace, no
 * password and nothing cached on disk. A human key (404) or any fetch/unwrap
 * failure returns undefined (the password path is the fallback).
 */
async function unlockFromMachineKey(
  base: string,
  apiKey: string,
  workspaceId: string,
  wrappedKey: string,
  fetchImpl: typeof fetch,
  sessionToken?: string,
): Promise<{ provider: CliCryptoProvider; masterKey: MasterCryptoKey } | undefined> {
  try {
    const response = await fetchImpl(`${base}/api/api-keys/self/custody`, {
      headers: { "x-api-key": apiKey },
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { salt: string; wrappedMaster: string };
    const machineKey = await importMasterKey(deriveMachineKey(apiKey, b64uDecode(body.salt)));
    const unwrapped = await unwrapWorkspaceKey(machineKey, body.wrappedMaster);
    // unwrapWorkspaceKey imports its result with workspace-key usages
    // (encrypt/decrypt); the master must ALSO unwrap — re-import the raw
    // bytes with the master usages (the recovery path never needs this: it
    // only re-WRAPS the master).
    const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", unwrapped as never));
    const masterKey = await importMasterKey(raw);
    return {
      provider: await workspaceCryptoFromMaster(masterKey, wrappedKey, {
        base,
        apiKey,
        ...(sessionToken !== undefined ? { sessionToken } : {}),
        workspaceId,
        fetchImpl,
      }),
      masterKey,
    };
  } catch {
    return undefined;
  }
}

export type MasterCryptoKey = Parameters<typeof unwrapWorkspaceKey>[0];

/**
 * Doctor's custody probe: does THIS credential carry machine custody (the
 * wrapped master answers to a key derived from the API key itself — no
 * password, no cache)? Advisory-only boolean; never throws.
 */
export async function probeMachineCustody(base: string, apiKey: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(`${base}/api/api-keys/self/custody`, {
      headers: { "x-api-key": apiKey },
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { salt: string; wrappedMaster: string };
    const machineKey = await importMasterKey(deriveMachineKey(apiKey, b64uDecode(body.salt)));
    await unwrapWorkspaceKey(machineKey, body.wrappedMaster);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the account master key via cache → machine-key custody → password unlock (caching on password success). */
export async function resolveAccountMasterKey(options: {  base: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  statePath?: string;
  stateKey?: string;
}): Promise<{ key: MasterCryptoKey; bytes: Uint8Array; source: KeySource }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    const cached = cachedMasterKey(options.statePath, options.stateKey);
    if (cached !== undefined) {
      try {
        const key = await importMasterKey(b64uDecode(cached.bytes));
        return { key, bytes: b64uDecode(cached.bytes), source: "cache" };
      } catch {
        // Stale cache falls through.
      }
    }
  }
  try {
    const response = await fetchImpl(`${options.base}/api/api-keys/self/custody`, {
      headers: { "x-api-key": options.apiKey },
    });
    if (response.ok) {
      const body = (await response.json()) as { salt: string; wrappedMaster: string };
      const machineKey = await importMasterKey(deriveMachineKey(options.apiKey, b64uDecode(body.salt)));
      const unwrapped = await unwrapWorkspaceKey(machineKey, body.wrappedMaster);
      const bytes = await exportRaw(unwrapped);
      return { key: await importMasterKey(bytes), bytes, source: "machine" };
    }
  } catch {
    // Machine custody miss falls through to password.
  }
  const email = process.env.NOTEES_EMAIL;
  const password = process.env.NOTEES_PASSWORD;
  if (email === undefined || email.length === 0 || password === undefined || password.length === 0) {
    throw new CliError(
      EXIT.auth,
      "account master key unavailable — set NOTEES_EMAIL and NOTEES_PASSWORD (or run `notees auth unlock`)",
    );
  }
  const kdfRecord = await fetchKdfRecord(options.base, options.apiKey, fetchImpl);
  const { key, bytes } = await unwrapMasterKeyWithBytes(password, kdfRecord);
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    try {
      storeCachedMasterKey(options.statePath, options.stateKey, b64uEncode(bytes));
    } catch {
      // Best-effort cache write.
    }
  }
  return { key, bytes, source: "password" };
}

/** Build the full multi-epoch `WorkspaceKeyring` (opening 60B master wraps + 92B X25519 sealed wraps). */
export async function workspaceKeyringFromMaster(
  masterKey: MasterCryptoKey,
  conn: { base: string; apiKey: string; workspaceId: string; fetchImpl?: typeof fetch },
): Promise<WorkspaceKeyring> {
  const fetchImpl = conn.fetchImpl ?? fetch;
  const headers = { "x-api-key": conn.apiKey };
  let seed: Uint8Array | null = null;
  const kpRes = await fetchImpl(`${conn.base}/api/auth/me/keys`, { headers }).catch(() => null);
  if (kpRes !== null && kpRes.ok) {
    const kp = (await kpRes.json()) as { wrappedPrivateKey: string };
    try {
      seed = await exportRaw(await unwrapWorkspaceKey(masterKey, kp.wrappedPrivateKey));
    } catch {
      seed = null;
    }
  }
  const keysRes = await fetchImpl(
    `${conn.base}/api/workspaces/${encodeURIComponent(conn.workspaceId)}/keys`,
    { headers },
  ).catch(() => null);
  if (keysRes !== null && keysRes.ok) {
    const body = (await keysRes.json()) as { activeEpoch: number; keys: Array<{ epoch: number; wrappedKey: string }> };
    if (body.keys.length > 0) {
      const epochKeys = new Map<number, MasterCryptoKey>();
      for (const row of body.keys) {
        if (b64uDecode(row.wrappedKey).length === SEALED_KEY_RAW_BYTES) {
          if (seed === null) throw new CliError(EXIT.auth, "account keypair unavailable for sealed workspace key");
          epochKeys.set(row.epoch, await importWorkspaceKey(await openSealedKey(seed, row.wrappedKey)));
        } else {
          epochKeys.set(row.epoch, await unwrapWorkspaceKey(masterKey, row.wrappedKey));
        }
      }
      if (!epochKeys.has(body.activeEpoch)) {
        throw new CliError(EXIT.auth, `active key epoch ${body.activeEpoch} missing from member keyring`);
      }
      return { activeEpoch: body.activeEpoch, epochKeys };
    }
  }
  const single = await fetchImpl(
    `${conn.base}/api/workspaces/${encodeURIComponent(conn.workspaceId)}/key`,
    { headers },
  );
  if (!single.ok) throw new CliError(EXIT.auth, `workspace ${conn.workspaceId} has no readable wrapped key`);
  const row = (await single.json()) as { wrappedKey: string };
  return { activeEpoch: 0, epochKeys: new Map([[0, await unwrapWorkspaceKey(masterKey, row.wrappedKey)]]) };
}

/** Provision the account X25519 keypair (`GET/PUT /api/auth/me/keys`) when absent. */
export async function ensureAccountPrivateSeed(
  client: { server: string; apiKey: string },
  masterKey: MasterCryptoKey,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const headers = { "x-api-key": client.apiKey, "content-type": "application/json" };
  const existing = await fetchImpl(`${client.server}/api/auth/me/keys`, { headers });
  if (existing.ok) {
    const body = (await existing.json()) as { wrappedPrivateKey: string };
    return exportRaw(await unwrapWorkspaceKey(masterKey, body.wrappedPrivateKey));
  }
  if (existing.status !== 404) throw new CliError(EXIT.auth, `account keypair fetch failed (${existing.status})`);
  const pair = await generateKeyDistributionKeypair();
  const put = await fetchImpl(`${client.server}/api/auth/me/keys`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      publicKey: b64uEncode(pair.publicKey),
      wrappedPrivateKey: await wrapWorkspaceKey(masterKey, await importWorkspaceKey(pair.privateKey)),
    }),
  });
  if (!put.ok && put.status !== 409) throw new CliError(EXIT.auth, `account keypair install failed (${put.status})`);
  return pair.privateKey;
}

async function exportRaw(key: MasterCryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", key as never));
}

/**
 * Unwrap the workspace key(s) with the account master key and build the
 * envelope crypto provider. Fetches every epoch wrap held by this member
 * (`GET /workspaces/:id/keys`) — 92-byte wraps open with the account X25519
 * seed (`GET /auth/me/keys`, itself master-wrapped), 60-byte wraps open
 * directly under the master. Falls back to the single `/key` wrap (epoch 0)
 * when the workspace has no per-member keyring rows.
 */
async function workspaceCryptoFromMaster(
  masterKey: MasterCryptoKey,
  wrappedKey: string,
  conn?: KeyringConn,
): Promise<CliCryptoProvider> {
  if (conn !== undefined) {
    const headers = { "x-api-key": conn.apiKey };
    const accountHeaders = { "x-api-key": conn.sessionToken ?? conn.apiKey };
    let seed: Uint8Array | null = null;
    const kpRes = await conn.fetchImpl(`${conn.base}/api/auth/me/keys`, { headers: accountHeaders }).catch(() => null);
    if (kpRes !== null && kpRes.ok) {
      const kp = (await kpRes.json()) as { wrappedPrivateKey: string };
      try {
        seed = await exportRaw(await unwrapWorkspaceKey(masterKey, kp.wrappedPrivateKey));
      } catch {
        seed = null;
      }
    }
    const keysRes = await conn
      .fetchImpl(`${conn.base}/api/workspaces/${encodeURIComponent(conn.workspaceId)}/keys`, { headers })
      .catch(() => null);
    if (keysRes !== null && keysRes.ok) {
      const body = (await keysRes.json()) as {
        activeEpoch: number;
        keys?: Array<{ epoch: number; wrappedKey: string }>;
      };
      const rows = Array.isArray(body.keys) ? body.keys : [];
      if (rows.length > 0) {
        const epochKeys = new Map<number, MasterCryptoKey>();
        for (const row of rows) {
          if (b64uDecode(row.wrappedKey).length === SEALED_KEY_RAW_BYTES) {
            if (seed === null) {
              throw new CliError(EXIT.auth, `workspace key epoch ${row.epoch} is X25519-sealed but the account keypair could not be opened`);
            }
            epochKeys.set(row.epoch, await importWorkspaceKey(await openSealedKey(seed, row.wrappedKey)));
          } else {
            epochKeys.set(row.epoch, await unwrapWorkspaceKey(masterKey, row.wrappedKey));
          }
        }
        if (!epochKeys.has(body.activeEpoch)) {
          throw new CliError(EXIT.auth, `workspace active key epoch ${body.activeEpoch} is missing from this member's keyring`);
        }
        const keyFor = (epoch: number): MasterCryptoKey => {
          const key = epochKeys.get(epoch);
          if (key === undefined) throw new CliError(EXIT.auth, `missing workspace key for epoch ${epoch}`);
          return key;
        };
        return withAssetCrypto(
          keyringCryptoProvider({ activeEpoch: body.activeEpoch, epochKeys }),
          async (epoch) => keyFor(epoch),
          () => body.activeEpoch,
        );
      }
    }
  }
  const workspaceKey = await importWorkspaceKey(await exportRaw(await unwrapWorkspaceKey(masterKey, wrappedKey)));
  return withAssetCrypto(keyCryptoProvider(workspaceKey), async () => workspaceKey, () => 0);
}

/**
 * Sync/bootstrap failures map onto the CLI exit-code contract: only a typed
 * `network_error` TransportError (a rejected fetch — DNS/refused/abort/TLS)
 * is exit 5; an HTTP answer maps by status (401/403 → auth, else domain),
 * and anything thrown locally (an engine/apply TypeError included) is a
 * domain failure, never misreported as "cannot reach server".
 */
export function mapSyncError(error: unknown, server: string): CliError {
  if (error instanceof TransportError) {
    if (error.code === "network_error" || error.status === 0) {
      return new CliError(EXIT.network, `cannot reach server at ${server} (${error.message})`, { code: error.code });
    }
    const exitCode = error.status === 401 || error.status === 403 ? EXIT.auth : EXIT.domain;
    return new CliError(exitCode, `sync failed: ${error.message}`, { status: error.status, code: error.code });
  }
  if (error instanceof CliError) return error;
  return new CliError(EXIT.domain, `sync failed locally: ${error instanceof Error ? error.message : String(error)}`);
}

/**
 * The one-shot write-ack barrier's failure: map an unacknowledged push
 * outcome onto the exit-code contract (quarantined/409 → conflict,
 * 401/403 → auth, other non-transient 4xx → domain, everything else —
 * network/5xx/timeout/429/408 → network). The write itself is durable in
 * the outbox; the message says so.
 */
export function pushAckError(outcome: SyncPushOutcome): CliError {
  const rawStatus = (outcome.error as { status?: unknown } | undefined)?.status;
  const status = typeof rawStatus === "number" ? rawStatus : undefined;
  const exitCode =
    outcome.quarantinedIds.length > 0
      ? EXIT.conflict
      : status === 401 || status === 403
        ? EXIT.auth
        : status === 409
          ? EXIT.conflict
          : status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429
            ? EXIT.domain
            : EXIT.network;
  return new CliError(
    exitCode,
    `relay did not acknowledge ${outcome.pendingIds.length} local write(s) — the write is saved locally in the durable outbox and syncs on the next successful \`notees sync\``,
    {
      acknowledged: false,
      acknowledgedIds: outcome.acknowledgedIds,
      pendingIds: outcome.pendingIds,
      quarantinedIds: outcome.quarantinedIds,
    },
  );
}

/** Fetch wrapper for coordination routes: a rejected fetch is exit 5 with its cause. */
async function fetchOrNetworkError(fetchImpl: typeof fetch, url: string, init: RequestInit, base: string): Promise<Response> {
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError(EXIT.network, `cannot reach server at ${base} (${reason})`);
  }
}

interface CustodyProbe {
  keyed: boolean;
  wrappedKey?: string;
}

/**
 * Custody detection, plus the wrapped key when this credential may read it.
 * A user credential answers the key endpoint 200 (wrapped key present) or
 * 404 ("no workspace key stored" — E2EE is the only mode, so the workspace
 * is keyed by definition and the custody error below names the unlock
 * path); an operator credential gets 403 by design — the relay snapshot
 * meta's `sealed` flag is the fallback signal (a sealed checkpoint only
 * exists when a keyed client produced it; an unsealed one is a pre-E2EE
 * legacy row and the open path refuses with the migrate-e2ee remediation).
 * The KDF record is NOT fetched here: it only exists for the password path
 * (an /auth/unlock round-trip wasted on every cache hit).
 */
async function probeCustody(
  base: string,
  apiKey: string,
  workspaceId: string,
  fetchImpl: typeof fetch,
): Promise<CustodyProbe> {
  const headers = { "x-api-key": apiKey };
  let networkFailure: CliError | null = null;
  const keyResponse = await fetchOrNetworkError(
    fetchImpl,
    `${base}/api/workspaces/${encodeURIComponent(workspaceId)}/key`,
    { headers },
    base,
  ).catch((error: unknown) => {
    if (error instanceof CliError && error.exitCode === EXIT.network) {
      networkFailure = error;
      return null;
    }
    throw error;
  });
  if (keyResponse !== null && keyResponse.ok) {
    const body = (await keyResponse.json()) as { wrappedKey: string };
    return { keyed: true, wrappedKey: body.wrappedKey };
  }
  if (keyResponse !== null && keyResponse.status === 401) {
    // The credential itself is rejected — fail loud as auth (there is no
    // keyless mode to fall back to).
    throw new CliError(EXIT.auth, "authentication failed — the server rejected this credential");
  }
  if (keyResponse !== null && keyResponse.status === 403) {
    // Operator (or anonymous) principal: keys are user custody. A sealed
    // snapshot is the honest keyed signal available to this credential.
    const statsResponse = await fetchImpl(
      `${base}/api/relay/v2/snapshot?workspaceId=${encodeURIComponent(workspaceId)}`,
      { headers },
    ).catch(() => null);
    const sealed =
      statsResponse !== null && statsResponse.ok
        ? ((await statsResponse.json()) as { sealed?: boolean }).sealed === true
        : false;
    return { keyed: sealed };
  }
  if (keyResponse === null) {
    // The probe itself could not reach the server — network truth loud,
    // not a silent keyless guess (there is no keyless mode).
    throw networkFailure ?? new CliError(EXIT.network, `cannot reach server at ${base} (connection failed)`);
  }
  // Any other non-OK (404 "no workspace key stored" or unexpected): the
  // workspace is keyed by definition (E2EE is the only mode); without a
  // readable wrap the custody error below names the unlock path.
  return { keyed: true };
}

/** /auth/unlock re-derives the kdf record for the account password. */
async function fetchKdfRecord(base: string, apiKey: string, fetchImpl: typeof fetch): Promise<KdfRecord> {
  const email = process.env.NOTEES_EMAIL;
  const password = process.env.NOTEES_PASSWORD;
  if (email === undefined || email.length === 0 || password === undefined || password.length === 0) {
    // The caller's fail-loud message names the env pair; this guard only
    // keeps the probe total (kdfRecord undefined → the open path refuses).
    return undefined as unknown as KdfRecord;
  }
  const response = await fetchImpl(`${base}/api/auth/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) {
    throw new CliError(
      response.status === 401 || response.status === 403 ? EXIT.auth : EXIT.domain,
      `cannot re-derive the master key (/auth/unlock answered HTTP ${response.status}) — check NOTEES_EMAIL / NOTEES_PASSWORD`,
    );
  }
  const body = (await response.json()) as { kdf: KdfRecord };
  return body.kdf;
}

export class LocalWorkspace {
  /** Set when a push left unacknowledged local writes — callers surface it on stderr. */
  pushWarning: string | null = null;
  /** Separate durable outbox persistence (never inside projection DB). */
  readonly outboxPersistence: SqliteOutboxPersistence;
  /** Most recent push outcome snapshot (real relay ack ids). */
  lastPushOutcome: SyncPushOutcome | null = null;
  /**
   * Set when the open took the best-effort offline branch and served the last
   * synced store after a FAILED bootstrap sync: a read miss may be staleness,
   * not absence, and the 404 says so (`stale: true` in the error details).
   */
  bootstrapSyncError: string | null = null;
  /** The forced re-sync error after a read miss (absence is unprovable then). */
  private missSyncError: string | null = null;
  /**
   * How the envelope crypto was resolved ("cache" = the cached master key
   * answered, "password" = NOTEES_EMAIL/PASSWORD re-derived it); null only
   * when the best-effort offline path served the last synced store with
   * custody unresolved. `notees auth unlock` reports it so the operator sees
   * whether the cache engaged.
   */
  keySource: KeySource | null = null;
  private cursorSeq = 0;
  private restoreEpoch = 0;
  private readonly mirrorChangeListeners = new Set<() => void>();
  private readonly mirrorEnvelopeListeners = new Set<(envelope: Envelope) => void>();

  constructor(
    readonly options: LocalWorkspaceOptions,
    readonly store: Store,
    private readonly transport: HttpTransport,
    private readonly clock: Clock,
    private crypto: CliCryptoProvider | undefined,
    private readonly refreshCrypto?: () => Promise<CliCryptoProvider>,
  ) {
    this.writeBarrier = options.writeBarrier !== false;
    const outboxPath =
      options.outboxPath ??
      join(options.outboxDir ?? join(dirname(options.storeDir), "outbox"), `${options.workspaceId}.db`);
    mkdirSync(dirname(outboxPath), { recursive: true });
    this.outboxPersistence = new SqliteOutboxPersistence(betterSqlite3Backend(outboxPath).open());
  }

  /** Engine bootstrap + one sync cycle (mirrors the web client's bootstrap). */
  async bootstrap(): Promise<void> {
    const engine = this.engine;
    // Seed cached offline fallback watermarks from disk before the cycle so a
    // failed first sync that falls back to bestEffortSync still reports the
    // store's real persisted cursor rather than 0.
    const persisted = this.store.database
      .prepare("SELECT value FROM app_meta WHERE key = ?")
      .get(`sync:${this.options.workspaceId}:state`) as { value: string } | undefined;
    if (persisted !== undefined) {
      const parsed = JSON.parse(persisted.value) as { cursorSeq?: number; restoreEpoch?: number };
      this.cursorSeq = parsed.cursorSeq ?? 0;
      this.restoreEpoch = parsed.restoreEpoch ?? 0;
    }
    // SyncEngine constructor already rehydrated the durable outbox and ran
    // the idempotent legacy local_op_log migration (copy → verify → marker →
    // cleanup) before this sync cycle.
    const cycle = await engine.sync();
    if (!cycle.pull.success && cycle.pull.error !== undefined) throw cycle.pull.error;
    // Client-side seeding of an EMPTY workspace (every workspace is keyed
    // and client-seeded — the server retired its seed shim in the E2EE-only
    // removal): fixed system-class UUIDs converge across devices.
    if (this.options.seedEmpty !== false && this.storeIsEmpty()) {
      const stamp = (
        opType: string,
        payload: Record<string, unknown>,
        affected?: string[],
      ): Envelope =>
        newEnvelope({
          workspaceId: this.options.workspaceId,
          actorId: this.actorId(),
          deviceId: CLI_DEVICE_ID,
          client: "seed",
          hlc: this.clock.now(),
          affectedNodeIds: affected ?? [],
          opType,
          payload,
          timestamp: new Date().toISOString(),
        });
      for (const envelope of buildSystemSeedEnvelopes(stamp)) {
        engine.enqueue(envelope);
      }
      await engine.push();
    }
    this.cursorSeq = engine.getCursorSeq();
    this.restoreEpoch = engine.getRestoreEpoch();
    const observedHead = engine.getLastObservedHeadSeq();
    if (observedHead !== null && this.cursorSeq < observedHead) {
      this.options.onWarning?.(
        `local projection cursor ${this.cursorSeq} lags relay latestSeq ${observedHead} — results may be incomplete`,
      );
    }
  }

  /** The workspace's E2EE provider (fails loud when custody is unresolved — e.g. the best-effort offline path). */
  requireCrypto(): CliCryptoProvider {
    if (this.crypto === undefined) {
      throw new CliError(EXIT.auth, "workspace key unavailable — run `notees auth unlock` first");
    }
    return this.crypto;
  }

  private engine_: SyncEngine | null = null;
  private wrote = false;
  private writeBarrier: boolean;
  get engine(): SyncEngine {
    if (this.engine_ === null) {
      // E2EE-only: the engine requires the envelope crypto — a session
      // without custody never reaches here (openLocalWorkspace resolves or
      // refuses loud).
      const crypto = this.requireCrypto();
      this.engine_ = new SyncEngine(this.store, this.transport, this.clock, {
        workspaceId: this.options.workspaceId,
        crypto,
        outboxPersistence: this.outboxPersistence,
        callbacks: {
          onSyncPhase: (phase, message) => this.options.onSyncPhase?.(phase, message),
          // Durable local op log recording/clearing is owned by SyncEngine;
          // this callback fans out local envelopes to mirror listeners.
          onEnqueued: (envelope) => {
            for (const listener of this.mirrorEnvelopeListeners) listener(envelope as Envelope);
            this.notifyMirrorChange();
          },
          onBatchApplied: () => this.notifyMirrorChange(),
          onError: (error) => {
            if (error instanceof PrunedRebuildSkippedError || (error as { benign?: boolean }).benign === true) {
              this.reportDiagnostic(error);
              return;
            }
            this.pushWarning = error.message;
          },
          onDiagnostic: (error) => this.reportDiagnostic(error),
          onKeyEpochRotate: () => {
            if (this.refreshCrypto === undefined) return;
            void this.refreshCrypto()
              .then((next) => {
                this.crypto = next;
                this.engine.setCrypto(next);
              })
              .catch((error: unknown) => {
                this.pushWarning = `keyring refresh failed: ${error instanceof Error ? error.message : String(error)}`;
              });
          },
        },
      });
    }
    return this.engine_;
  }

  /** Emit a benign sync diagnostic once per store (every run with --verbose). */
  private reportDiagnostic(error: Error): void {
    const code = (error as { code?: string }).code ?? error.name;
    const key = `notees:cli:diagnostic:${code}`;
    const seen = this.store.database.prepare("SELECT value FROM app_meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    if (seen !== undefined && this.options.verbose !== true) return;
    this.store.database.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)").run(key, "1");
    const summary =
      code === "server_log_pruned"
        ? `${error.message} — expected after compaction; no action needed (your local store and restored snapshot are intact).`
        : error.message;
    this.options.onDiagnostic?.(summary);
  }

  /** Stable per-credential actor attribution (envelope actorId — a uuid). */
  private actorId(): string {
    return deriveUuid(`notees:actor:cli:${this.options.apiKey}:${this.options.workspaceId}`);
  }

  private notifyMirrorChange(): void {
    for (const listener of this.mirrorChangeListeners) listener();
  }

  subscribeMirrorChanges(listener: () => void): () => void {
    this.mirrorChangeListeners.add(listener);
    return () => this.mirrorChangeListeners.delete(listener);
  }

  subscribeMirrorEnvelopes(listener: (envelope: Envelope) => void): () => void {
    this.mirrorEnvelopeListeners.add(listener);
    return () => this.mirrorEnvelopeListeners.delete(listener);
  }

  async mirrorCatchUp(afterCursor: SharedSpaceMirrorCursor): Promise<SharedSpaceMirrorCatchUp> {
    const after = afterCursor === null ? 0 : Number(afterCursor);
    if (!Number.isSafeInteger(after) || after < 0) throw new Error(`invalid shared-space cursor ${String(afterCursor)}`);
    const page = await this.transport.catchUp(after, 1000);
    const crypto = this.requireCrypto();
    const envelopes = await Promise.all(page.envelopes.map((envelope) => crypto.decryptEnvelope(envelope)));
    if (envelopes.length > 0) {
      this.store.applyMany(envelopes, { quarantinePoisonOps: true, deferNotFoundOps: true });
      this.notifyMirrorChange();
    }
    return { envelopes, nextCursor: page.nextAfterSeq ?? afterCursor };
  }

  async mirrorSubmit(envelope: Envelope): Promise<void> {
    await this.submitEnvelope(envelope, { push: false });
  }

  async mirrorFlush(): Promise<void> {
    await this.engine.push();
    await this.engine.sync({ skipSnapshotUpload: true });
    await this.engine.whenRealtimeIdle();
  }

  startMirrorRealtime(): () => void {
    return this.engine.startRealtime();
  }

  async sealAsset(bytes: Uint8Array): Promise<{ iv: Uint8Array; blob: Uint8Array; keyEpoch: number }> {
    return this.requireCrypto().encryptAsset(bytes);
  }

  async openAsset(bytes: Uint8Array, iv: Uint8Array, keyEpoch = 0): Promise<Uint8Array> {
    return this.requireCrypto().decryptAsset(iv, bytes, keyEpoch);
  }

  private storeIsEmpty(): boolean {
    const row = this.store.database.prepare("SELECT COUNT(*) AS n FROM node").get() as { n: number };
    return row.n === 0;
  }

  // --- sync ----------------------------------------------------------------

  /** Pull remote changes now (after a coordination write that bypassed the
   * outbox — the surviving server-side property-schema/binding routes — so
   * the local store observes it within the same session). */
  async refresh(): Promise<void> {
    await this.engine.pull();
  }

  /**
   * One independent push+pull cycle: engine.sync runs BOTH dimensions even
   * when push fails, and pull failure throws (push failure leaves local
   * writes queued and sets pushWarning).
   */
  async sync(): Promise<void> {
    const result = await this.engine.sync({ forceRetry: true });
    this.lastPushOutcome = result.push;
    this.pushWarning = result.push.success
      ? null
      : (result.push.error?.message ?? "relay push incomplete — local writes remain queued in the durable outbox");
  }

  /**
   * Push pending outbox ops. One-shot online sessions (writeBarrier on) FAIL
   * LOUD on an unacknowledged push — a write command's exit code reports this
   * command's relay acknowledgement, never a silent "queued" success;
   * `--offline`, shell, and serve sessions opt out (writeBarrier off) and
   * keep the best-effort `pushWarning` contract.
   */
  async push(): Promise<void> {
    const outcome = await this.pushOutcome();
    this.pushWarning = outcome.success
      ? null
      : (outcome.error?.message ??
        `relay push incomplete (${outcome.pendingIds.length} pending, ${outcome.quarantinedIds.length} quarantined)`);
    if (this.writeBarrier && !outcome.success) {
      throw pushAckError(outcome);
    }
  }

  /** Push outbox via the engine's serialized latch and return real relay ack results (never throws on transport failure). */
  async pushOutcome(): Promise<SyncPushOutcome> {
    const outcome = await runPushForAck(this.engine);
    this.lastPushOutcome = outcome;
    return outcome;
  }

  async serverStats(): Promise<{
    envelopeCount: number;
    latestSeq: number;
    restoreEpoch: number;
    /** Envelopes pruned from this workspace's log (> 0 = fresh devices rebuild tail-only). */
    pruned: number;
    /** Oldest surviving envelope seq in the log (null when empty). */
    oldestSeq: number | null;
  }> {
    const response = await (this.options.fetchImpl ?? fetch)(
      `${this.options.server.replace(/\/+$/, "")}/api/relay/v2/stats?workspaceId=${encodeURIComponent(this.options.workspaceId)}`,
      { headers: { "x-api-key": this.options.apiKey } },
    );
    if (!response.ok) {
      throw new CliError(EXIT.domain, `relay stats answered HTTP ${response.status}`);
    }
    const body = (await response.json()) as {
      envelopeCount: number;
      latestSeq?: number;
      restoreEpoch: number;
      prunedEnvelopeCount?: number;
      oldestSeq?: number | null;
    };
    return {
      envelopeCount: body.envelopeCount,
      latestSeq: body.latestSeq ?? body.envelopeCount,
      restoreEpoch: body.restoreEpoch,
      pruned: body.prunedEnvelopeCount ?? 0,
      oldestSeq: body.oldestSeq ?? null,
    };
  }

  localCursor(): { cursorSeq: number; restoreEpoch: number } {
    if (this.engine_ !== null) {
      return { cursorSeq: this.engine_.getCursorSeq(), restoreEpoch: this.engine_.getRestoreEpoch() };
    }
    return { cursorSeq: this.cursorSeq, restoreEpoch: this.restoreEpoch };
  }

  /** Unacknowledged outbox entries (pending/failed/quarantined, including parked). */
  unpushedCount(): number {
    return this.engine.getOutboxEntries().length + this.engine.getParkedCount();
  }

  /** Count of remote envelopes currently quarantined in the local projection. */
  remoteQuarantinedCount(): number {
    return this.store.quarantinedEnvelopeCount();
  }

  /** Parked unresolved remote dependencies (`pending_dependency`) — separate from remote quarantine and outbox. */
  remoteDeferredCount(): number {
    return this.store.pendingDependencyCount();
  }

  /** Remote materialization health of the local projection (never conflated with local outbox state). */
  projectionHealth(): import("@notees/sync").ProjectionHealth {
    if (this.store.isClosed) return "unavailable";
    if (this.engine_ !== null) return this.engine_.getProjectionHealth();
    return "behind";
  }

  /**
   * Close the session. With the write-ack barrier on (default), a session
   * that authored envelopes pushes through to relay acknowledgement first —
   * unacknowledged intent stays durable in the outbox and the close fails
   * loud with the typed push outcome (`acknowledged`/`pending`/`quarantined`
   * ids) instead of silently deferring. Store and outbox close afterwards.
   */
  async close(): Promise<void> {
    this.mirrorChangeListeners.clear();
    this.mirrorEnvelopeListeners.clear();
    try {
      if (this.writeBarrier && this.wrote && this.engine_ !== null) {
        const outcome = await runPushForAck(this.engine_);
        if (!outcome.success) {
          throw pushAckError(outcome);
        }
      }
    } finally {
      try {
        this.store.close();
      } finally {
        this.outboxPersistence.close();
      }
    }
  }

  /** Sub-command-level `--offline` (e.g. verifiable `property set --offline`): disable the close-time write-ack barrier for this session. */
  optOutWriteBarrier(): void {
    this.writeBarrier = false;
  }

  /** Freshness barrier against the live relay head (throws `FreshnessError` when not `fresh`). */
  async ensureFresh(options?: Parameters<SyncEngine["ensureFresh"]>[0]): Promise<FreshnessTarget> {
    return this.engine.ensureFresh(options);
  }

  /** Synchronous read critical section guarded by the freshness barrier. */
  withFreshRead<T>(work: () => T, target?: FreshnessTarget): T {
    return this.engine.withFreshRead(work, target);
  }

  /** Author envelopes locally then push through to relay acknowledgement. */
  async submitAndAwaitAck(
    envelopes: import("@notees/protocol").Envelope | readonly import("@notees/protocol").Envelope[],
    options?: { requireAcked?: boolean },
  ): Promise<SyncPushOutcome & { verified: boolean }> {
    this.wrote = true;
    return this.engine.submitAndAwaitAck(envelopes, options);
  }

  // --- write seam -----------------------------------------------------------

  /** Stamp one envelope (protocol v3, notees-cli attribution). NOT applied. */
  makeEnvelope(opType: string, payload: Record<string, unknown>, affectedNodeIds: string[]): Envelope {
    return newEnvelope({
      workspaceId: this.options.workspaceId,
      actorId: this.actorId(),
      deviceId: CLI_DEVICE_ID,
      client: CLI_CLIENT,
      hlc: this.clock.now(),
      affectedNodeIds,
      opType,
      payload,
    });
  }

  /** Apply + enqueue a prebuilt envelope; returns real push ack outcome when pushed. */
  async submitEnvelope(
    envelope: Envelope,
    options: {
      push?: boolean | undefined;
    } = {},
  ): Promise<{ envelope: Envelope; pushResult: SyncPushOutcome | null }> {
    this.wrote = true;
    this.engine.enqueue(envelope);
    if (options.push === false) return { envelope, pushResult: null };
    const pushResult = await this.pushOutcome();
    if (this.writeBarrier && !pushResult.success) {
      throw pushAckError(pushResult);
    }
    return { envelope, pushResult };
  }

  /** Atomic bulk enqueue on the engine (outbox intent batch + one store transaction + rollback on failure). */
  enqueueMany(envelopes: Envelope[]): ChangeSummary[] {
    this.wrote = true;
    return this.engine.enqueueMany(envelopes);
  }

  /**
   * Write seam returning the applied `ChangeSummary` and real push ack
   * outcome (`pushResult: null` when not pushed / `--offline`). Persists
   * outbox intent before local echo; local guard rejection rolls back the
   * outbox row and throws loud. Does not fabricate push success.
   */
  async submitWithSummary(
    opType: string,
    payload: Record<string, unknown>,
    affectedNodeIds: string[],
    options: {
      push?: boolean | undefined;
      offline?: boolean | undefined;
    } = {},
  ): Promise<{ envelope: Envelope; summary: ChangeSummary; pushResult: SyncPushOutcome | null }> {
    this.wrote = true;
    const envelope = this.makeEnvelope(opType, payload, affectedNodeIds);
    const summary = this.engine.enqueue(envelope);
    if (options.push === false || options.offline === true) {
      return { envelope, summary, pushResult: null };
    }
    const pushResult = await this.pushOutcome();
    if (!pushResult.success) {
      this.pushWarning =
        pushResult.error?.message ??
        `relay push incomplete (${pushResult.pendingIds.length} pending, ${pushResult.quarantinedIds.length} quarantined)`;
    } else {
      this.pushWarning = null;
    }
    return { envelope, summary, pushResult };
  }

  /**
   * The single content-write seam: stamps, persists to the durable outbox,
   * applies locally, and best-effort pushes (callers requiring relay ack use
   * submitWithSummary/pushOutcome and inspect pushResult). Returns the envelope for compatibility.
   * With the write barrier on (one-shot online default), an unacknowledged
   * push fails loud — the command's exit code reports this command's relay
   * acknowledgement. Verifiable callers (property set) use submitWithSummary
   * directly and map the outcome themselves.
   */
  async submit(
    opType: string,
    payload: Record<string, unknown>,
    affectedNodeIds: string[],
    options: {
      push?: boolean | undefined;
    } = {},
  ): Promise<Envelope> {
    this.wrote = true;
    const { envelope, pushResult } = await this.submitWithSummary(opType, payload, affectedNodeIds, options);
    if (pushResult !== null && this.writeBarrier && !pushResult.success) {
      throw pushAckError(pushResult);
    }
    return envelope;
  }

  // --- read projections (the retired server content API, ported local) ------

  hasObject(id: string): boolean {
    return this.store.getNode(id) !== undefined;
  }

  getObject(id: string): { object: Record<string, unknown> } {
    const row = this.requireNode(id);
    return { object: this.fullObject(row) };
  }

  getChildren(id: string): { children: Record<string, unknown>[] } {
    this.requireNode(id);
    const children = this.store
      .children(id)
      .filter((row) => row.is_active === 1)
      .map((row) => this.fullObject(row));
    return { children };
  }

  /**
   * `getObject` for the CLI read verbs: on a local miss, run ONE forced sync
   * cycle (another client may have landed the envelope after this session's
   * bootstrap) and re-read before concluding absence. A miss whose re-sync
   * also failed says so — a store that could not sync cannot prove absence.
   * The best-effort offline session (custody unresolved) has no engine to
   * retry with; it reports the miss as possibly-stale via `bootstrapSyncError`.
   */
  async getObjectFresh(id: string): Promise<{ object: Record<string, unknown> }> {
    const row = this.store.getNode(id) ?? (await this.retrySyncAfterMiss())(id);
    if (row === undefined) throw this.objectNotFound(id);
    return { object: this.fullObject(row) };
  }

  /** The `getChildren` twin of `getObjectFresh` (same miss → re-sync → re-read). */
  async getChildrenFresh(id: string): Promise<{ children: Record<string, unknown>[] }> {
    let row = this.store.getNode(id);
    if (row === undefined) {
      const retry = await this.retrySyncAfterMiss();
      row = retry(id);
      if (row === undefined) throw this.objectNotFound(id);
    }
    const children = this.store
      .children(id)
      .filter((child) => child.is_active === 1)
      .map((child) => this.fullObject(child));
    return { children };
  }

  /**
   * The forced re-sync behind the *Fresh reads. No-op (returns the plain
   * getter) when custody is unresolved — the engine cannot run without the
   * workspace key. A failed re-sync is recorded on `missSyncError` and
   * surfaces in the final 404 instead of being swallowed.
   */
  private async retrySyncAfterMiss(): Promise<(id: string) => NodeRow | undefined> {
    this.missSyncError = null;
    if (this.crypto !== undefined) {
      try {
        await this.engine.sync();
      } catch (error) {
        this.missSyncError = error instanceof Error ? error.message : String(error);
      }
    }
    return (id: string) => this.store.getNode(id);
  }

  /**
   * The local-miss 404, with the evidence that distinguishes a genuine
   * absence from an inconclusive one: the store's node count + sync cursor,
   * plus `stale: true` (best-effort offline store) or `syncError` (the forced
   * re-sync failed) when absence could not be verified. `details.status`
   * stays 404 so the tolerant `object get --ids` surface keeps working.
   */
  private objectNotFound(id: string): CliError {
    const nodes = (this.store.database.prepare("SELECT COUNT(*) AS n FROM node").get() as { n: number }).n;
    const { cursorSeq } = this.localCursor();
    const qualifiers: string[] = [`local store: ${nodes} nodes, cursor seq ${cursorSeq}`];
    const details: Record<string, unknown> = {
      status: 404,
      localNodes: nodes,
      cursorSeq,
      projectionHealth: this.projectionHealth(),
      remoteDeferred: this.remoteDeferredCount(),
      remoteQuarantined: this.remoteQuarantinedCount(),
    };
    if (this.projectionHealth() !== "fresh") {
      qualifiers.push(`projection health ${this.projectionHealth()}`);
    }
    if (this.bootstrapSyncError !== null) {
      qualifiers.push(`initial sync failed — the store may be stale (${this.bootstrapSyncError})`);
      details.stale = true;
      details.syncError = this.bootstrapSyncError;
    } else if (this.missSyncError !== null) {
      qualifiers.push(`the confirmation sync failed — absence is unproven (${this.missSyncError})`);
      details.syncError = this.missSyncError;
    }
    return new CliError(EXIT.domain, `object ${id} does not exist (${qualifiers.join("; ")})`, details);
  }

  listObjects(query: ListObjectsQuery): { objects: ApiObject[]; nextCursor: string | null } {
    const limit = query.limit ?? 100;
    const clauses = [
      query.trashed === true ? "n.is_active = 0" : "n.is_active = 1",
      "n.workspace_id = ?",
    ];
    const params: unknown[] = [this.options.workspaceId];
    if (query.parent !== undefined) {
      clauses.push("n.parent_id = ?");
      params.push(query.parent);
    }
    if (query.isClass !== undefined) {
      clauses.push("n.is_class = ?");
      params.push(query.isClass ? 1 : 0);
    }
    if (query.isEmbedded !== undefined) {
      clauses.push(
        query.isEmbedded
          ? "n.is_class = 0 AND n.parent_id IS NOT NULL AND n.is_embedded = 1"
          : "n.is_class = 0 AND (n.parent_id IS NULL OR n.is_embedded = 0)",
      );
    }
    if (query.class !== undefined) {
      clauses.push(
        "EXISTS (SELECT 1 FROM class_member_set cm WHERE cm.node_id = n.id AND cm.class_id = ? AND cm.present = 1)",
      );
      params.push(query.class);
    }
    if (query.property !== undefined) {
      const colon = query.property.indexOf(":");
      const schemaId = query.property.slice(0, colon);
      const rawValue = query.property.slice(colon + 1);
      if (!UUID_PATTERN.test(schemaId)) {
        throw new CliError(EXIT.domain, "property filter schema id must be a UUID");
      }
      clauses.push(
        "EXISTS (SELECT 1 FROM property_value pv WHERE pv.node_id = n.id AND pv.property_schema_id = ? AND pv.value = ?)",
      );
      params.push(schemaId, JSON.stringify(rawValue));
    }
    if (query.q !== undefined) {
      const hits = this.store.search(query.q, 10_000);
      if (hits.length === 0) return { objects: [], nextCursor: null };
      clauses.push(`n.id IN (${hits.map(() => "?").join(",")})`);
      params.push(...hits.map((hit) => hit.nodeId));
    }
    if (query.cursor !== undefined && query.cursor.length > 0) {
      clauses.push("n.id > ?");
      params.push(query.cursor);
    }
    const rows = this.store.database
      .prepare(`SELECT n.* FROM node n WHERE ${clauses.join(" AND ")} ORDER BY n.id ASC LIMIT ?`)
      .all(...params, limit + 1) as unknown as NodeRow[];
    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? (page[page.length - 1]?.id ?? null) : null;
    return { objects: page.map((row) => this.nodeToApi(row)), nextCursor };
  }

  searchObjects(query: SearchObjectsQuery): { results: unknown[]; nextCursor: string | null } {
    const page = this.store.searchPage(query.q, {
      limit: query.limit ?? 50,
      cursor: query.cursor ?? null,
    });
    const results = page.hits.flatMap((hit) => {
      const row = this.store.getNode(hit.nodeId);
      if (row === undefined || row.is_active !== 1) return [];
      if (query.isClass !== undefined && (row.is_class === 1) !== query.isClass) return [];
      if (query.isEmbedded !== undefined && (row.is_embedded === 1) !== query.isEmbedded) return [];
      const api = this.nodeToApi(row);
      return [
        {
          id: api.id,
          isClass: api.isClass,
          isEmbedded: api.isEmbedded,
          name: api.name,
          linkTarget: api.linkTarget,
          titleKind: api.titleKind,
          parentId: api.parentId,
          updatedAt: api.updatedAt,
          // The ranking tier rides into the machine surface so consumers can
          // weigh the match — 0–3 direct, 4 parent-name, 5 alias, 6 fuzzy
          // rescue, 7 property fan-out. Never drop it: an unannotated fuzzy
          // page consumed as exact matches is how a cleanup loop once deleted
          // a hundred unrelated nodes.
          tier: hit.tier,
        },
      ];
    });
    return { results, nextCursor: page.nextCursor };
  }

  /** The query language over the local store (compile + execute, no server). */
  runQueryAst(ast: unknown): unknown {
    let parsed;
    try {
      parsed = parseQueryAst(ast);
    } catch (error) {
      throw new CliError(EXIT.domain, `invalid query AST: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      if (parsed.aggregation !== undefined) {
        return runAggregate(this.store, parsed);
      }
      const { ids, rows } = runQuery(this.store, parsed);
      return {
        ids,
        rows: rows.map((row) => {
          const rowAst = JSON.parse((row.content as string | null) ?? "[]") as ContentAst;
          const derived =
            fullTitleOf({
              id: String(row.id),
              isClass: row.is_class as number,
              isEmbedded: row.is_embedded as number,
              contentAst: rowAst,
              classIds: JSON.parse((row.class_ids as string | null) ?? "[]") as string[],
            }) || null;
          const summary: Record<string, unknown> = {
            id: String(row.id),
            isClass: (row.is_class as number) === 1,
            isEmbedded: (row.is_embedded as number) === 1,
            name: derived,
            ...contentLinkHint(rowAst),
            parentId: (row.parent_id as string | null) ?? null,
            createdAt: (row.created_at as string | null) ?? null,
            updatedAt: (row.updated_at as string | null) ?? null,
          };
          if (row.distance !== undefined) summary.distance = row.distance;
          return summary;
        }),
      };
    } catch (error) {
      throw new CliError(
        EXIT.domain,
        `query not supported: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  backlinks(id: string): { nodeId: string; backlinks: unknown[] } {
    this.requireNode(id);
    return { nodeId: id, backlinks: this.store.backlinks(id) };
  }

  effectiveProperties(id: string): { nodeId: string; properties: unknown[] } {
    // No existence gate: the retired route answered [] for an unknown id
    // (getEffectiveProperties over a missing node has no rows) and the
    // workflow planner's convergence checks rely on that leniency.
    const properties = this.store.getEffectiveProperties(id).map((row) => ({
      schemaId: row.propertySchemaId,
      schemaName: row.schema?.name ?? null,
      schemaType: row.schema?.type ?? null,
      elementId: row.elementId,
      idx: row.idx,
      value: row.value,
      metadata: row.metadata,
      source: row.source,
      boundBy: row.boundBy,
      hideWhenEmpty: row.hideWhenEmpty,
    }));
    return { nodeId: id, properties };
  }

  listClasses(): { classes: unknown[] } {
    const classes = this.store.database
      .prepare(
        `SELECT c.id, c.name, c.icon, c.color, c.description,
                n.content AS nodeContent, n.class_ids AS nodeClassIds,
                (SELECT json_group_array(parent_class_id) FROM (
                   SELECT parent_class_id FROM class_extends e
                   WHERE e.class_id = c.id ORDER BY parent_class_id)) AS parentClassIds,
                (SELECT COUNT(*) FROM class_member_set m WHERE m.class_id = c.id AND m.present = 1) AS memberCount
         FROM class c LEFT JOIN node n ON n.id = c.id AND n.is_active = 1
         WHERE c.active = 1`,
      )
      .all() as Array<{
      id: string;
      name: string;
      icon: string | null;
      color: string | null;
      description: string | null;
      nodeContent: string | null;
      nodeClassIds: string | null;
      parentClassIds: string | null;
      memberCount: number;
    }>;
    const listed = classes.map((row) => ({
      id: row.id,
      name: classNameFromNode(row.nodeContent, row.nodeClassIds, row.name),
      icon: row.icon,
      color: row.color,
      description: row.description,
      parentClassIds: JSON.parse(row.parentClassIds ?? "[]") as string[],
      memberCount: row.memberCount,
    }));
    listed.sort(
      (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
    );
    return { classes: listed };
  }

  getClass(id: string): { class: Record<string, unknown>; members: unknown[] } {
    const classRow = this.store.database
      .prepare(
        `SELECT c.id, c.name, c.icon, c.color, c.description,
                n.content AS nodeContent, n.class_ids AS nodeClassIds,
                (SELECT json_group_array(parent_class_id) FROM (
                   SELECT parent_class_id FROM class_extends e
                   WHERE e.class_id = c.id ORDER BY parent_class_id)) AS parentClassIds
         FROM class c LEFT JOIN node n ON n.id = c.id AND n.is_active = 1
         WHERE c.id = ? AND c.active = 1`,
      )
      .get(id) as
      | {
          id: string;
          name: string;
          icon: string | null;
          color: string | null;
          description: string | null;
          nodeContent: string | null;
          nodeClassIds: string | null;
          parentClassIds: string | null;
        }
      | undefined;
    if (classRow === undefined) {
      throw new CliError(EXIT.domain, `class ${id} does not exist`);
    }
    const members = (
      this.store.database
        .prepare(
          `SELECT n.id, n.is_class AS isClass, n.is_embedded AS isEmbedded, n.content, n.class_ids
           FROM class_member_set m JOIN node n ON n.id = m.node_id
           WHERE m.class_id = ? AND m.present = 1 AND n.is_active = 1 ORDER BY n.id`,
        )
        .all(id) as Array<{ id: string; isClass: number; isEmbedded: number; content: string; class_ids: string }>
    ).map((row) => ({
      id: row.id,
      name:
        fullTitleOf({
          id: row.id,
          isClass: row.isClass,
          isEmbedded: row.isEmbedded,
          contentAst: JSON.parse(row.content) as ContentAst,
          classIds: JSON.parse(row.class_ids) as string[],
        }) || null,
      isClass: row.isClass === 1,
      isEmbedded: row.isEmbedded === 1,
    }));
    return {
      class: {
        id: classRow.id,
        name: classNameFromNode(classRow.nodeContent, classRow.nodeClassIds, classRow.name),
        icon: classRow.icon,
        color: classRow.color,
        description: classRow.description,
        parentClassIds: JSON.parse(classRow.parentClassIds ?? "[]") as string[],
      },
      members,
    };
  }

  /**
   * The workspace's property schemas from the LOCAL derived store (the
   * server's projection is content-empty for a sealed log — schema metadata
   * reads are local-first like every content read since the content API
   * retired).
   */
  listPropertySchemas(): { propertySchemas: unknown[] } {
    const rows = this.store.database
      .prepare(
        `SELECT id, name, type, multi, icon, scope_class_ids AS scopeClassIds, validation_rules AS validationRules,
                options, target_class_filter AS targetClassFilter,
                date_precision AS datePrecision, date_qualified AS dateQualified,
                number_pad AS numberPad, number_decimals AS numberDecimals, number_rounding AS numberRounding,
                display, hide_when_empty AS hideWhenEmpty,
                default_value AS defaultValue
         FROM property_schema WHERE active = 1 ORDER BY name, id`,
      )
      .all() as Array<Record<string, unknown>>;
    const schemas = rows.map((row) => ({
      ...row,
      multi: row.multi === 1,
      options: JSON.parse((row.options as string) ?? "null") as unknown,
      scopeClassIds:
        row.scopeClassIds !== null && row.scopeClassIds !== undefined
          ? (JSON.parse(row.scopeClassIds as string) as unknown)
          : null,
      validationRules:
        row.validationRules !== null && row.validationRules !== undefined
          ? (JSON.parse(row.validationRules as string) as unknown)
          : null,
      targetClassFilter:
        row.targetClassFilter !== null && row.targetClassFilter !== undefined
          ? (JSON.parse(row.targetClassFilter as string) as unknown)
          : null,
      datePrecision:
        row.datePrecision === "year" || row.datePrecision === "month" || row.datePrecision === "day"
          ? row.datePrecision
          : null,
      display: row.display === "bullet" || row.display === "inline" ? row.display : null,
      hideWhenEmpty: row.hideWhenEmpty === null || row.hideWhenEmpty === undefined ? null : row.hideWhenEmpty === 1,
      dateQualified:
        row.dateQualified === null || row.dateQualified === undefined ? null : row.dateQualified === 1,
      defaultValue:
        row.defaultValue !== null && row.defaultValue !== undefined
          ? (JSON.parse(row.defaultValue as string) as unknown)
          : null,
    }));
    return { propertySchemas: schemas };
  }

  /** One property schema from the local store (the /property-schemas/:id shape). */
  getPropertySchema(id: string): { propertySchema: Record<string, unknown> } {
    const listed = this.listPropertySchemas().propertySchemas as Array<{ id: string }>;
    const schema = listed.find((row) => row.id === id);
    if (schema === undefined) {
      throw new CliError(EXIT.domain, `property schema ${id} does not exist`);
    }
    return { propertySchema: schema as Record<string, unknown> };
  }

  /** The workspace's feature toggle rows (the local projection of
   * workspace.feature.set — the server's copy skips sealed envelopes, so
   * feature state is local-first like every content read). */
  listFeatures(): { features: Array<{ feature: string; enabled: boolean; settings: unknown }> } {
    const rows = this.store.database
      .prepare("SELECT feature, enabled, settings FROM workspace_feature")
      .all() as Array<{ feature: string; enabled: number; settings: string | null }>;
    return {
      features: rows.map((row) => ({
        feature: row.feature,
        enabled: row.enabled === 1,
        settings: row.settings !== null ? (JSON.parse(row.settings) as unknown) : null,
      })),
    };
  }

  /** One class→property binding row from the local store (the bind/unbind
   * read-back; absent = never bound). */
  classPropertyBinding(
    classId: string,
    propertySchemaId: string,
  ): { propertySchemaId: string; active: boolean; pinned: boolean; showInNodeRows: boolean } | undefined {
    const row = this.store.database
      .prepare(
        "SELECT property_schema_id, active, pinned, show_in_node_rows FROM class_property WHERE class_id = ? AND property_schema_id = ?",
      )
      .get(classId, propertySchemaId) as
      | { property_schema_id: string; active: number; pinned: number; show_in_node_rows: number }
      | undefined;
    if (row === undefined) return undefined;
    return {
      propertySchemaId: row.property_schema_id,
      active: row.active === 1,
      pinned: row.pinned === 1,
      showInNodeRows: row.show_in_node_rows === 1,
    };
  }

  propertyValues(id: string): { propertySchemaId: string; values: unknown[] } {    const nameById = new Map(
      (
        this.store.database.prepare("SELECT id, name FROM node").all() as Array<{
          id: string;
          name: string | null;
        }>
      ).map((row) => [row.id, row.name]),
    );
    const values = visiblePropertyValueRows(this.store.database)
      .filter((row) => row.property_schema_id === id)
      .sort(
        (a, b) =>
          a.node_id.localeCompare(b.node_id) ||
          a.idx - b.idx ||
          (a.id < b.id ? -1 : 1),
      )
      .map((row) => ({
        objectId: row.node_id,
        objectName: nameById.get(row.node_id) ?? null,
        elementId: row.id,
        idx: row.idx,
        value: JSON.parse(row.value) as unknown,
      }));
    return { propertySchemaId: id, values };
  }

  /** Local name→id resolution (the retired GET /resolve?name= branch). */
  resolveName(name: string): { name: string | null; id: string; isClass: boolean; isEmbedded: boolean; parentId: string | null } {
    const wanted = name.toLowerCase();
    for (const hit of this.store.search(name, 100)) {
      const row = this.store.getNode(hit.nodeId);
      if (row === undefined || row.is_active !== 1) continue;
      const api = this.nodeToApi(row);
      const aliases = this.store.scalarPropertyValues(hit.nodeId, SYSTEM_PROPERTY_UUIDS.alias);
      const matchesName = (api.name ?? "").toLowerCase() === wanted;
      const matchesAlias = aliases.some((alias) => alias.toLowerCase() === wanted);
      if (matchesName || matchesAlias) {
        const resolvedId = this.store.resolveAlias(hit.nodeId);
        const resolved = this.nodeToApi(this.store.getNode(resolvedId)!);
        return {
          name: resolved.name,
          id: resolved.id,
          isClass: resolved.isClass,
          isEmbedded: resolved.isEmbedded,
          parentId: resolved.parentId,
        };
      }
    }
    throw new CliError(EXIT.domain, `no node named "${name}"`);
  }

  // --- write projections ----------------------------------------------------

  private planObjectCreate(body: Record<string, unknown>): {
    id: string;
    opType: "object.create" | "class.create";
    payload: Record<string, unknown>;
  } {
    const { id, name, contentAst, isClass, isEmbedded, parentId, classIds } = body as {
      id?: string;
      name?: string;
      contentAst?: unknown;
      isClass?: boolean;
      isEmbedded?: boolean;
      parentId?: string;
      classIds?: string[];
    };
    const objectId = id ?? newObjectId();
    if (typeof objectId !== "string" || !UUID_PATTERN.test(objectId)) {
      throw new CliError(EXIT.usage, `invalid object id "${String(objectId)}" — expected a UUID`);
    }
    if (body.id !== undefined && this.store.getNode(objectId) !== undefined) {
      throw new CliError(EXIT.conflict, `object ${objectId} already exists`);
    }
    const initialText =
      name !== undefined && contentAst === undefined ? [{ type: "text", text: name }] : undefined;
    if (isClass === true) {
      if (parentId !== undefined || (classIds ?? []).length > 0 || isEmbedded !== undefined) {
        throw new CliError(EXIT.domain, "isClass cannot combine with parentId, classIds, or isEmbedded (classes are roots)");
      }
      return {
        id: objectId,
        opType: "class.create",
        payload: {
          classId: objectId,
          ...(initialText !== undefined ? { contentAst: initialText } : {}),
          ...(contentAst !== undefined ? { contentAst } : {}),
        },
      };
    }
    return {
      id: objectId,
      opType: "object.create",
      payload: {
        objectId,
        ...(isEmbedded !== undefined ? { isEmbedded } : {}),
        ...(initialText !== undefined ? { contentAst: initialText } : {}),
        ...(contentAst !== undefined ? { contentAst } : {}),
        classIds: classIds ?? [],
        ...(parentId !== undefined ? { parentId } : {}),
      },
    };
  }

  /** object.create / class.create from the retired REST create body. */
  async createObject(
    body: Record<string, unknown>,
    options: { push?: boolean | undefined } = {},
  ): Promise<{ id: string; object: unknown }> {
    const plan = this.planObjectCreate(body);
    await this.submit(plan.opType, plan.payload, [plan.id], options);
    return { id: plan.id, object: this.fullObject(this.requireNode(plan.id)) };
  }

  private resolvePropertySchemaForWrite(ref: string): { id: string; name: string; type: string; multi: boolean; options: Array<{ id: string; label: string }> } {
    const schemas = this.listPropertySchemas().propertySchemas as Array<{
      id: string;
      name: string;
      type: string;
      multi: boolean;
      options: Array<{ id: string; label: string }> | null;
    }>;
    const matches = UUID_PATTERN.test(ref)
      ? schemas.filter((schema) => schema.id === ref)
      : schemas.filter((schema) => schema.name.toLowerCase() === ref.trim().toLowerCase());
    if (matches.length === 0) {
      throw new CliError(EXIT.usage, `no property schema named "${ref}" (pass a schema id, or one of the listed names)`);
    }
    if (matches.length > 1) {
      throw new CliError(EXIT.usage, `property schema name "${ref}" is ambiguous — pass a schema id`);
    }
    const schema = matches[0]!;
    return { ...schema, options: schema.options ?? [] };
  }

  private resolveSelectElements(
    schema: { id: string; name: string; options: Array<{ id: string; label: string }> },
    raw: unknown,
  ): string[] {
    const elements = Array.isArray(raw) ? raw : [raw];
    return elements.map((element) => {
      if (typeof element !== "string" || element.length === 0) {
        throw new CliError(EXIT.usage, `${schema.name}: select values are option ids or option labels`);
      }
      if (schema.options.some((option) => option.id === element)) return element;
      const byLabel = schema.options.filter((option) => option.label.toLowerCase() === element.toLowerCase());
      if (byLabel.length === 1) return byLabel[0]!.id;
      const available = schema.options.map((option) => `${option.label} (${option.id})`).join(", ") || "none";
      throw new CliError(
        EXIT.usage,
        `${schema.name}: "${element}" matches no stored option — pass an option id or one of the labels (${available})`,
      );
    });
  }

  /**
   * Atomic bulk create: every node (plus its optional `properties` map of
   * schema id/name → value) plans and applies inside ONE SQLite transaction
   * (projection rows + durable local op log commit together, or roll back
   * completely on the first invalid node/property), then pushes once.
   */
  async createObjectsAtomic(
    bodies: Record<string, unknown>[],
    options: { push?: boolean | undefined } = {},
  ): Promise<Array<{ id: string; object: unknown }>> {
    const envelopes: Envelope[] = [];
    const plans = bodies.map((body) => {
      const plan = this.planObjectCreate(body);
      envelopes.push(this.makeEnvelope(plan.opType, plan.payload, [plan.id]));
      if (body.properties !== undefined) {
        if (typeof body.properties !== "object" || body.properties === null || Array.isArray(body.properties)) {
          throw new CliError(EXIT.usage, `properties for ${plan.id} must be an object of schema id/name → value`);
        }
        for (const [ref, rawValue] of Object.entries(body.properties)) {
          const schema = this.resolvePropertySchemaForWrite(ref);
          const multiValue = schema.multi && schema.type !== "multi_select";
          const values = multiValue && Array.isArray(rawValue) ? rawValue : [rawValue];
          if (schema.type === "multi_select") {
            const ids = this.resolveSelectElements(schema, rawValue);
            envelopes.push(
              this.makeEnvelope("property.set", { objectId: plan.id, propertySchemaId: schema.id, idx: 0, value: ids }, [plan.id]),
            );
            continue;
          }
          if (schema.type === "select") {
            if (Array.isArray(rawValue)) {
              throw new CliError(EXIT.usage, `${schema.name}: single-select takes one option id or label`);
            }
            const [id] = this.resolveSelectElements(schema, rawValue);
            envelopes.push(
              this.makeEnvelope("property.set", { objectId: plan.id, propertySchemaId: schema.id, idx: 0, value: id }, [plan.id]),
            );
            continue;
          }
          for (const [idx, value] of values.entries()) {
            envelopes.push(
              this.makeEnvelope("property.set", { objectId: plan.id, propertySchemaId: schema.id, idx, value }, [plan.id]),
            );
          }
        }
      }
      return plan;
    });
    this.store.database.transaction(() => {
      this.wrote = true;
      this.engine.enqueueMany(envelopes);
    })();
    if (options.push !== false) await this.push();
    return plans.map((plan) => ({ id: plan.id, object: this.fullObject(this.requireNode(plan.id)) }));
  }

  /** object.update from the retired REST patch body. */
  async updateObject(
    id: string,
    body: Record<string, unknown>,
    options: { push?: boolean | undefined } = {},
  ): Promise<{ object: unknown }> {
    const node = this.requireNode(id);
    let payload: Record<string, unknown> = { objectId: id, ...body };
    if (Array.isArray(body.contentAst) && node.is_class === 0) {
      const textSplice = this.store.getTextSplice(id, body.contentAst as ContentAst);
      if (textSplice !== null) payload = { ...payload, textSplice };
    }
    await this.submit("object.update", payload, [id], options);
    return { object: this.fullObject(this.requireNode(id)) };
  }

  async deleteObject(id: string, options: { permanent?: boolean }): Promise<{ id: string; deleted: boolean; permanent: boolean }> {
    this.requireNode(id);
    const permanent = options.permanent === true;
    await this.submit("object.delete", { objectId: id, permanent }, [id]);
    return { id, deleted: true, permanent };
  }

  /** The trash-empty preview: soft-trashed roots carrying a live node row. */
  trashedRootCount(): number {
    return (
      this.store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM trash t JOIN node nd ON nd.id = t.node_id WHERE t.is_permanent = 0",
        )
        .get() as { n: number }
    ).n;
  }

  /**
   * Empty the trash — emit the `trash.empty` op (the web Trash hub's "Empty
   * trash" gesture): at apply time every soft-trashed subtree is permanently
   * deleted, the whole subtree riding each root like `object.delete
   * {permanent: true}`. The set is apply-time, not authored — the envelope
   * stays tiny at any trash size.
   */
  async emptyTrash(): Promise<{ emptied: number }> {
    const emptied = this.trashedRootCount();
    await this.submit("trash.empty", {}, []);
    return { emptied };
  }

  /**
   * Batched content read for table listings: one query for every id (the
   * listing projection carries no contentAst, and deriving display names for
   * a big listing one `getObject` per row is minutes at trash scale).
   */
  contentsFor(ids: string[]): Map<string, ContentAst> {
    const found = new Map<string, ContentAst>();
    if (ids.length === 0) return found;
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.store.database
      .prepare(`SELECT id, content FROM node WHERE id IN (${placeholders})`)
      .all(...ids) as { id: string; content: string | null }[];
    for (const row of rows) {
      found.set(row.id, JSON.parse(row.content ?? "[]") as ContentAst);
    }
    return found;
  }

  /**
   * Exact-twin clusters — the mass-duplication audit (read-only). Live
   * non-class nodes sharing a parent, an identical class/tag set, and
   * identical stored content: the shape a bulk import with a broken
   * find-or-create mints (thousands of identical classified nodes in
   * minutes — the live incident class this audit exists for). The
   * preventive alternative (a create-time applier guard) is rejected by
   * design: exact twins are a legitimate product operation (clone, template
   * instantiation, recurrence detach), so the shield is detection — this
   * scan plus `object merge` to collapse a cluster.
   */
  duplicateClusters(options: { minCluster?: number } = {}): {
    clusters: Array<{
      parentId: string | null;
      content: string;
      classIds: string[];
      tagIds: string[];
      count: number;
      nodes: Array<{ id: string; createdAt: string | null }>;
    }>;
  } {
    const minCluster = Math.max(2, options.minCluster ?? 2);
    const groups = this.store.database
      .prepare(
        `SELECT parent_id AS parentId, content, COUNT(*) AS n
         FROM node
         WHERE is_class = 0 AND is_active = 1 AND content NOT IN ('', '[]', '""')
         GROUP BY parent_id, content
         HAVING COUNT(*) >= 2
         ORDER BY n DESC, parent_id, content`,
      )
      .all() as { parentId: string | null; content: string; n: number }[];
    const clusters: Array<{
      parentId: string | null;
      content: string;
      classIds: string[];
      tagIds: string[];
      count: number;
      nodes: Array<{ id: string; createdAt: string | null }>;
    }> = [];
    for (const group of groups) {
      const rows = this.store.database
        .prepare(
          `SELECT id, class_ids AS classIds, tag_ids AS tagIds, created_at AS createdAt
           FROM node
           WHERE is_class = 0 AND is_active = 1 AND parent_id IS ? AND content = ?
           ORDER BY id`,
        )
        .all(group.parentId, group.content) as {
        id: string;
        classIds: string;
        tagIds: string;
        createdAt: string | null;
      }[];
      // Sub-group by the class/tag set: membership is a set, never an order.
      const bySet = new Map<
        string,
        { classIds: string[]; tagIds: string[]; nodes: Array<{ id: string; createdAt: string | null }> }
      >();
      for (const row of rows) {
        const classIds = (JSON.parse(row.classIds) as string[]).sort();
        const tagIds = (JSON.parse(row.tagIds) as string[]).sort();
        const key = `${classIds.join(",")}#${tagIds.join(",")}`;
        let bucket = bySet.get(key);
        if (bucket === undefined) {
          bucket = { classIds, tagIds, nodes: [] };
          bySet.set(key, bucket);
        }
        bucket.nodes.push({ id: row.id, createdAt: row.createdAt });
      }
      for (const cluster of bySet.values()) {
        if (cluster.nodes.length >= minCluster) {
          clusters.push({
            parentId: group.parentId,
            content: group.content,
            classIds: cluster.classIds,
            tagIds: cluster.tagIds,
            count: cluster.nodes.length,
            nodes: cluster.nodes,
          });
        }
      }
    }
    return { clusters };
  }

  async restoreObject(id: string): Promise<{ object: unknown }> {
    this.requireNode(id);
    await this.submit("object.restore", { objectId: id }, [id]);
    return { object: this.fullObject(this.requireNode(id)) };
  }

  /** object merge: the store's planMerge, then the plan's ops in order. The
   *  dry run reports the plan's fingerprint; an apply carrying
   *  `expectFingerprint` refuses the stale-state conflict (the library
   *  changed since the preview) with exit 4, never a different merge. */
  async mergeObjects(
    sourceId: string,
    targetId: string,
    options: { dryRun?: boolean; expectFingerprint?: string },
  ): Promise<
    | { dryRun: true; summary: unknown; fingerprint: string }
    | { merged: boolean; targetId: string; summary: unknown }
  > {
    this.requireNode(sourceId);
    let plan;
    try {
      plan = planMerge(this.store.database, sourceId, targetId);
    } catch (error) {
      if (error instanceof MergeGuardError) {
        throw new CliError(EXIT.domain, error.message);
      }
      throw error;
    }
    if (options.dryRun === true) {
      return { dryRun: true, summary: plan.summary, fingerprint: mergePlanFingerprint(plan) };
    }
    if (options.expectFingerprint !== undefined) {
      try {
        assertMergePlanCurrent(plan, options.expectFingerprint);
      } catch (error) {
        if (error instanceof MergeStalePreviewError) {
          throw new CliError(EXIT.conflict, error.message);
        }
        throw error;
      }
    }
    for (const op of plan.ops) {
      await this.submit(op.opType, op.payload, [sourceId, targetId]);
    }
    return { merged: true, targetId, summary: plan.summary };
  }

  async assignClass(objectId: string, classId: string): Promise<{ object: unknown }> {
    const row = this.requireNode(objectId);
    if (row.is_class === 1) {
      throw new CliError(EXIT.domain, "a class node is not a class member (identity is the is_class bit)");
    }
    this.requireClass(classId);
    // The OR-Set add-wins seed rides the re-issued object.create carrier.
    await this.submit("object.create", { objectId, classIds: [classId] }, [objectId]);
    return { object: this.fullObject(this.requireNode(objectId)) };
  }

  async unassignClass(objectId: string, classId: string): Promise<{ object: unknown }> {
    this.requireNode(objectId);
    this.requireClass(classId);
    await this.submit("class.unassign", { objectId, classId }, [objectId]);
    return { object: this.fullObject(this.requireNode(objectId)) };
  }

  async assignTag(objectId: string, tagId: string): Promise<{ object: unknown }> {
    this.requireNode(objectId);
    const tagRow = this.requireNode(tagId);
    if (tagRow.is_class === 1) {
      throw new CliError(EXIT.domain, "a class node is not a tag (tags are pages)");
    }
    await this.submit("object.create", { objectId, tagIds: [tagId] }, [objectId]);
    return { object: this.fullObject(this.requireNode(objectId)) };
  }

  async unassignTag(objectId: string, tagId: string): Promise<{ object: unknown }> {
    this.requireNode(objectId);
    this.requireNode(tagId);
    await this.submit("tag.unassign", { objectId, tagId }, [objectId]);
    return { object: this.fullObject(this.requireNode(objectId)) };
  }

  async setProperty(
    objectId: string,
    body: Record<string, unknown>,
    options: { push?: boolean | undefined } = {},
  ): Promise<{ object: unknown }> {
    this.requireNode(objectId);
    await this.submit("property.set", { objectId, ...body }, [objectId], options);
    return { object: this.fullObject(this.requireNode(objectId)) };
  }

  async unsetProperty(
    objectId: string,
    propertySchemaId: string,
    idx: number,
    options: { push?: boolean | undefined } = {},
  ): Promise<{ object: unknown }> {
    this.requireNode(objectId);
    await this.submit("property.unset", { objectId, propertySchemaId, idx }, [objectId], options);
    return { object: this.fullObject(this.requireNode(objectId)) };
  }

  // --- row projections ------------------------------------------------------

  private requireNode(id: string): NodeRow {
    const row = this.store.getNode(id);
    if (row === undefined) {
      throw this.objectNotFound(id);
    }
    return row;
  }

  private requireClass(id: string): void {
    const row = this.store.database.prepare("SELECT 1 FROM class WHERE id = ? AND active = 1").get(id);
    if (row === undefined) {
      throw new CliError(EXIT.domain, `class ${id} does not exist`);
    }
  }

  /**
   * Render one node's content without marks or JSON syntax: `plain` folds
   * mentions/chips to their current text; `markdown` renders `[[Title]]`
   * mentions (date-chain targets as `[[YYYY]]` / `[[YYYY/MM]]` / `[[YYYY/MM/DD]]`),
   * `[label](href)` links, and hard breaks as newlines.
   */
  renderContentAst(contentAst: ContentAst, format: "plain" | "markdown"): string {
    if (format === "plain") {
      return stringifyContentAst(contentAst, undefined, this.mentionNameResolver())
        .flatMap((token) => (token.type === "text" ? [token.text] : []))
        .join(" ");
    }
    const resolveMention = this.mentionNameResolver();
    return renderContent(contentAst, {
      nameOf: (id) => {
        const parsed = parseDateNodeId(id);
        if (parsed !== null) return dateNodeDisplayLabel(parsed, parsed.precision);
        return resolveMention(id) ?? undefined;
      },
    });
  }

  private nodeToApi(row: NodeRow): ApiObject {
    const resolveMentionName = this.mentionNameResolver();
    const contentAst = contentAstOf(row);
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      isClass: row.is_class === 1,
      isEmbedded: row.is_embedded === 1,
      parentId: row.parent_id,
      classIds: JSON.parse(row.class_ids) as string[],
      tagIds: JSON.parse(row.tag_ids) as string[],
      name:
        fullTitleOf(
          {
            id: row.id,
            isClass: row.is_class,
            isEmbedded: row.is_embedded,
            contentAst,
            classIds: JSON.parse(row.class_ids) as string[],
          },
          undefined,
          resolveMentionName,
        ) || null,
      ...contentLinkHint(contentAst),
      icon: row.icon,
      color: row.color,
      coverAssetId: row.cover_asset_id,
      bannerAssetId: row.banner_asset_id,
      aliasedNodeId: row.aliased_node_id,
      isActive: row.is_active === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      createdBy: row.created_by,
      updatedBy: row.updated_by,
      hlc: { physical: row.hlc_physical, logical: row.hlc_logical },
    };
  }

  /**
   * The store-backed mention resolver: a bare mention's label is its
   * target's CURRENT title, recursive with a path guard so a mention cycle
   * folds to nothing at the loop point instead of hanging.
   */
  private mentionNameResolver(): (targetNodeId: string) => string | null {
    const stmt = this.store.database.prepare("SELECT id, content, class_ids FROM node WHERE id = ?");
    const resolve = (id: string, path: Set<string>): string | null => {
      if (path.has(id)) return null;
      const row = stmt.get(id) as { id: string; content: string | null; class_ids: string | null } | undefined;
      if (row === undefined) return null;
      path.add(id);
      const name = fullTitleOf(
        {
          id: row.id,
          contentAst: (row.content === null ? [] : (JSON.parse(row.content) as ContentAst)) as ContentAst,
          classIds: row.class_ids === null ? [] : (JSON.parse(row.class_ids) as string[]),
        },
        undefined,
        (targetId) => resolve(targetId, path),
      );
      path.delete(id);
      return name === "" ? null : name;
    };
    return (id) => resolve(id, new Set());
  }

  /** The full object projection behind the retired GET /objects/:id. */
  fullObject(row: NodeRow): Record<string, unknown> {
    const resolveMentionName = this.mentionNameResolver();
    const base = this.nodeToApi(row);
    const classes = base.classIds
      .map((classId) => {
        const classRow = this.store.database
          .prepare(
            `SELECT c.id, c.name, c.icon, c.color, n.content AS nodeContent, n.class_ids AS nodeClassIds
             FROM class c LEFT JOIN node n ON n.id = c.id AND n.is_active = 1
             WHERE c.id = ? AND c.active = 1`,
          )
          .get(classId) as
          | { id: string; name: string; icon: string | null; color: string | null; nodeContent: string | null; nodeClassIds: string | null }
          | undefined;
        if (classRow === undefined) return null;
        return {
          id: classRow.id,
          name: classNameFromNode(classRow.nodeContent, classRow.nodeClassIds, classRow.name),
          icon: classRow.icon,
          color: classRow.color,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const tags = base.tagIds
      .map((tagId) => {
        const tagRow = this.store.database
          .prepare("SELECT id, content, class_ids, color FROM node WHERE id = ? AND is_active = 1")
          .get(tagId) as
          | { id: string; content: string | null; class_ids: string | null; color: string | null }
          | undefined;
        if (tagRow === undefined) return null;
        const name =
          fullTitleOf(
            {
              id: tagRow.id,
              isClass: 0,
              isEmbedded: 0,
              contentAst: (tagRow.content === null ? [] : (JSON.parse(tagRow.content) as ContentAst)) as ContentAst,
              classIds: JSON.parse(tagRow.class_ids ?? "[]") as string[],
            },
            undefined,
            resolveMentionName,
          ) || null;
        return { id: tagRow.id, name, color: tagRow.color };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const properties = visiblePropertyValueRows(this.store.database, row.id)
      .map((property) => {
        const schema = this.store.database
          .prepare("SELECT id, name, type FROM property_schema WHERE id = ?")
          .get(property.property_schema_id) as
          | { id: string; name: string; type: string }
          | undefined;
        if (schema === undefined) return null;
        return { property, schema };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort(
        (a, b) =>
          a.schema.name.localeCompare(b.schema.name) ||
          a.property.idx - b.property.idx ||
          (a.property.id < b.property.id ? -1 : 1),
      )
      .map(({ property, schema }) => ({
        schemaId: schema.id,
        schemaName: schema.name,
        schemaType: schema.type,
        elementId: property.id,
        idx: property.idx,
        value: JSON.parse(property.value) as unknown,
        ...(property.metadata !== null ? { metadata: JSON.parse(property.metadata) as unknown } : {}),
      }));
    const contentAst = JSON.parse(row.content) as unknown;
    return { ...base, contentAst, classes, tags, properties };
  }
}

/**
 * Class title read model (title-is-content): the display name derives from
 * the class NODE's content; the registry `name` is a write-side denormalized
 * cache — a fallback only, never the source of truth.
 */
function classNameFromNode(nodeContent: string | null, nodeClassIds: string | null, cachedName: string): string {
  if (nodeContent !== null) {
    const derived = deriveDisplayName({
      id: "",
      isClass: 1,
      isEmbedded: 0,
      contentAst: JSON.parse(nodeContent) as ContentAst,
      classIds: JSON.parse(nodeClassIds ?? "[]") as string[],
    });
    if (derived) return derived;
  }
  return cachedName;
}

/** Fresh object id — uuidv7 by the identity design law. */
function newObjectId(): string {
  return uuidv7();
}
