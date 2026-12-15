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
 * unkeyed (pre-E2EE legacy) workspace is refused with the migrate-e2ee
 * remediation, never served plaintext.
 *
 * The read projections below are the retired server content reads
 * (routes-objects.ts, commit) ported to run over the local derived
 * store — response shapes are byte-compatible with what the REST API
 * returned, so the command layer and `--json` contract are unchanged.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  SYSTEM_PROPERTY_UUIDS,
  buildSystemSeedEnvelopes,
  deriveDisplayName,
  fullTitleOf,
} from "@notees/domain";
import {
  Clock,
  b64uDecode,
  b64uEncode,
  compareHlc,
  decryptAssetBytes,
  deriveMachineKey,
  encryptAssetBytes,
  importMasterKey,
  importWorkspaceKey,
  maxHlc,
  newEnvelope,
  openWorkspaceKeyForRecipient,
  unwrapAccountAgreementPrivateKey,
  unwrapMasterKeyWithBytes,
  unwrapWorkspaceKey,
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
  type NodeRow,
  type SqliteDB,
  type StoreBackend,
} from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import {
  HttpTransport,
  SyncEngine,
  SyncMeta,
  TransportError,
  keyCryptoProvider,
  keyringCryptoProvider,
  type EnvelopeCrypto,
  type SharedSpaceMirrorCatchUp,
  type SharedSpaceMirrorCursor,
  type WorkspaceKeyring,
} from "@notees/sync";

import { ApiClient } from "./client.js";
import { CliError, EXIT } from "./exit-codes.js";
import {
  accountSessionClient,
  fetchWorkspaceCustody,
  readAccountIdentity,
  recipientCustodyFromPage,
  type WorkspaceCustody,
  type WorkspaceKeyPage,
} from "./recipient-custody.js";
import {
  cachedMasterKey,
  cachedWorkspaceCustody,
  storeCachedMasterKey,
  storeCachedWorkspaceCustody,
} from "./state.js";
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
  /** Warning sink for the best-effort path (and future advisory notes). */
  onWarning?: (message: string) => void;
  /** Fresh isolated targets receive only their shared-space bootstrap. */
  seedEmpty?: boolean;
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
 * A file backend for the CLI's short-lived sessions: the stock better-sqlite3
 * backend restores a snapshot onto a TEMP file (right for the browser's
 * disposable worker stores, wrong for a CLI whose whole session is one
 * invocation — the durable store file would never advance, every command
 * would re-restore, and the durable local op log would live on the discarded
 * temp image). This backend writes the serialized image into the REAL file
 * instead, so the store on disk always carries the restored state and the
 * engine's watermark persists where the next invocation reads it.
 */
function durableFileBackend(path: string): StoreBackend {
  const base = betterSqlite3Backend(path);
  return {
    ftsModule: base.ftsModule,
    open: () => base.open(),
    restore(bytes: Uint8Array): SqliteDB {
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(path + suffix, { force: true });
      }
      writeFileSync(path, bytes);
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
  mkdirSync(options.storeDir, { recursive: true });
  const storePath = join(options.storeDir, `${options.workspaceId}.db`);

  // The custody probe needs the server (E2EE-only: no offline keyless
  // guess). A NETWORK failure with an existing store + the best-effort
  // contract serves the last synced projection (offline-first); auth and
  // custody failures stay loud through the normal path.
  let custody: WorkspaceCustody | null = null;
  let custodyOffline = false;
  try {
    const credentialClient = new ApiClient({ server: base, apiKey: options.apiKey, fetchImpl });
    const identityClient =
      options.statePath !== undefined && options.stateKey !== undefined
        ? accountSessionClient(credentialClient, options.statePath, options.stateKey, fetchImpl)
        : credentialClient;
    custody = await probeCustody(base, options.apiKey, options.workspaceId, fetchImpl, identityClient);
  } catch (error) {
    const offline =
      options.bestEffortSync === true &&
      existsSync(join(options.storeDir, `${options.workspaceId}.db`)) &&
      error instanceof CliError &&
      error.exitCode === EXIT.network;
    if (!offline) throw error;
    custodyOffline = true;
    if (options.statePath !== undefined && options.stateKey !== undefined) {
      custody = cachedWorkspaceCustody(options.statePath, options.stateKey, options.workspaceId) ?? null;
    }
  }
  let crypto: CliCryptoProvider | undefined;
  let keySource: KeySource | null = null;
  if (custody !== null) {
    try {
      const resolved = await resolveKeyedCrypto({
        base,
        apiKey: options.apiKey,
        workspaceId: options.workspaceId,
        custody,
        fetchImpl,
        ...(options.statePath !== undefined && options.stateKey !== undefined
          ? { statePath: options.statePath, stateKey: options.stateKey }
          : {}),
      });
      crypto = resolved.provider;
      keySource = resolved.source;
      if (options.statePath !== undefined && options.stateKey !== undefined) {
        try {
          storeCachedWorkspaceCustody(options.statePath, options.stateKey, options.workspaceId, custody);
        } catch {
          // The online custody record remains usable when its offline cache is read-only.
        }
      }
    } catch (error) {
      if (!custodyOffline || !existsSync(storePath)) throw error;
      // A machine credential's wrap is server-held. With no cached master the
      // existing store can still serve reads, but no engine is constructed.
    }
  } else if (options.bestEffortSync !== true) {
    throw new CliError(
      EXIT.auth,
      `workspace ${options.workspaceId} is encrypted and this credential cannot read its key ` +
        "(workspace keys are user custody — sign in with `notees auth login` so the CLI holds a user credential)",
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
  const session = new LocalWorkspace(options, store, transport, clock, crypto);
  session.keySource = keySource;
  try {
    await session.bootstrap();
  } catch (error) {
    if (options.bestEffortSync === true && hadStore) {
      options.onWarning?.(
        `initial sync failed — serving the last synced store (${error instanceof Error ? error.message : String(error)})`,
      );
    } else {
      store.close();
      throw mapSyncError(error, base);
    }
  }
  return session;
}

/** How the envelope crypto for the workspace was resolved (surfaced by `notees auth unlock`). */
export type KeySource = "cache" | "machine" | "password";

type MasterKey = Awaited<ReturnType<typeof importMasterKey>>;
type WorkspaceKey = Awaited<ReturnType<typeof importWorkspaceKey>>;

export interface CliCryptoProvider extends EnvelopeCrypto {
  readonly keyring: WorkspaceKeyring;
  encryptAsset(bytes: Uint8Array): Promise<{ iv: Uint8Array; blob: Uint8Array; keyEpoch: number }>;
  decryptAsset(bytes: Uint8Array, iv: Uint8Array, keyEpoch?: number): Promise<Uint8Array>;
}

export interface ResolvedKeyedCrypto {
  provider: CliCryptoProvider;
  keyring: WorkspaceKeyring;
  source: KeySource;
}

export interface ResolveKeyedCryptoOptions {
  base: string;
  apiKey: string;
  workspaceId: string;
  wrappedKey?: string;
  custody?: WorkspaceCustody;
  fetchImpl: typeof fetch;
  /** Both seams enable the master-key cache (state file, mode 0600). */
  statePath?: string;
  stateKey?: string;
}

export interface ResolveAccountMasterKeyOptions {
  base: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  statePath?: string;
  stateKey?: string;
}

function keyForEpoch(keyring: WorkspaceKeyring, keyEpoch: number): WorkspaceKey {
  const key = keyring.keys.get(keyEpoch) as WorkspaceKey | undefined;
  if (key === undefined) throw new Error(`missing workspace key for epoch ${keyEpoch}`);
  return key;
}

function providerFromKeyring(keyring: WorkspaceKeyring, legacy = false): CliCryptoProvider {
  const provider = legacy ? keyCryptoProvider(keyForEpoch(keyring, 0)) : keyringCryptoProvider(keyring);
  return {
    ...provider,
    keyring,
    encryptAsset: async (bytes) => {
      const keyEpoch = keyring.currentEpoch;
      const sealed = await encryptAssetBytes(keyForEpoch(keyring, keyEpoch), bytes);
      return { ...sealed, keyEpoch };
    },
    decryptAsset: (bytes, iv, keyEpoch = 0) => decryptAssetBytes(keyForEpoch(keyring, keyEpoch), iv, bytes),
  };
}

async function legacyKeyFromMaster(masterKey: MasterKey, wrappedKey: string): Promise<WorkspaceKey> {
  const workspaceKey = await unwrapWorkspaceKey(masterKey, wrappedKey);
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", workspaceKey as never));
  return importWorkspaceKey(raw);
}

export async function workspaceKeyringFromMaster(
  masterKey: MasterKey,
  custody: WorkspaceCustody,
): Promise<WorkspaceKeyring> {
  if (custody.kind === "legacy") {
    return { currentEpoch: 0, keys: new Map([[0, await legacyKeyFromMaster(masterKey, custody.wrappedKey)]]) };
  }
  const privateKey = await unwrapAccountAgreementPrivateKey(masterKey, custody.account.wrappedPrivateJwk);
  const keys = new Map<number, WorkspaceKey>();
  for (const entry of custody.wraps) {
    const key = await openWorkspaceKeyForRecipient(privateKey, entry.wrap, {
      workspaceId: custody.workspaceId,
      recipientId: custody.account.userId,
      keyEpoch: entry.keyEpoch,
    });
    keys.set(entry.keyEpoch, key as WorkspaceKey);
  }
  if (custody.legacyWrappedKey !== undefined && !keys.has(0)) {
    keys.set(0, await legacyKeyFromMaster(masterKey, custody.legacyWrappedKey));
  }
  if (!keys.has(custody.currentEpoch)) {
    throw new Error(`missing workspace key for current epoch ${custody.currentEpoch}`);
  }
  return { currentEpoch: custody.currentEpoch, keys };
}

async function masterFromCache(statePath: string, stateKey: string): Promise<MasterKey | undefined> {
  const cached = cachedMasterKey(statePath, stateKey);
  if (cached === undefined) return undefined;
  return importMasterKey(b64uDecode(cached.bytes));
}

async function masterFromMachineKey(base: string, apiKey: string, fetchImpl: typeof fetch): Promise<MasterKey | undefined> {
  try {
    const response = await fetchImpl(`${base}/api/api-keys/self/custody`, {
      headers: { "x-api-key": apiKey },
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { salt: string; wrappedMaster: string };
    const machineKey = await importMasterKey(deriveMachineKey(apiKey, b64uDecode(body.salt)));
    const unwrapped = await unwrapWorkspaceKey(machineKey, body.wrappedMaster);
    const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", unwrapped as never));
    return importMasterKey(raw);
  } catch {
    return undefined;
  }
}

function passwordFromEnv(workspaceId?: string): string {
  const email = process.env.NOTEES_EMAIL;
  const password = process.env.NOTEES_PASSWORD;
  if (email === undefined || email.length === 0 || password === undefined || password.length === 0) {
    const target = workspaceId === undefined ? "account encryption keys" : `workspace ${workspaceId}`;
    throw new CliError(
      EXIT.auth,
      `${target} are encrypted — set NOTEES_EMAIL and NOTEES_PASSWORD so the CLI can re-derive the master key ` +
        "(or unlock once with `notees auth unlock` to cache the master key; `notees auth lock` clears it)",
    );
  }
  return password;
}

async function masterFromPassword(
  options: ResolveAccountMasterKeyOptions,
  workspaceId?: string,
): Promise<{ key: MasterKey; bytes: Uint8Array }> {
  const password = passwordFromEnv(workspaceId);
  const kdfRecord = await fetchKdfRecord(options.base, options.apiKey, options.fetchImpl);
  return unwrapMasterKeyWithBytes(password, kdfRecord);
}

export async function resolveAccountMasterKey(
  options: ResolveAccountMasterKeyOptions,
): Promise<{ key: MasterKey; source: KeySource }> {
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    try {
      const key = await masterFromCache(options.statePath, options.stateKey);
      if (key !== undefined) return { key, source: "cache" };
    } catch {
      // A malformed cache is a miss; machine and password custody remain available.
    }
  }
  const machine = await masterFromMachineKey(options.base, options.apiKey, options.fetchImpl);
  if (machine !== undefined) return { key: machine, source: "machine" };
  const { key, bytes } = await masterFromPassword(options);
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    try {
      storeCachedMasterKey(options.statePath, options.stateKey, b64uEncode(bytes));
    } catch {
      // Cache writes are best-effort.
    }
  }
  return { key, source: "password" };
}

async function resolveCustody(options: ResolveKeyedCryptoOptions): Promise<WorkspaceCustody> {
  if (options.custody !== undefined) return options.custody;
  const client = new ApiClient({
    server: options.base,
    apiKey: options.apiKey,
    fetchImpl: options.fetchImpl,
  });
  const identityClient =
    options.statePath !== undefined && options.stateKey !== undefined
      ? accountSessionClient(client, options.statePath, options.stateKey, options.fetchImpl)
      : client;
  try {
    const recipient = await fetchWorkspaceCustody(client, options.workspaceId, identityClient);
    if (recipient !== null) return recipient;
  } catch (error) {
    const status =
      typeof error === "object" && error !== null && "details" in error
        ? (error as { details?: unknown }).details
        : undefined;
    const missing =
      typeof status === "object" && status !== null && "status" in status && status.status === 404;
    if (!missing || options.wrappedKey === undefined) throw error;
  }
  if (options.wrappedKey === undefined) {
    throw new CliError(EXIT.auth, `workspace ${options.workspaceId} has no key wrap readable by this credential`);
  }
  return { kind: "legacy", workspaceId: options.workspaceId, wrappedKey: options.wrappedKey };
}

export async function resolveKeyedCrypto(options: ResolveKeyedCryptoOptions): Promise<ResolvedKeyedCrypto> {
  const custody = await resolveCustody(options);
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    try {
      const master = await masterFromCache(options.statePath, options.stateKey);
      if (master !== undefined) {
        const keyring = await workspaceKeyringFromMaster(master, custody);
        return { provider: providerFromKeyring(keyring, custody.kind === "legacy"), keyring, source: "cache" };
      }
    } catch {
      // A stale cached master fails closed into the next custody arm.
    }
  }
  const machine = await masterFromMachineKey(options.base, options.apiKey, options.fetchImpl);
  if (machine !== undefined) {
    try {
      const keyring = await workspaceKeyringFromMaster(machine, custody);
      return { provider: providerFromKeyring(keyring, custody.kind === "legacy"), keyring, source: "machine" };
    } catch {
      // A wrong machine wrap is a miss, never a plaintext fallback.
    }
  }
  const { key, bytes } = await masterFromPassword(options, options.workspaceId);
  const keyring = await workspaceKeyringFromMaster(key, custody);
  if (options.statePath !== undefined && options.stateKey !== undefined) {
    try {
      storeCachedMasterKey(options.statePath, options.stateKey, b64uEncode(bytes));
    } catch {
      // Cache writes are best-effort.
    }
  }
  return { provider: providerFromKeyring(keyring, custody.kind === "legacy"), keyring, source: "password" };
}

/**
 * Sync/bootstrap failures map onto the CLI exit-code contract: an HTTP
 * TransportError answers with its status (401/403 → auth, else domain), a
 * fetch-level failure (DNS/refused/abort/TLS — never a wire answer) is the
 * network code.
 */
function mapSyncError(error: unknown, server: string): CliError {
  if (error instanceof TransportError) {
    const exitCode = error.status === 401 || error.status === 403 ? EXIT.auth : EXIT.domain;
    return new CliError(exitCode, `sync failed: ${error.message}`, { status: error.status, code: error.code });
  }
  if (error instanceof CliError) return error;
  // A fetch-level failure (DNS/refused/abort/TLS — never a wire answer) is a
  // TypeError from fetch; anything else that escaped the pull is an apply
  // failure against the log (domain — the server answered, the envelope did
  // not apply).
  if (error instanceof TypeError) {
    const reason = error.cause instanceof Error ? error.cause.message : error.message;
    return new CliError(EXIT.network, `cannot reach server at ${server} (${reason})`);
  }
  return new CliError(EXIT.domain, `sync failed: ${error instanceof Error ? error.message : String(error)}`);
}

async function probeCustody(
  base: string,
  apiKey: string,
  workspaceId: string,
  fetchImpl: typeof fetch,
  identityClient?: ApiClient,
): Promise<WorkspaceCustody | null> {
  const headers = { "x-api-key": apiKey };
  const client = new ApiClient({ server: base, apiKey, fetchImpl });
  const recipientResponse = await fetchImpl(`${base}/api/workspaces/${encodeURIComponent(workspaceId)}/keys`, {
    headers,
  }).catch(() => null);
  if (recipientResponse !== null && recipientResponse.ok) {
    const page = (await recipientResponse.json()) as WorkspaceKeyPage;
    const account = await readAccountIdentity(client, identityClient ?? client);
    if (account === null) {
      const wrappedKey = page.wrappedKey ?? page.legacyWrappedKey?.wrappedKey;
      if (wrappedKey !== undefined) {
        return { kind: "legacy", workspaceId, wrappedKey };
      }
      throw new CliError(
        EXIT.auth,
        "this account has no encryption identity — run `notees auth key show` before opening a shared workspace",
      );
    }
    return recipientCustodyFromPage(workspaceId, page, account);
  }
  if (recipientResponse !== null && recipientResponse.status === 401) {
    throw new CliError(EXIT.auth, "authentication failed — the server rejected this credential");
  }
  if (recipientResponse === null) throw new CliError(EXIT.network, `cannot reach server at ${base}`);

  const keyResponse = await fetchImpl(`${base}/api/workspaces/${encodeURIComponent(workspaceId)}/key`, {
    headers,
  }).catch(() => null);
  if (keyResponse !== null && keyResponse.ok) {
    const body = (await keyResponse.json()) as { wrappedKey: string };
    return { kind: "legacy", workspaceId, wrappedKey: body.wrappedKey };
  }
  if (keyResponse !== null && keyResponse.status === 401) {
    throw new CliError(EXIT.auth, "authentication failed — the server rejected this credential");
  }
  if (keyResponse === null) throw new CliError(EXIT.network, `cannot reach server at ${base}`);
  if (recipientResponse.status === 403 || keyResponse.status === 403) {
    const statsResponse = await fetchImpl(
      `${base}/api/relay/v2/snapshot?workspaceId=${encodeURIComponent(workspaceId)}`,
      { headers },
    ).catch(() => null);
    const sealed =
      statsResponse !== null && statsResponse.ok
        ? ((await statsResponse.json()) as { sealed?: boolean }).sealed === true
        : false;
    if (!sealed) {
      throw new CliError(
        EXIT.domain,
        `workspace ${workspaceId} shows no sealed snapshot — it predates E2EE; ` +
          "run scripts/migrate-e2ee.mts to key it (plaintext sessions are retired)",
      );
    }
  }
  throw new CliError(EXIT.auth, `workspace ${workspaceId} has no key wrap readable by this credential`);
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
  /** Set when a best-effort push failed — callers surface it on stderr. */
  pushWarning: string | null = null;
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
    private readonly crypto: CliCryptoProvider | undefined,
  ) {}

  /** Engine bootstrap + one sync cycle (mirrors the web client's bootstrap). */
  async bootstrap(): Promise<void> {
    const engine = this.engine;
    // Durable unpushed backlog (offline work from a previous run): apply is
    // idempotent by envelope id, so already-applied ops no-op and the rest
    // re-enter the outbox for this run's push.
    for (const env of this.store.unpushedEnvelopes()) {
      if ((env as Envelope).workspaceId === this.options.workspaceId) {
        engine.enqueue(env as Envelope);
      }
    }
    await engine.sync();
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
    const persisted = this.store.database
      .prepare("SELECT value FROM app_meta WHERE key = ?")
      .get(`sync:${this.options.workspaceId}:state`) as { value: string } | undefined;
    if (persisted !== undefined) {
      const parsed = JSON.parse(persisted.value) as { cursorSeq?: number; restoreEpoch?: number };
      this.cursorSeq = parsed.cursorSeq ?? 0;
      this.restoreEpoch = parsed.restoreEpoch ?? 0;
    }
  }

  private engine_: SyncEngine | null = null;
  private get engine(): SyncEngine {
    if (this.engine_ === null) {
      // E2EE-only: the engine requires the envelope crypto — a session
      // without custody never reaches here (openLocalWorkspace resolves or
      // refuses loud).
      if (this.crypto === undefined) {
        throw new Error("SyncEngine requires the workspace key — E2EE is the only mode");
      }
      this.engine_ = new SyncEngine(this.store, this.transport, this.clock, {
        workspaceId: this.options.workspaceId,
        crypto: this.crypto,
        callbacks: {
          onSyncPhase: (phase, message) => this.options.onSyncPhase?.(phase, message),
          // Durable local op log: locally-authored envelopes survive the
          // process exit; acknowledged ones clear.
          onEnqueued: (envelope) => {
            this.store.recordLocalEnvelope(envelope);
            for (const listener of this.mirrorEnvelopeListeners) listener(envelope);
            this.notifyMirrorChange();
          },
          onBatchApplied: () => this.notifyMirrorChange(),
          onAcknowledged: (ids) => {
            this.store.markLocalEnvelopesPushed(ids);
            this.store.prunePushedLocalEnvelopes();
          },
          onError: (error) => {
            this.pushWarning = error.message;
          },
        },
      });
    }
    return this.engine_;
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
    const encrypted = page.envelopes as Envelope[];
    const envelopes = this.crypto === undefined
      ? encrypted
      : await Promise.all(encrypted.map((envelope) => this.crypto!.decryptEnvelope(envelope)));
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
    if (this.crypto === undefined) throw new CliError(EXIT.auth, "asset encryption requires an unlocked workspace key");
    return this.crypto.encryptAsset(bytes);
  }

  async openAsset(bytes: Uint8Array, iv: Uint8Array, keyEpoch = 0): Promise<Uint8Array> {
    if (this.crypto === undefined) throw new CliError(EXIT.auth, "asset decryption requires an unlocked workspace key");
    return this.crypto.decryptAsset(bytes, iv, keyEpoch);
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

  /** One manual sync cycle (push the outbox, then pull). */
  async sync(): Promise<void> {
    await this.engine.sync();
    this.pushWarning = null;
    await this.engine.push().catch((error: Error) => {
      this.pushWarning = error.message;
    });
  }

  /** Push pending outbox ops (write commands call this before exiting). */
  async push(): Promise<void> {
    try {
      await this.engine.push();
    } catch (error) {
      // The write is durable in the local op log — surface, don't lose.
      this.pushWarning = error instanceof Error ? error.message : String(error);
    }
  }

  async serverStats(): Promise<{ envelopeCount: number; latestSeq: number; restoreEpoch: number }> {
    const response = await (this.options.fetchImpl ?? fetch)(
      `${this.options.server.replace(/\/+$/, "")}/api/relay/v2/stats?workspaceId=${encodeURIComponent(this.options.workspaceId)}`,
      { headers: { "x-api-key": this.options.apiKey } },
    );
    if (!response.ok) {
      throw new CliError(EXIT.domain, `relay stats answered HTTP ${response.status}`);
    }
    const body = (await response.json()) as { envelopeCount: number; latestSeq?: number; restoreEpoch: number };
    return { ...body, latestSeq: body.latestSeq ?? body.envelopeCount };
  }

  localCursor(): { cursorSeq: number; restoreEpoch: number } {
    return { cursorSeq: this.cursorSeq, restoreEpoch: this.restoreEpoch };
  }

  unpushedCount(): number {
    const row = this.store.database
      .prepare("SELECT COUNT(*) AS n FROM local_op_log WHERE pushed_at IS NULL")
      .get() as { n: number };
    return row.n;
  }

  close(): void {
    this.mirrorChangeListeners.clear();
    this.mirrorEnvelopeListeners.clear();
    this.store.close();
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

  /** Apply + enqueue a prebuilt envelope (the shell's submitOps seam). */
  async submitEnvelope(envelope: Envelope, options: { push?: boolean | undefined } = {}): Promise<void> {
    this.engine.enqueue(envelope);
    if (options.push !== false) await this.push();
  }

  /**
   * The single content-write seam: validate-stamp the envelope (protocol
   * v3), apply it through the store appliers (fail-loud — an impossible or
   * invalid op throws BEFORE anything enters the outbox, mirroring the
   * retired server's loud 422s), enqueue it for push, and push now so a
   * successful exit means the server has it.
   */
  async submit(
    opType: string,
    payload: Record<string, unknown>,
    affectedNodeIds: string[],
    options: { push?: boolean | undefined } = {},
  ): Promise<Envelope> {
    const envelope = this.makeEnvelope(opType, payload, affectedNodeIds);
    this.engine.enqueue(envelope);
    if (options.push !== false) await this.push();
    return envelope;
  }

  // --- read projections (the retired server content API, ported local) ------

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
          const derived =
            fullTitleOf({
              id: String(row.id),
              isClass: row.is_class as number,
              isEmbedded: row.is_embedded as number,
              contentAst: JSON.parse((row.content as string | null) ?? "[]") as ContentAst,
              classIds: JSON.parse((row.class_ids as string | null) ?? "[]") as string[],
            }) || null;
          const summary: Record<string, unknown> = {
            id: String(row.id),
            isClass: (row.is_class as number) === 1,
            isEmbedded: (row.is_embedded as number) === 1,
            name: derived,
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

  /** object.create / class.create from the retired REST create body. */
  async createObject(
    body: Record<string, unknown>,
    options: { push?: boolean | undefined } = {},
  ): Promise<{ id: string; object: unknown }> {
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
    if (body.id !== undefined && this.store.getNode(objectId) !== undefined) {
      throw new CliError(EXIT.conflict, `object ${objectId} already exists`);
    }
    const initialText =
      name !== undefined && contentAst === undefined ? [{ type: "text", text: name }] : undefined;
    if (isClass === true) {
      if (parentId !== undefined || (classIds ?? []).length > 0 || isEmbedded !== undefined) {
        throw new CliError(EXIT.domain, "isClass cannot combine with parentId, classIds, or isEmbedded (classes are roots)");
      }
      await this.submit(
        "class.create",
        {
          classId: objectId,
          ...(initialText !== undefined ? { contentAst: initialText } : {}),
          ...(contentAst !== undefined ? { contentAst } : {}),
        },
        [objectId],
        { push: options.push },
      );
      return { id: objectId, object: this.fullObject(this.requireNode(objectId)) };
    }
    await this.submit(
      "object.create",
      {
        objectId,
        ...(isEmbedded !== undefined ? { isEmbedded } : {}),
        ...(initialText !== undefined ? { contentAst: initialText } : {}),
        ...(contentAst !== undefined ? { contentAst } : {}),
        classIds: classIds ?? [],
        ...(parentId !== undefined ? { parentId } : {}),
      },
      [objectId],
      { push: options.push },
    );
    return { id: objectId, object: this.fullObject(this.requireNode(objectId)) };
  }

  /** object.update from the retired REST patch body. */
  async updateObject(id: string, body: Record<string, unknown>): Promise<{ object: unknown }> {
    this.requireNode(id);
    await this.submit("object.update", { objectId: id, ...body }, [id]);
    return { object: this.fullObject(this.requireNode(id)) };
  }

  async deleteObject(id: string, options: { permanent?: boolean }): Promise<{ id: string; deleted: boolean; permanent: boolean }> {
    this.requireNode(id);
    const permanent = options.permanent === true;
    await this.submit("object.delete", { objectId: id, permanent }, [id]);
    return { id, deleted: true, permanent };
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
      throw new CliError(EXIT.domain, `object ${id} does not exist`, { status: 404 });
    }
    return row;
  }

  private requireClass(id: string): void {
    const row = this.store.database.prepare("SELECT 1 FROM class WHERE id = ? AND active = 1").get(id);
    if (row === undefined) {
      console.error("REQUIRE-CLASS-FAIL", id, new Error("x").stack?.split("\n").slice(2, 10).join(" ~ "));
      throw new CliError(EXIT.domain, `class ${id} does not exist`);
    }
  }

  private nodeToApi(row: NodeRow): ApiObject {
    const resolveMentionName = this.mentionNameResolver();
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
            contentAst: contentAstOf(row),
            classIds: JSON.parse(row.class_ids) as string[],
          },
          undefined,
          resolveMentionName,
        ) || null,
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
