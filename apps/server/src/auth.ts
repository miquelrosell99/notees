/**
 * Accounts on the sync server: users, sessions, workspaces, membership.
 *
 * The relay used to be single-user (the bootstrap API key was the principal).
 * This module adds account-based access on top of the same relay.db so the
 * web client can log in with email + password instead of pasting a relay key
 * and workspace UUID. The API-key principal is kept as the machine/operator
 * path (CLI, owned devices) with full access — see routes-relay.ts authz.
 *
 * Passwords are scrypt-hashed (`scrypt$N$r$p$salt$hash`, node:crypto, no
 * dependencies). Legacy bcrypt hashes are NOT stored: the one-off migration
 * script (scripts/import-v1-admin.mjs) verifies the imported bcrypt hash
 * with Python and stores a fresh scrypt hash of the same password.
 *
 * Sessions are opaque `nt_` tokens; only the sha256 of the token is stored,
 * so a database leak does not leak active sessions. 30-day expiry, sliding:
 * every authenticated use extends the expiry (capped at 30 days past now).
 */

import { createCipheriv, createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";

import Database from "better-sqlite3";
import { uuidv7 } from "uuidv7";

import type { ShareDualWriteSink } from "./share-envelope.js";

const scrypt = promisify(scryptCb) as unknown as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem?: number },
) => Promise<Buffer>;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOKEN_BYTES = 36; // 48 base64url chars.

// Key-derivation parameters for password-derived encryption keys (the E2EE
// groundwork, Standard-Notes-style): auth uses fast scrypt above; deriving
// the user's master-key wrap key uses memory-hard parameters. The derived
// key never leaves the client in an E2EE flow; the server stores only the
// salt/params, the wrapped master key, and a verifier tag.
const KDF_N = 131072;
const KDF_R = 8;
const KDF_P = 1;

// Per-account login lockout: 5 failures → 15-minute lock (Sonarly /
// NextExplorer pattern). In-memory, like the fleet's lockouts — state resets
// on restart, which is the accepted tradeoff (a restart clears a lockout but
// also clears the failure count).
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

export interface UserRow {
  id: string;
  email: string;
  passwordHash: string;
  displayName: string | null;
  name: string | null;
  surnames: string | null;
  avatarUrl: string | null;
  isAdmin: number;
  createdAt: number;
}

type UserRowRaw = Omit<UserRow, "passwordHash" | "displayName" | "name" | "surnames" | "avatarUrl" | "isAdmin" | "createdAt"> & {
  name: string | null;
  surnames: string | null;
  avatar_url: string | null;
  password_hash: string;
  display_name: string | null;
  is_admin: number;
  created_at: number;
};

function toUserRow(raw: UserRowRaw): UserRow {
  return {
    id: raw.id,
    email: raw.email,
    passwordHash: raw.password_hash,
    displayName: raw.display_name,
    name: raw.name,
    surnames: raw.surnames,
    avatarUrl: raw.avatar_url,
    isAdmin: raw.is_admin,
    createdAt: raw.created_at,
  };
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string | null;
  name: string | null;
  surnames: string | null;  avatarUrl: string | null;
  isAdmin: boolean;
}

export interface WorkspaceListEntry {
  id: string;
  name: string | null;
  role: string;
  createdAt: number;
  envelopeCount: number;
  latestSeq: number;
  /** A workspace_key row exists — the workspace is client-encrypted. */
  encrypted: boolean;
}

/**
 * One hosted custom view (a node's custom tab). queryAst is the serialized
 * QueryAST v2 (parsed back to `unknown` — the server validates at the route,
 * the client parses at resolution). Views are node-scoped: shared by every
 * user of the deployment, no per-user key, no stored view mode.
 */
export interface NodeViewRow {
  id: string;
  nodeId: string;
  sectionKey: string;
  name: string;
  sequence: number;
  queryAst: unknown;
  createdAt: number;
  updatedAt: number;
}

type NodeViewRaw = Omit<
  NodeViewRow,
  "nodeId" | "sectionKey" | "queryAst" | "createdAt" | "updatedAt"
> & {
  node_id: string;
  section_key: string;
  query_ast: string;
  created_at: number;
  updated_at: number;
};

function toNodeViewRow(raw: NodeViewRaw): NodeViewRow {
  let queryAst: unknown = null;
  try {
    queryAst = JSON.parse(raw.query_ast);
  } catch {
    // A corrupt row fails loud at the client's parse, never half-read here.
  }
  return {
    id: raw.id,
    nodeId: raw.node_id,
    sectionKey: raw.section_key,
    name: raw.name,
    sequence: raw.sequence,
    queryAst,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

const DDL = `
CREATE TABLE IF NOT EXISTS "user" (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    display_name TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    name TEXT,
    surnames TEXT,
    avatar_url TEXT,
    kdf_salt TEXT,
    kdf_n INTEGER,
    kdf_r INTEGER,
    kdf_p INTEGER,
    wrapped_master_key TEXT,
    key_verifier TEXT,
    -- b64u(HMAC-SHA256(master, "notees-key-fp")) — non-secret fingerprint the
    -- change-password route compares so a new record must wrap the SAME
    -- master key. NULL on legacy records (accepted unverifiably, log-once).
    kdf_key_fp TEXT
);
CREATE TABLE IF NOT EXISTS session (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_user ON session (user_id);
CREATE TABLE IF NOT EXISTS workspace (
    id TEXT PRIMARY KEY,
    name TEXT,
    created_by TEXT REFERENCES "user"(id),
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_member (
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'owner',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_member_user ON workspace_member (user_id);

-- Per-user API keys: machine credentials minted from user settings. Only the
-- sha256 of the key is stored; the full nk_-prefixed token is shown once at
-- creation (like session tokens, nt_-prefixed, only hashed at rest).
-- The scopes column: optional JSON array of scope names; NULL
-- means unrestricted (the default; pre-scopes rows migrate as NULL).
-- The custody columns: the opaque machine-key wrap of the account master
-- key (salt + AES-GCM wrap produced client-side; both NULL for human keys —
-- the presence of custody_wrap IS the machine-key flag). The server can
-- never open the wrap; a client holding the key derives the unwrap key
-- from the token locally.
CREATE TABLE IF NOT EXISTS api_key (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    scopes TEXT,
    custody_salt TEXT,
    custody_wrap TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_key_user ON api_key (user_id);

-- Per-user UI preferences: favorites + recents are cross-device UI
-- state, NOT op-log state — the design law "device state is never an op"
-- stands, so they live beside the account, scoped to the user row. One small
-- JSON column per list, order-preserving; the server validates uuid shapes
-- and caps (routes-prefs.ts). cards_algorithm is the spaced-repetition
-- scheduler choice for the memorization-cards surface ("sm2" | "fsrs",
-- default "fsrs"). ads_api_token is the caller's own ADS (Astrophysics Data
-- System) API credential for bibcode metadata lookups — NULL when unset;
-- it is returned to the OWNING user only (GET /me/prefs is user-bound) and
-- sent on to api.adsabs.harvard.edu alone (the resolver's egress contract,
-- resolve-source.ts).
CREATE TABLE IF NOT EXISTS user_prefs (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    favorites TEXT NOT NULL DEFAULT '[]',
    recents TEXT NOT NULL DEFAULT '[]',
    cards_algorithm TEXT NOT NULL DEFAULT 'fsrs',
    ads_api_token TEXT,
    updated_at INTEGER NOT NULL,
    -- ONE opaque prefs blob (the legacy columns above stay as the
    -- one-time migration source but are ignored once blob is set). Wrapped
    -- form = b64u(iv ‖ tag ‖ ct) sealed with the account master key; plain
    -- form = the unwrapped JSON — the server stores the string verbatim and
    -- never interprets it.
    blob TEXT
);

-- Node-scoped hosted views (custom tabs on collection surfaces — system
-- sections keyed by section_key, a query node's main query keyed by ''):
-- cross-device UI state on the prefs channel, never op-log state, but
-- node-scoped rather than per-user. One row per custom tab; the default
-- view is derived-not-stored (the schema cannot express it: emptying the
-- table restores factory behavior). query_ast is the serialized QueryAST v2
-- the FilterBuilderModal produces (validated at the route against the zod
-- schema); there is deliberately no view_mode column (view modes are
-- transient surface state, not stored). sequence is the dense 0..n-1 tab
-- order (the client owns ordering, the reorder endpoint rewrites it
-- wholesale). The name is unique per (node, section) — same-named views on
-- the same surface collide.
CREATE TABLE IF NOT EXISTS node_view (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    section_key TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    query_ast TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (node_id, section_key, name)
);
CREATE INDEX IF NOT EXISTS idx_node_view_owner ON node_view (node_id, section_key);

-- E2EE custody: one opaque wrapped workspace key per workspace. The server
-- never sees the master key or any unwrapped key — the client wraps with the
-- account master key, and this row is the whole custody surface. Keyed
-- workspaces are client-seeded only (the seed shim checks this table).
CREATE TABLE IF NOT EXISTS workspace_key (
    workspace_id TEXT PRIMARY KEY,
    wrapped_key TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Per-member, per-epoch wrapped workspace keys (the E2EE keyring). Each row
-- is an opaque wrap of epoch K_n — either under the member's master key
-- (self-wrap) or sealed to the member's X25519 public key by the owner.
CREATE TABLE IF NOT EXISTS workspace_member_key (
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    epoch INTEGER NOT NULL,
    wrapped_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, user_id, epoch)
);
CREATE INDEX IF NOT EXISTS idx_member_key_user ON workspace_member_key (user_id);

CREATE TABLE IF NOT EXISTS workspace_key_state (
    workspace_id TEXT PRIMARY KEY,
    active_epoch INTEGER NOT NULL DEFAULT 0
);

-- Subtree capability keys (envelope v4 scoped writes + live links): the
-- server stores only the opaque keyId (b64u SHA-256 prefix), the bound root
-- node id, and per-member X25519-sealed wraps of the subtree key. The relay
-- NEVER holds the raw subtree key.
CREATE TABLE IF NOT EXISTS subtree_key_grant (
    workspace_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    root_node_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    PRIMARY KEY (workspace_id, key_id)
);

-- Per-member subtree key wraps + write-capability verifier. role 'edit'
-- requires write_token_hash = b64u(SHA-256(raw bearer token)); restricted
-- writers present the raw token in X-Write-Capability on /batch (or the WS
-- batch frame's writeCapability field). The server stores ONLY the digest.
CREATE TABLE IF NOT EXISTS subtree_key_wrap (
    workspace_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    wrapped_key TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('read', 'edit')),
    write_token_hash TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, key_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_subtree_wrap_user ON subtree_key_wrap (workspace_id, user_id);

-- Account recovery codes: the OPAQUE wraps only. id = b64u(SHA256(plaintext
-- code)) — the plaintext code never reaches this table; recoveryKey =
-- scrypt(code, salt) wraps the master key (AES-GCM); the verifier is an HMAC
-- the redeem route compares (wrong code → 401, record NOT burned). Redeeming
-- deletes the row — every code is one-time.
CREATE TABLE IF NOT EXISTS recovery_code (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    salt TEXT NOT NULL,
    wrapped_recovery TEXT NOT NULL,
    verifier TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_code_user ON recovery_code (user_id, id);

-- (The retired per-user section_view table's one-time migration runs in the
-- constructor, after this DDL — it must be conditional on the old table
-- existing, which plain SQL cannot express.)

-- Actor → user attribution registry: every envelope carries a per-device
-- actorId, which is not a user account. The relay records the mapping at
-- first authenticated ingest per actor (INSERT OR IGNORE — first claim
-- wins), so clients can resolve "last edited by" to a human. Coordination
-- state, deliberately NOT op-log state (the prefs/shares ruling).
CREATE TABLE IF NOT EXISTS actor_claim (
    actor_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actor_claim_user ON actor_claim (user_id);

-- Per-node grants (the per-node-sharing proposal, trusted-circle v1):
-- subtree-inheriting read/edit access for workspace members. Coordination
-- state, NOT op-log state (the prefs/shares ruling). grantee_user_id is set
-- when the grant targets an existing account; grantee_email keeps a PENDING
-- grant that resolves the moment an account with that email exists (no
-- invite tokens — the grant just starts matching). Coverage is a READ-TIME
-- derivation over the derived store's parentage (a grant covers its root's
-- whole descendant closure), never a stored list.
CREATE TABLE IF NOT EXISTS node_grant (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    grantee_user_id TEXT,
    grantee_email TEXT,
    role TEXT NOT NULL DEFAULT 'read',
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_node_grant_node ON node_grant (workspace_id, node_id);
CREATE INDEX IF NOT EXISTS idx_node_grant_grantee ON node_grant (grantee_user_id);
CREATE INDEX IF NOT EXISTS idx_node_grant_email ON node_grant (grantee_email);

-- Confidential shares (the parked §3.3's shipped half — READ-only): a
-- subtree render sealed client-side with a PASSWORD-DERIVED key (scrypt →
-- AES-GCM, the Bitwarden-Send / Proton-link-password pattern). The server
-- stores ONLY the ciphertext + the KDF salt/params (non-secret) + the
-- recipient email (the delivery hint — the inbox matches it like grants);
-- the password never reaches any route, and the grantee needs no membership
-- on the source workspace: possession of the row's read access + the
-- password (shared out of band) is the capability. display_name is the
-- owner's plaintext label (often the node title) — the grantee cannot
-- resolve the node (she is not a member), so the row carries its own name.
-- Coordination state, NOT op-log state.
CREATE TABLE IF NOT EXISTS confidential_share (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    display_name TEXT NOT NULL,
    artifact TEXT NOT NULL,
    salt TEXT NOT NULL,
    kdf TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_confidential_share_email ON confidential_share (recipient_email);
`;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = (await scrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  })) as Buffer;
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4]!, "base64url");
  const expected = Buffer.from(parts[5]!, "base64url");
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
  try {
    const derived = (await scrypt(password, salt, expected.length, { N, r, p }));
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** User API keys: `nk_` + 40 base64url chars (operator keys are nk_+32). */
export function generateApiKeyToken(): string {
  return `nk_${randomBytes(30).toString("base64url")}`;
}

// --- password-derived encryption keys (E2EE groundwork) ---------------------------
//
// Every account carries a random 256-bit master key. At rest the server
// stores only: the scrypt KDF parameters + salt, the master key encrypted
// with the password-derived key (AES-256-GCM), and a verifier tag the client
// can check after deriving the key (so a wrong password is detectable before
// attempting to unwrap). The password-derived key itself is never stored or
// transmitted. Created at setup, backfilled lazily on login for accounts
// that predate the column (e.g. the legacy import).

export interface KdfRecord {
  algorithm: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  wrappedMasterKey: string;
  keyVerifier: string;
  /** b64u(HMAC-SHA256(master, "notees-key-fp")) — absent on legacy records. */
  keyFp?: string;
}

async function deriveKey(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  // maxmem: N=131072/r=8 needs ~128MiB of scratch, above OpenSSL's default
  // cap — the explicit ceiling is required, not optional.
  return (await scrypt(password, salt, 32, { N, r, p, maxmem: 256 * 1024 * 1024 }));
}

/** Wrap a fresh master key with the password-derived key; returns the record. */
export async function createKdfRecord(password: string): Promise<KdfRecord> {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt, KDF_N, KDF_R, KDF_P);
  const masterKey = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(masterKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  const verifier = createHmac("sha256", key).update("notees-key-check").digest();
  return {
    algorithm: "scrypt",
    N: KDF_N,
    r: KDF_R,
    p: KDF_P,
    salt: salt.toString("base64url"),
    wrappedMasterKey: Buffer.concat([iv, tag, ciphertext]).toString("base64url"),
    keyVerifier: verifier.toString("base64url"),
    // The non-secret master fingerprint (protocol's masterKeyFp formula —
    // the change-password route compares it against the stored record).
    keyFp: createHmac("sha256", masterKey).update("notees-key-fp").digest().toString("base64url"),
  };
}

export interface ApiKeyRow {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  /**
   * The key's scope set, or null when the key is unrestricted
   * (created without scopes — the default; the operator key and account
   * sessions are always unrestricted).
   */
  scopes: string[] | null;
  /**
   * Machine key: custody_wrap is present — the key carries an opaque
   * client-side wrap of the account master key, so a client holding the
   * token can open encrypted workspaces without the password.
   */
  machine: boolean;
}

interface ApiKeyRaw {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  scopes: string | null;
  custody_salt: string | null;
  custody_wrap: string | null;
}

function toApiKeyRow(raw: ApiKeyRaw): ApiKeyRow {
  return {
    id: raw.id,
    userId: raw.user_id,
    name: raw.name,
    prefix: raw.prefix,
    createdAt: raw.created_at,
    lastUsedAt: raw.last_used_at,
    revokedAt: raw.revoked_at,
    scopes: raw.scopes === null ? null : (JSON.parse(raw.scopes) as string[]),
    machine: raw.custody_wrap !== null,
  };
}

type Db = Database.Database;

/** JSON id-list column → string[]; a malformed cell degrades to [] (never throws). */
function parseIdList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === "string") : [];
  } catch {
    return [];
  }
}

export class AuthStorage {
  private readonly db: Db;
  private readonly shareSink: ShareDualWriteSink | null;

  constructor(dbPath: string, shareSink?: ShareDualWriteSink) {
    this.shareSink = shareSink ?? null;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(DDL);
    // Additive column migrations: relay.db may predate a column (CREATE TABLE
    // IF NOT EXISTS never alters an existing table).
    const columns = new Set(
      (this.db.pragma('table_info("user")') as { name: string }[]).map((c) => c.name),
    );
    const additions: [string, string][] = [
      ["name", "TEXT"],
      ["surnames", "TEXT"],
      ["avatar_url", "TEXT"],
      ["kdf_salt", "TEXT"],
      ["kdf_n", "INTEGER"],
      ["kdf_r", "INTEGER"],
      ["kdf_p", "INTEGER"],
      ["wrapped_master_key", "TEXT"],
      ["key_verifier", "TEXT"],
      ["kdf_key_fp", "TEXT"],
      ["key_public", "TEXT"],
      ["key_wrapped_private", "TEXT"],
    ];
    for (const [name, type] of additions) {
      if (!columns.has(name)) {
        this.db.exec(`ALTER TABLE "user" ADD COLUMN ${name} ${type}`);
      }
    }
    const keyColumns = new Set(
      (this.db.pragma("table_info(api_key)") as { name: string }[]).map((c) => c.name),
    );
    if (!keyColumns.has("scopes")) {
      this.db.exec("ALTER TABLE api_key ADD COLUMN scopes TEXT");
    }
    for (const [name, ddl] of [
      ["custody_salt", "ALTER TABLE api_key ADD COLUMN custody_salt TEXT"],
      ["custody_wrap", "ALTER TABLE api_key ADD COLUMN custody_wrap TEXT"],
    ] as const) {
      if (!keyColumns.has(name)) {
        this.db.exec(ddl);
      }
    }
    const workspaceColumns = new Set(
      (this.db.pragma("table_info(workspace)") as { name: string }[]).map((c) => c.name),
    );
    if (!workspaceColumns.has("read_later_collection_id")) {
      this.db.exec("ALTER TABLE workspace ADD COLUMN read_later_collection_id TEXT");
    }
    const prefColumns = new Set(
      (this.db.pragma("table_info(user_prefs)") as { name: string }[]).map((c) => c.name),
    );
    if (!prefColumns.has("cards_algorithm")) {
      this.db.exec("ALTER TABLE user_prefs ADD COLUMN cards_algorithm TEXT NOT NULL DEFAULT 'fsrs'");
    }
    if (!prefColumns.has("ads_api_token")) {
      this.db.exec("ALTER TABLE user_prefs ADD COLUMN ads_api_token TEXT");
    }
    if (!prefColumns.has("blob")) {
      this.db.exec("ALTER TABLE user_prefs ADD COLUMN blob TEXT");
      // One-time migration: every legacy row becomes an UNWRAPPED blob (the
      // keyless self-host form) so the opaque shape is universal.
      const legacy = this.db
        .prepare("SELECT user_id, favorites, recents, cards_algorithm, ads_api_token FROM user_prefs")
        .all() as unknown as Array<{
        user_id: string;
        favorites: string;
        recents: string;
        cards_algorithm: string;
        ads_api_token: string | null;
      }>;
      const writeBlob = this.db.prepare("UPDATE user_prefs SET blob = ? WHERE user_id = ?");
      for (const row of legacy) {
        writeBlob.run(
          JSON.stringify({
            v: 1,
            favorites: parseIdList(row.favorites),
            recents: parseIdList(row.recents),
            cardsAlgorithm: row.cards_algorithm === "sm2" ? "sm2" : "fsrs",
            adsApiToken: row.ads_api_token ?? "",
          }),
          row.user_id,
        );
      }
    }
    // One-time migration from the retired per-user section_view table: copy rows into node_view dropping user_id and
    // view_mode, keeping the earliest row on a (node, section, name)
    // collision, then drop the old table. Conditional on the old table
    // existing — fresh databases never had it. Idempotent by construction.
    const hasLegacySectionViews =
      this.db
        .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'section_view'")
        .get() !== undefined;
    if (hasLegacySectionViews) {
      this.db.exec(`
        INSERT OR IGNORE INTO node_view (id, node_id, section_key, name, sequence, query_ast, created_at, updated_at)
            SELECT id, node_id, section_key, name, sequence, query_ast, created_at, updated_at
            FROM section_view ORDER BY created_at ASC;
        DROP TABLE section_view;
      `);
    }
    // Backfill epoch-0 member wraps from the single-wrap workspace_key table
    // for existing members (idempotent).
    this.db.exec(
      `INSERT OR IGNORE INTO workspace_member_key (workspace_id, user_id, epoch, wrapped_key, created_at)
       SELECT k.workspace_id, m.user_id, 0, k.wrapped_key, k.updated_at
       FROM workspace_key k JOIN workspace_member m ON m.workspace_id = k.workspace_id`,
    );
  }

  // --- users -------------------------------------------------------------------

  userCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM \"user\"").get() as { n: number }).n;
  }

  createUser(input: {
    id?: string;
    email: string;
    passwordHash: string;
    displayName?: string | null;
    isAdmin?: boolean;
  }): UserRow {
    const row: UserRow = {
      id: input.id ?? uuidv7(),
      email: input.email.trim(),
      passwordHash: input.passwordHash,
      displayName: input.displayName ?? null,
      name: null,
      surnames: null,
      avatarUrl: null,
      isAdmin: input.isAdmin === true ? 1 : 0,
      createdAt: Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO "user" (id, email, password_hash, display_name, is_admin, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.email, row.passwordHash, row.displayName, row.isAdmin, row.createdAt);
    return row;
  }

  findUserByEmail(email: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM \"user\" WHERE email = ?").get(email.trim()) as
      | UserRowRaw
      | undefined;
    return row === undefined ? null : toUserRow(row);
  }

  findUserById(id: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM \"user\" WHERE id = ?").get(id) as
      | UserRowRaw
      | undefined;
    return row === undefined ? null : toUserRow(row);
  }

  // --- sessions ------------------------------------------------------------------

  /** Mint an opaque session token; returns the full token once (store sha256). */
  createSession(userId: string): { token: string; expiresAt: number } {
    const token = `nt_${randomBytes(TOKEN_BYTES).toString("base64url")}`;
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    this.db
      .prepare(
        "INSERT INTO session (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(tokenDigest(token), userId, now, expiresAt);
    return { token, expiresAt };
  }

  /** Session-row count — operator/test observability (the unlock route mints none). */
  sessionCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number }).n;
  }

  /** Resolve a token to its user, extending the expiry (sliding, capped). */
  resolveSession(token: string): { user: SessionUser; expiresAt: number } | null {
    const digest = tokenDigest(token);
    const row = this.db
      .prepare(
        `SELECT s.expires_at AS expires_at, u.id AS id, u.email AS email,
                u.display_name AS display_name, u.name AS name, u.surnames AS surnames,
                u.avatar_url AS avatar_url, u.is_admin AS is_admin
         FROM session s JOIN "user" u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(digest) as
      | { expires_at: number; id: string; email: string; display_name: string | null; name: string | null; surnames: string | null; avatar_url: string | null; is_admin: number }
      | undefined;
    if (row === undefined) return null;
    const now = Date.now();
    if (row.expires_at <= now) {
      this.db.prepare("DELETE FROM session WHERE token_hash = ?").run(digest);
      return null;
    }
    const extended = Math.min(row.expires_at, now) + SESSION_TTL_MS;
    this.db
      .prepare("UPDATE session SET expires_at = ? WHERE token_hash = ?")
      .run(extended, digest);
    return {
      user: {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        name: row.name,
        surnames: row.surnames,
        avatarUrl: row.avatar_url,
        isAdmin: row.is_admin === 1,
      },
      expiresAt: extended,
    };
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM session WHERE token_hash = ?").run(tokenDigest(token));
  }

  // --- workspaces & membership ------------------------------------------------------

  /**
   * Mint a workspace row. With an explicit id the caller is responsible for
   * the id being free — the creation routes answer 409 on a conflict before
   * ever reaching here.
   */
  createWorkspace(
    input: { id?: string; name?: string | null; createdBy?: string | null },
  ): string {
    const id = input.id ?? uuidv7();
    this.db
      .prepare(
        "INSERT INTO workspace (id, name, created_by, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(id, input.name ?? null, input.createdBy ?? null, Date.now());
    return id;
  }

  /** Rename an existing workspace; no-op when the workspace row is missing. */
  renameWorkspace(workspaceId: string, name: string): void {
    this.db
      .prepare("UPDATE workspace SET name = ? WHERE id = ?")
      .run(name, workspaceId);
  }

  /** The remembered "Read later" collection node id (server-local bookkeeping). */
  getReadLaterCollectionId(workspaceId: string): string | undefined {
    const row = this.db
      .prepare("SELECT read_later_collection_id FROM workspace WHERE id = ?")
      .get(workspaceId) as { read_later_collection_id: string | null } | undefined;
    return row?.read_later_collection_id ?? undefined;
  }

  /** Upsert the remembered "Read later" collection id. */
  setReadLaterCollectionId(workspaceId: string, collectionId: string): void {
    this.db
      .prepare(
        `INSERT INTO workspace (id, read_later_collection_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET read_later_collection_id = excluded.read_later_collection_id`,
      )
      .run(workspaceId, collectionId, Date.now());
  }

  addMember(workspaceId: string, userId: string, role = "owner"): void {
    this.db
      .prepare(
        `INSERT INTO workspace_member (workspace_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      )
      .run(workspaceId, userId, role, Date.now());
  }

  membership(workspaceId: string, userId: string): string | null {
    const row = this.db
      .prepare("SELECT role FROM workspace_member WHERE workspace_id = ? AND user_id = ?")
      .get(workspaceId, userId) as { role: string } | undefined;
    return row?.role ?? null;
  }

  /** Set (or upgrade/downgrade) a member's role — the restricted-membership seam. */
  setMemberRole(workspaceId: string, userId: string, role: string): void {
    this.db
      .prepare(
        `INSERT INTO workspace_member (workspace_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role`,
      )
      .run(workspaceId, userId, role, Date.now());
  }

  /** Workspaces with at least one member (claimed). */
  hasAnyMembership(workspaceId: string): boolean {
    return (
      (
        this.db
          .prepare("SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ?")
          .get(workspaceId) as { n: number }
      ).n > 0
    );
  }

  // --- actor → user attribution registry --------------------------------------

  /**
   * Record that `actorId` writes as `userId`. First claim wins (INSERT OR
   * IGNORE — the PK is the actor): a device actor never re-points at another
   * account, and racing first writes converge on one row. The relay calls
   * this for user principals on every authenticated ingest; operator-key
   * writes carry no user and record nothing (they read as the server actor).
   */
  recordActorClaim(actorId: string, userId: string): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO actor_claim (actor_id, user_id, first_seen_at) VALUES (?, ?, ?)",
      )
      .run(actorId, userId, Date.now());
  }

  /**
   * The registry joined with the users table — the client-side "last edited
   * by" resolution surface. Any authenticated principal may read it (the
   * same members who can read the workspace's op log).
   */
  listActorClaims(): Array<{
    actorId: string;
    userId: string;
    email: string;
    displayName: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT c.actor_id AS actor_id, c.user_id AS user_id, u.email AS email, u.display_name AS display_name
         FROM actor_claim c JOIN user u ON u.id = c.user_id
         ORDER BY c.actor_id`,
      )
      .all() as Array<{
      actor_id: string;
      user_id: string;
      email: string;
      display_name: string | null;
    }>;
    return rows.map((row) => ({
      actorId: row.actor_id,
      userId: row.user_id,
      email: row.email,
      displayName: row.display_name,
    }));
  }

  // --- per-node grants (the per-node-sharing proposal, trusted-circle v1) ------

  /**
   * Mint a subtree-inheriting grant. The grantee is an existing account
   * (`granteeUserId`) OR a pending email (`granteeEmail`) that starts
   * matching the moment an account with that email exists — no invite
   * tokens. Coverage itself is never stored: it is a read-time derivation
   * over the derived store's parentage (the grant root's descendant
   * closure), so children created later are covered automatically.
   */
  createGrant(input: {
    workspaceId: string;
    nodeId: string;
    granteeUserId?: string | undefined;
    granteeEmail?: string | undefined;
    role: "read" | "edit";
    createdBy: string;
  }): {
    id: string;
    workspaceId: string;
    nodeId: string;
    granteeUserId: string | null;
    granteeEmail: string | null;
    role: string;
    createdBy: string;
    createdAt: number;
  } {
    const id = uuidv7();
    this.db
      .prepare(
        `INSERT INTO node_grant (id, workspace_id, node_id, grantee_user_id, grantee_email, role, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.nodeId,
        input.granteeUserId ?? null,
        input.granteeEmail ?? null,
        input.role,
        input.createdBy,
        Date.now(),
      );
    this.shareSink?.grantMinted({
      id,
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      granteeUserId: input.granteeUserId ?? null,
      granteeEmail: input.granteeEmail ?? null,
      role: input.role,
      createdBy: input.createdBy,
    });
    return {
      id,
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      granteeUserId: input.granteeUserId ?? null,
      granteeEmail: input.granteeEmail ?? null,
      role: input.role,
      createdBy: input.createdBy,
      createdAt: Date.now(),
    };
  }

  /** Revoke one grant; false when the id names no LIVE grant. Immediate. */
  revokeGrant(id: string): boolean {
    const changed =
      this.db
        .prepare("UPDATE node_grant SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(Date.now(), id).changes > 0;
    if (changed) this.shareSink?.grantRevoked(id);
    return changed;
  }

  /**
   * The LIVE grants on one node (management surface), newest first. Email
   * grants ride along with their pending/resolved state.
   */
  listGrantsForNode(
    workspaceId: string,
    nodeId: string,
  ): Array<{
    id: string;
    nodeId: string;
    granteeUserId: string | null;
    granteeEmail: string | null;
    role: string;
    createdBy: string;
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, node_id, grantee_user_id, grantee_email, role, created_by, created_at
         FROM node_grant WHERE workspace_id = ? AND node_id = ? AND revoked_at IS NULL
         ORDER BY created_at DESC`,
      )
      .all(workspaceId, nodeId) as Array<{
      id: string;
      node_id: string;
      grantee_user_id: string | null;
      grantee_email: string | null;
      role: string;
      created_by: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      nodeId: row.node_id,
      granteeUserId: row.grantee_user_id,
      granteeEmail: row.grantee_email,
      role: row.role,
      createdBy: row.created_by,
      createdAt: row.created_at,
    }));
  }

  /**
   * The LIVE grants matching one user in one workspace — by user id OR by
   * email (the pending-grant resolution: an email grant matches any account
   * carrying that email, case-insensitively, from the moment it exists).
   * This is the write-guard / canView primitive's source set.
   */
  liveGrantsForUser(
    workspaceId: string,
    userId: string,
  ): Array<{ id: string; nodeId: string; role: string }> {
    const rows = this.db
      .prepare(
        `SELECT g.id AS id, g.node_id AS node_id, g.role AS role
         FROM node_grant g JOIN user u ON u.id = ?
         WHERE g.workspace_id = ? AND g.revoked_at IS NULL
           AND (g.grantee_user_id = u.id OR g.grantee_email = u.email COLLATE NOCASE)`,
      )
      .all(userId, workspaceId) as Array<{ id: string; node_id: string; role: string }>;
    return rows.map((row) => ({ id: row.id, nodeId: row.node_id, role: row.role }));
  }

  /**
   * Every LIVE grant matching the user across workspaces — the Shares
   * Inbox surface. Joins the granter's identity and leaves the grantee
   * email on the row so the UI can render "pending" for unmatched emails.
   */
  grantInbox(userId: string): Array<{
    id: string;
    workspaceId: string;
    nodeId: string;
    role: string;
    granteeUserId: string | null;
    granteeEmail: string | null;
    grantedByEmail: string | null;
    grantedByDisplayName: string | null;
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT g.id AS id, g.workspace_id AS workspace_id, g.node_id AS node_id, g.role AS role,
                g.grantee_user_id AS grantee_user_id, g.grantee_email AS grantee_email,
                g.created_at AS created_at,
                granter.email AS granter_email, granter.display_name AS granter_display_name
         FROM node_grant g
         JOIN user u ON u.id = ?
         LEFT JOIN user granter ON granter.id = g.created_by
         WHERE g.revoked_at IS NULL
           AND (g.grantee_user_id = u.id OR g.grantee_email = u.email COLLATE NOCASE)
         ORDER BY g.created_at DESC`,
      )
      .all(userId) as Array<{
      id: string;
      workspace_id: string;
      node_id: string;
      role: string;
      grantee_user_id: string | null;
      grantee_email: string | null;
      created_at: number;
      granter_email: string;
      granter_display_name: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      nodeId: row.node_id,
      role: row.role,
      granteeUserId: row.grantee_user_id,
      granteeEmail: row.grantee_email,
      grantedByEmail: row.granter_email,
      grantedByDisplayName: row.granter_display_name,
      createdAt: row.created_at,
    }));
  }

  /** The restricted-membership predicate (role "member" — everything but "owner"). */
  isRestrictedMember(workspaceId: string, userId: string): boolean {
    const role = this.membership(workspaceId, userId);
    return role !== null && role !== "owner";
  }

  // --- confidential shares (password-sealed reads for non-members) -------------

  createConfidentialShare(input: {
    workspaceId: string;
    nodeId: string;
    recipientEmail: string;
    displayName: string;
    artifact: string;
    salt: string;
    kdf: string;
    createdBy: string;
  }): { id: string; createdAt: number } {
    const id = uuidv7();
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO confidential_share (id, workspace_id, node_id, recipient_email, display_name, artifact, salt, kdf, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.nodeId,
        input.recipientEmail,
        input.displayName,
        input.artifact,
        input.salt,
        input.kdf,
        input.createdBy,
        createdAt,
      );
    this.shareSink?.sealedMinted({
      id,
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      recipientEmail: input.recipientEmail,
      displayName: input.displayName,
      artifact: input.artifact,
      salt: input.salt,
      kdf: input.kdf,
      createdBy: input.createdBy,
    });
    return { id, createdAt };
  }

  /** The ciphertext row when the caller's email matches the recipient. */
  confidentialShareForReader(
    id: string,
    userId: string,
  ): { artifact: string; salt: string; kdf: string } | null {
    const row = this.db
      .prepare(
        `SELECT s.artifact AS artifact, s.salt AS salt, s.kdf AS kdf
         FROM confidential_share s JOIN user u ON u.id = ?
         WHERE s.id = ? AND s.revoked_at IS NULL AND s.recipient_email = u.email COLLATE NOCASE`,
      )
      .get(userId, id) as { artifact: string; salt: string; kdf: string } | undefined;
    return row ?? null;
  }

  revokeConfidentialShare(id: string): boolean {
    const changed =
      this.db
        .prepare("UPDATE confidential_share SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(Date.now(), id).changes > 0;
    if (changed) this.shareSink?.sealedRevoked(id);
    return changed;
  }

  /** The LIVE confidential shares addressed to the user — the inbox surface. */
  confidentialShareInbox(userId: string): Array<{
    id: string;
    workspaceId: string;
    nodeId: string;
    displayName: string;
    grantedByEmail: string | null;
    grantedByDisplayName: string | null;
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT s.id AS id, s.workspace_id AS workspace_id, s.node_id AS node_id,
                s.display_name AS display_name, s.created_at AS created_at,
                granter.email AS granter_email, granter.display_name AS granter_display_name
         FROM confidential_share s
         JOIN user u ON u.id = ?
         LEFT JOIN user granter ON granter.id = s.created_by
         WHERE s.revoked_at IS NULL AND s.recipient_email = u.email COLLATE NOCASE
         ORDER BY s.created_at DESC`,
      )
      .all(userId) as Array<{
      id: string;
      workspace_id: string;
      node_id: string;
      display_name: string;
      created_at: number;
      granter_email: string | null;
      granter_display_name: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      nodeId: row.node_id,
      displayName: row.display_name,
      grantedByEmail: row.granter_email,
      grantedByDisplayName: row.granter_display_name,
      createdAt: row.created_at,
    }));
  }

  /** Every grant row across workspaces (revoked included) — the envelope backfill's source. */
  listAllGrants(): Array<{
    id: string;
    workspaceId: string;
    nodeId: string;
    granteeUserId: string | null;
    granteeEmail: string | null;
    role: string;
    createdBy: string;
    createdAt: number;
    revokedAt: number | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id, node_id, grantee_user_id, grantee_email, role, created_by, created_at, revoked_at
         FROM node_grant ORDER BY created_at DESC`,
      )
      .all() as Array<{
      id: string;
      workspace_id: string;
      node_id: string;
      grantee_user_id: string | null;
      grantee_email: string | null;
      role: string;
      created_by: string;
      created_at: number;
      revoked_at: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      nodeId: row.node_id,
      granteeUserId: row.grantee_user_id,
      granteeEmail: row.grantee_email,
      role: row.role,
      createdBy: row.created_by,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    }));
  }

  /** Every confidential-share row across workspaces (revoked included) — the envelope backfill's source. */
  listAllConfidentialShares(): Array<{
    id: string;
    workspaceId: string;
    nodeId: string;
    recipientEmail: string;
    displayName: string;
    artifact: string;
    salt: string;
    kdf: string;
    createdBy: string;
    createdAt: number;
    revokedAt: number | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id, node_id, recipient_email, display_name, artifact, salt, kdf, created_by, created_at, revoked_at
         FROM confidential_share ORDER BY created_at DESC`,
      )
      .all() as Array<{
      id: string;
      workspace_id: string;
      node_id: string;
      recipient_email: string;
      display_name: string;
      artifact: string;
      salt: string;
      kdf: string;
      created_by: string;
      created_at: number;
      revoked_at: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      nodeId: row.node_id,
      recipientEmail: row.recipient_email,
      displayName: row.display_name,
      artifact: row.artifact,
      salt: row.salt,
      kdf: row.kdf,
      createdBy: row.created_by,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    }));
  }

  listWorkspacesForUser(
    userId: string,
    stats: (workspaceId: string) => { envelopeCount: number; latestSeq: number },
  ): WorkspaceListEntry[] {
    const rows = this.db
      .prepare(
        `SELECT w.id AS id, w.name AS name, m.role AS role, w.created_at AS created_at
         FROM workspace_member m JOIN workspace w ON w.id = m.workspace_id
         WHERE m.user_id = ? ORDER BY w.created_at ASC`,
      )
      .all(userId) as { id: string; name: string | null; role: string; created_at: number }[];
    return rows.map((row) => ({
      ...row,
      createdAt: row.created_at,
      encrypted: this.getWorkspaceKey(row.id) !== undefined,
      ...stats(row.id),
    }));
  }

  /**
   * The operator's workspace directory: every workspace row plus any id that
   * exists only in the relay log (imported/migrated workspaces with no row
   * yet), each tagged role "operator".
   */
  listAllWorkspaces(
    stats: (workspaceId: string) => { envelopeCount: number; latestSeq: number },
  ): WorkspaceListEntry[] {
    const rows = this.db
      .prepare(`SELECT id, name, created_at FROM workspace ORDER BY created_at ASC`)
      .all() as Array<{ id: string; name: string | null; created_at: number }>;
    const known = new Set(rows.map((row) => row.id));
    for (const id of this.listAllWorkspaceIds()) {
      if (!known.has(id)) rows.push({ id, name: null, created_at: 0 });
    }
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      role: "operator",
      createdAt: row.created_at,
      encrypted: this.getWorkspaceKey(row.id) !== undefined,
      ...stats(row.id),
    }));
  }

  /** Every workspace id present in the relay log (migration helper). */
  listAllWorkspaceIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT workspace_id AS id FROM envelope
         UNION SELECT DISTINCT workspace_id FROM snapshot
         UNION SELECT id FROM workspace`,
      )
      .all() as { id: string }[];
    return rows.map((row) => row.id);
  }

  // --- API keys -------------------------------------------------------------------

  /** Mint a key; returns the row plus the full token (shown to the user once). */
  createApiKey(userId: string, name: string, scopes?: string[]): { row: ApiKeyRow; token: string } {
    const token = generateApiKeyToken();
    const id = uuidv7();
    this.db
      .prepare(
        `INSERT INTO api_key (id, user_id, name, key_hash, prefix, created_at, scopes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        name.trim() || "API key",
        tokenDigest(token),
        token.slice(0, 12),
        Date.now(),
        scopes !== undefined ? JSON.stringify(scopes) : null,
      );
    const row = this.db.prepare("SELECT * FROM api_key WHERE id = ?").get(id) as ApiKeyRaw;
    return { row: toApiKeyRow(row), token };
  }

  listApiKeys(userId: string): ApiKeyRow[] {
    const rows = this.db
      .prepare("SELECT * FROM api_key WHERE user_id = ? ORDER BY created_at ASC")
      .all(userId) as ApiKeyRaw[];
    return rows.map(toApiKeyRow);
  }

  /**
   * Install the opaque machine-key custody record ({salt, wrappedMaster} —
   * both b64u, produced client-side) for an existing key. Idempotent: an
   * installed record is never overwritten (the installer saw the token
   * once; a re-install race would brick the wrap). Returns null when the
   * key is unknown or revoked.
   */
  installApiKeyCustody(
    userId: string,
    keyId: string,
    salt: string,
    wrappedMaster: string,
  ): "installed" | "already" | null {
    const key = this.db
      .prepare("SELECT custody_wrap, revoked_at FROM api_key WHERE id = ? AND user_id = ?")
      .get(keyId, userId) as { custody_wrap: string | null; revoked_at: number | null } | undefined;
    if (key === undefined || key.revoked_at !== null) return null;
    if (key.custody_wrap !== null) return "already";
    this.db
      .prepare("UPDATE api_key SET custody_salt = ?, custody_wrap = ? WHERE id = ?")
      .run(salt, wrappedMaster, keyId);
    return "installed";
  }

  /**
   * The opaque custody record for the key authenticating with `token`
   * itself (the GET /api-keys/self/custody surface). Revoked keys and
   * human keys answer null — key existence stays unrevealed.
   */
  apiKeyCustodyForToken(token: string): { keyId: string; salt: string; wrappedMaster: string } | null {
    const row = this.db
      .prepare("SELECT id, custody_salt, custody_wrap, revoked_at FROM api_key WHERE key_hash = ?")
      .get(tokenDigest(token)) as
      | { id: string; custody_salt: string | null; custody_wrap: string | null; revoked_at: number | null }
      | undefined;
    if (
      row === undefined ||
      row.revoked_at !== null ||
      row.custody_salt === null ||
      row.custody_wrap === null
    ) {
      return null;
    }
    return { keyId: row.id, salt: row.custody_salt, wrappedMaster: row.custody_wrap };
  }

  revokeApiKey(userId: string, keyId: string): boolean {
    // Custody clears with the revocation: a revoked key's wrap must not
    // linger (possession of the token would otherwise still unlock content).
    const result = this.db
      .prepare(
        "UPDATE api_key SET revoked_at = ?, custody_salt = NULL, custody_wrap = NULL " +
          "WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      )
      .run(Date.now(), keyId, userId);
    return result.changes > 0;
  }

  /**
   * Resolve a key to its owning user id (and the key's own row id — self-
   * revocation); updates last_used_at. `scopes` is null for unrestricted
   * keys.
   */
  resolveApiKey(token: string): { userId: string; isAdmin: boolean; keyId: string; scopes: string[] | null } | null {

    const row = this.db
      .prepare(
        `SELECT k.id AS key_id, k.revoked_at AS revoked_at, k.scopes AS scopes,
                u.id AS user_id, u.is_admin AS is_admin
         FROM api_key k JOIN "user" u ON u.id = k.user_id
         WHERE k.key_hash = ?`,
      )
      .get(tokenDigest(token)) as
      | { key_id: string; revoked_at: number | null; scopes: string | null; user_id: string; is_admin: number }
      | undefined;
    if (row === undefined || row.revoked_at !== null) return null;
    this.db
      .prepare("UPDATE api_key SET last_used_at = ? WHERE id = ?")
      .run(Date.now(), row.key_id);
    return {
      userId: row.user_id,
      isAdmin: row.is_admin === 1,
      keyId: row.key_id,
      scopes: row.scopes === null ? null : (JSON.parse(row.scopes) as string[]),
    };
  }

  // --- password-derived keys ------------------------------------------------------

  getKdfRecord(userId: string): KdfRecord | null {
    const row = this.db
      .prepare(
        `SELECT kdf_salt, kdf_n, kdf_r, kdf_p, wrapped_master_key, key_verifier, kdf_key_fp
         FROM "user" WHERE id = ?`,
      )
      .get(userId) as
      | {
          kdf_salt: string | null;
          kdf_n: number | null;
          kdf_r: number | null;
          kdf_p: number | null;
          wrapped_master_key: string | null;
          key_verifier: string | null;
          kdf_key_fp: string | null;
        }
      | undefined;
    if (
      row === undefined ||
      row.kdf_salt === null ||
      row.kdf_n === null ||
      row.kdf_r === null ||
      row.kdf_p === null ||
      row.wrapped_master_key === null ||
      row.key_verifier === null
    ) {
      return null;
    }
    return {
      algorithm: "scrypt",
      N: row.kdf_n,
      r: row.kdf_r,
      p: row.kdf_p,
      salt: row.kdf_salt,
      wrappedMasterKey: row.wrapped_master_key,
      keyVerifier: row.key_verifier,
      ...(row.kdf_key_fp !== null ? { keyFp: row.kdf_key_fp } : {}),
    };
  }

  /** Install a replacement kdf record (password change / recovery redeem). */
  replaceKdfRecord(userId: string, record: KdfRecord): void {
    this.db
      .prepare(
        `UPDATE "user" SET kdf_salt = ?, kdf_n = ?, kdf_r = ?, kdf_p = ?,
                wrapped_master_key = ?, key_verifier = ?, kdf_key_fp = ? WHERE id = ?`,
      )
      .run(
        record.salt,
        record.N,
        record.r,
        record.p,
        record.wrappedMasterKey,
        record.keyVerifier,
        record.keyFp ?? null,
        userId,
      );
  }

  // --- recovery codes (opaque wraps; the plaintext code never reaches storage) ----

  /** Replace the user's recovery set (generating a new set revokes the old). */
  replaceRecoveryCodes(
    userId: string,
    records: Array<{ id: string; salt: string; wrappedRecovery: string; verifier: string }>,
  ): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM recovery_code WHERE user_id = ?").run(userId);
      const insert = this.db.prepare(
        `INSERT INTO recovery_code (id, user_id, salt, wrapped_recovery, verifier, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const now = Date.now();
      for (const record of records) {
        insert.run(record.id, userId, record.salt, record.wrappedRecovery, record.verifier, now);
      }
    });
    run();
  }

  /** The user's live recovery records (ids + creation stamps — no code material). */
  listRecoveryCodes(userId: string): Array<{ id: string; createdAt: number }> {
    return (
      this.db
        .prepare("SELECT id, created_at AS created_at FROM recovery_code WHERE user_id = ? ORDER BY created_at ASC")
        .all(userId) as Array<{ id: string; created_at: number }>
    ).map((row) => ({ id: row.id, createdAt: row.created_at }));
  }

  /** The record's public material for the redeem flow (no verifier — that stays server-side). */
  getRecoveryCode(id: string): { userId: string; salt: string; wrappedRecovery: string; verifier: string } | null {
    const row = this.db
      .prepare("SELECT user_id, salt, wrapped_recovery, verifier FROM recovery_code WHERE id = ?")
      .get(id) as { user_id: string; salt: string; wrapped_recovery: string; verifier: string } | undefined;
    if (row === undefined) return null;
    return { userId: row.user_id, salt: row.salt, wrappedRecovery: row.wrapped_recovery, verifier: row.verifier };
  }

  /** Burn a code (redeem = one-time use). */
  deleteRecoveryCode(id: string): void {
    this.db.prepare("DELETE FROM recovery_code WHERE id = ?").run(id);
  }

  /** Remove a workspace and all its membership rows (owner-initiated delete). */
  deleteWorkspace(workspaceId: string): void {
    this.db.prepare("DELETE FROM workspace_member WHERE workspace_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM workspace_member_key WHERE workspace_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM workspace_key_state WHERE workspace_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM workspace_key WHERE workspace_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM subtree_key_wrap WHERE workspace_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM subtree_key_grant WHERE workspace_id = ?").run(workspaceId);
    this.db.prepare("DELETE FROM workspace WHERE id = ?").run(workspaceId);
  }

  // --- subtree capability keys + bearer write capabilities ---------------------

  putSubtreeKeyGrant(
    workspaceId: string,
    keyId: string,
    rootNodeId: string,
    createdBy: string,
    wraps: Array<{ userId: string; wrappedKey: string; role: "read" | "edit"; writeTokenHash?: string | undefined }>,
  ): void {
    const run = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT root_node_id, revoked_at FROM subtree_key_grant WHERE workspace_id = ? AND key_id = ?")
        .get(workspaceId, keyId) as { root_node_id: string; revoked_at: number | null } | undefined;
      if (existing !== undefined && existing.revoked_at === null && existing.root_node_id !== rootNodeId) {
        throw new Error("subtree keyId is already bound to a different root node — rotate to a fresh key");
      }
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO subtree_key_grant (workspace_id, key_id, root_node_id, created_by, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, NULL)
           ON CONFLICT(workspace_id, key_id) DO UPDATE SET revoked_at = NULL`,
        )
        .run(workspaceId, keyId, rootNodeId, createdBy, now);
      const upsert = this.db.prepare(
        `INSERT INTO subtree_key_wrap (workspace_id, key_id, user_id, wrapped_key, role, write_token_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, key_id, user_id) DO UPDATE SET
           wrapped_key = excluded.wrapped_key, role = excluded.role, write_token_hash = excluded.write_token_hash`,
      );
      for (const wrap of wraps) {
        if (this.membership(workspaceId, wrap.userId) === null) {
          throw new Error(`subtree wrap names non-member ${wrap.userId}`);
        }
        if (wrap.role === "edit" && (wrap.writeTokenHash === undefined || wrap.writeTokenHash === "")) {
          throw new Error(`edit wrap for ${wrap.userId} requires a writeTokenHash`);
        }
        upsert.run(
          workspaceId,
          keyId,
          wrap.userId,
          wrap.wrappedKey,
          wrap.role,
          wrap.role === "edit" ? wrap.writeTokenHash! : null,
          now,
        );
      }
    });
    run();
  }

  listSubtreeKeysForMember(
    workspaceId: string,
    userId: string,
  ): Array<{ keyId: string; rootNodeId: string; role: "read" | "edit"; wrappedKey: string; canWrite: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT g.key_id, g.root_node_id, w.role, w.wrapped_key, w.write_token_hash
         FROM subtree_key_grant g
         JOIN subtree_key_wrap w ON w.workspace_id = g.workspace_id AND w.key_id = g.key_id
         WHERE g.workspace_id = ? AND w.user_id = ? AND g.revoked_at IS NULL
         ORDER BY g.created_at ASC`,
      )
      .all(workspaceId, userId) as Array<{
      key_id: string;
      root_node_id: string;
      role: "read" | "edit";
      wrapped_key: string;
      write_token_hash: string | null;
    }>;
    return rows.map((row) => ({
      keyId: row.key_id,
      rootNodeId: row.root_node_id,
      role: row.role,
      wrappedKey: row.wrapped_key,
      canWrite: row.role === "edit" && row.write_token_hash !== null,
    }));
  }

  getSubtreeKeyGrant(
    workspaceId: string,
    keyId: string,
  ): { keyId: string; rootNodeId: string; revokedAt: number | null } | null {
    const row = this.db
      .prepare("SELECT key_id, root_node_id, revoked_at FROM subtree_key_grant WHERE workspace_id = ? AND key_id = ?")
      .get(workspaceId, keyId) as
      | { key_id: string; root_node_id: string; revoked_at: number | null }
      | undefined;
    return row === undefined
      ? null
      : { keyId: row.key_id, rootNodeId: row.root_node_id, revokedAt: row.revoked_at };
  }

  revokeSubtreeKey(workspaceId: string, keyId: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE subtree_key_grant SET revoked_at = ? WHERE workspace_id = ? AND key_id = ? AND revoked_at IS NULL",
      )
      .run(Date.now(), workspaceId, keyId);
    if (result.changes > 0) {
      this.db.prepare("DELETE FROM subtree_key_wrap WHERE workspace_id = ? AND key_id = ?").run(workspaceId, keyId);
    }
    return result.changes > 0;
  }

  /** Constant-time check of a restricted writer's b64u 32-byte bearer token against their live edit wrap. */
  verifyWriteCapability(workspaceId: string, userId: string, keyId: string, token: string): boolean {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const row = this.db
      .prepare(
        `SELECT w.write_token_hash
         FROM subtree_key_wrap w
         JOIN subtree_key_grant g ON g.workspace_id = w.workspace_id AND g.key_id = w.key_id
         WHERE w.workspace_id = ? AND w.user_id = ? AND w.key_id = ?
           AND w.role = 'edit' AND g.revoked_at IS NULL`,
      )
      .get(workspaceId, userId, keyId) as { write_token_hash: string | null } | undefined;
    if (row?.write_token_hash == null) return false;
    const raw = Buffer.from(token.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (raw.length !== 32) return false;
    const presented = Buffer.from(createHash("sha256").update(raw).digest("base64url"), "utf8");
    const stored = Buffer.from(row.write_token_hash, "utf8");
    if (presented.length !== stored.length) {
      timingSafeEqual(presented, presented);
      return false;
    }
    return timingSafeEqual(presented, stored);
  }

  /** Profile fields editable from user settings (all optional). */
  updateProfile(
    userId: string,
    input: {
      displayName?: string | null | undefined;
      name?: string | null | undefined;
      surnames?: string | null | undefined;
      avatarUrl?: string | null | undefined;
    },
  ): void {
    const map: Record<string, string | null | undefined> = {
      display_name: input.displayName,
      name: input.name,
      surnames: input.surnames,
      avatar_url: input.avatarUrl,
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [column, value] of Object.entries(map)) {
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        values.push(value);
      }
    }
    if (sets.length === 0) return;
    values.push(userId);
    this.db.prepare(`UPDATE "user" SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  /** Backfill the KDF record for accounts that predate it (idempotent). */
  async ensureKdfRecord(userId: string, password: string): Promise<KdfRecord> {
    const existing = this.getKdfRecord(userId);
    if (existing !== null) return existing;
    const record = await createKdfRecord(password);
    this.replaceKdfRecord(userId, record);
    return record;
  }

  // --- E2EE workspace-key custody (opaque wrapped keys) ----------------------

  /** The account's X25519 key-distribution keypair (public + master-wrapped private). */
  getUserKeypair(userId: string): { publicKey: string; wrappedPrivateKey: string } | null {
    const row = this.db
      .prepare("SELECT key_public, key_wrapped_private FROM \"user\" WHERE id = ?")
      .get(userId) as { key_public: string | null; key_wrapped_private: string | null } | undefined;
    if (row?.key_public == null || row.key_wrapped_private == null) return null;
    return { publicKey: row.key_public, wrappedPrivateKey: row.key_wrapped_private };
  }

  /** First-write-wins install of the account keypair; false when a different keypair exists. */
  putUserKeypair(userId: string, publicKey: string, wrappedPrivateKey: string): boolean {
    const existing = this.getUserKeypair(userId);
    if (existing !== null) {
      return existing.publicKey === publicKey && existing.wrappedPrivateKey === wrappedPrivateKey;
    }
    this.db
      .prepare("UPDATE \"user\" SET key_public = ?, key_wrapped_private = ? WHERE id = ?")
      .run(publicKey, wrappedPrivateKey, userId);
    return true;
  }

  /** The workspace's wrapped key, or undefined when the workspace is keyless. */
  getWorkspaceKey(workspaceId: string): string | undefined {
    const row = this.db
      .prepare("SELECT wrapped_key FROM workspace_key WHERE workspace_id = ?")
      .get(workspaceId) as { wrapped_key: string } | undefined;
    return row?.wrapped_key;
  }

  /** Store the epoch-0 wrap for the creating/keying member (first write wins). */
  putWorkspaceKey(workspaceId: string, userId: string, wrappedKey: string): void {
    const now = Date.now();
    const run = this.db.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO workspace_key (workspace_id, wrapped_key, updated_at) VALUES (?, ?, ?)")
        .run(workspaceId, wrappedKey, now);
      if (this.membership(workspaceId, userId) !== null) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO workspace_member_key (workspace_id, user_id, epoch, wrapped_key, created_at)
             VALUES (?, ?, 0, ?, ?)`,
          )
          .run(workspaceId, userId, wrappedKey, now);
      }
      this.db
        .prepare("INSERT OR IGNORE INTO workspace_key_state (workspace_id, active_epoch) VALUES (?, 0)")
        .run(workspaceId);
    });
    run();
  }

  /** The workspace's active keyring epoch (0 before any rotation). */
  getActiveKeyEpoch(workspaceId: string): number {
    const row = this.db
      .prepare("SELECT active_epoch FROM workspace_key_state WHERE workspace_id = ?")
      .get(workspaceId) as { active_epoch: number } | undefined;
    return row?.active_epoch ?? 0;
  }

  /** Every epoch wrap held by one member, ascending by epoch. */
  getMemberKeys(workspaceId: string, userId: string): Array<{ epoch: number; wrappedKey: string }> {
    const rows = this.db
      .prepare(
        `SELECT epoch, wrapped_key FROM workspace_member_key
         WHERE workspace_id = ? AND user_id = ? ORDER BY epoch ASC`,
      )
      .all(workspaceId, userId) as Array<{ epoch: number; wrapped_key: string }>;
    return rows.map((row) => ({ epoch: row.epoch, wrappedKey: row.wrapped_key }));
  }

  /** The highest-epoch wrap held by one member (what single-key clients fetch). */
  getLatestMemberKey(workspaceId: string, userId: string): { epoch: number; wrappedKey: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT epoch, wrapped_key FROM workspace_member_key
         WHERE workspace_id = ? AND user_id = ? ORDER BY epoch DESC LIMIT 1`,
      )
      .get(workspaceId, userId) as { epoch: number; wrapped_key: string } | undefined;
    return row === undefined ? undefined : { epoch: row.epoch, wrappedKey: row.wrapped_key };
  }

  /** Members of a workspace with their public key-distribution keys. */
  listWorkspaceMembers(workspaceId: string): Array<{
    userId: string;
    email: string;
    displayName: string | null;
    role: string;
    keyPublic: string | null;
    hasKey: boolean;
  }> {
    const rows = this.db
      .prepare(
        `SELECT u.id AS user_id, u.email, u.display_name, u.key_public, m.role,
                EXISTS (SELECT 1 FROM workspace_member_key k WHERE k.workspace_id = m.workspace_id AND k.user_id = u.id) AS has_key
         FROM workspace_member m JOIN "user" u ON u.id = m.user_id
         WHERE m.workspace_id = ? ORDER BY m.created_at ASC`,
      )
      .all(workspaceId) as Array<{
      user_id: string;
      email: string;
      display_name: string | null;
      key_public: string | null;
      role: string;
      has_key: number;
    }>;
    return rows.map((row) => ({
      userId: row.user_id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      keyPublic: row.key_public,
      hasKey: row.has_key === 1,
    }));
  }

  /** Add a member together with their sealed wraps for epochs 0..activeEpoch (atomic). */
  addMemberWithKeys(
    workspaceId: string,
    userId: string,
    role: "owner" | "member",
    keys: Array<{ epoch: number; wrappedKey: string }>,
  ): void {
    const now = Date.now();
    const run = this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO workspace_member (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)")
        .run(workspaceId, userId, role, now);
      const insertKey = this.db.prepare(
        `INSERT INTO workspace_member_key (workspace_id, user_id, epoch, wrapped_key, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const key of keys) insertKey.run(workspaceId, userId, key.epoch, key.wrappedKey, now);
    });
    run();
  }

  /**
   * Atomically rotate the workspace keyring to `newEpoch` (must be
   * activeEpoch + 1): every remaining member MUST have a wrap in `wraps`,
   * and `removeUserId` (when given) loses membership, wraps, and node grants
   * in the same transaction.
   */
  rotateWorkspaceKeys(
    workspaceId: string,
    newEpoch: number,
    wraps: Array<{ userId: string; wrappedKey: string }>,
    removeUserId?: string,
  ): void {
    const run = this.db.transaction(() => {
      const active = this.getActiveKeyEpoch(workspaceId);
      if (newEpoch !== active + 1) {
        throw new Error(`stale key rotation: active epoch is ${active}, got ${newEpoch}`);
      }
      const members = this.listWorkspaceMembers(workspaceId).filter((m) => m.userId !== removeUserId);
      const wrapByUser = new Map(wraps.map((w) => [w.userId, w.wrappedKey]));
      if (wrapByUser.size !== wraps.length) {
        throw new Error("duplicate userId in rotation wraps");
      }
      for (const member of members) {
        if (!wrapByUser.has(member.userId)) {
          throw new Error(`rotation is missing a wrap for member ${member.userId}`);
        }
      }
      for (const userId of wrapByUser.keys()) {
        if (!members.some((m) => m.userId === userId)) {
          throw new Error(`rotation wrap names non-member ${userId}`);
        }
      }
      const now = Date.now();
      if (removeUserId !== undefined) {
        this.db.prepare("DELETE FROM workspace_member WHERE workspace_id = ? AND user_id = ?").run(workspaceId, removeUserId);
        this.db.prepare("DELETE FROM workspace_member_key WHERE workspace_id = ? AND user_id = ?").run(workspaceId, removeUserId);
        this.db.prepare("DELETE FROM subtree_key_wrap WHERE workspace_id = ? AND user_id = ?").run(workspaceId, removeUserId);
        this.db.prepare("UPDATE node_grant SET revoked_at = ? WHERE workspace_id = ? AND grantee_user_id = ? AND revoked_at IS NULL").run(now, workspaceId, removeUserId);
      }
      const insertKey = this.db.prepare(
        `INSERT INTO workspace_member_key (workspace_id, user_id, epoch, wrapped_key, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const [userId, wrappedKey] of wrapByUser) {
        insertKey.run(workspaceId, userId, newEpoch, wrappedKey, now);
      }
      this.db
        .prepare(
          `INSERT INTO workspace_key_state (workspace_id, active_epoch) VALUES (?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET active_epoch = excluded.active_epoch`,
        )
        .run(workspaceId, newEpoch);
    });
    run();
  }

  // --- per-user UI prefs (favorites/recents — server-side UI state) ---

  /** The account's prefs: ONE opaque blob (wrapped or unwrapped). */
  getUserPrefs(userId: string): { blob: string; updatedAt: number } {
    const row = this.db
      .prepare("SELECT blob, updated_at FROM user_prefs WHERE user_id = ?")
      .get(userId) as { blob: string | null; updated_at: number } | undefined;
    if (row === undefined || row.blob === null) {
      // Never written — the unwrapped empty default.
      return {
        blob: JSON.stringify({ v: 1, favorites: [], recents: [], cardsAlgorithm: "fsrs", adsApiToken: "" }),
        updatedAt: 0,
      };
    }
    return { blob: row.blob, updatedAt: row.updated_at };
  }

  /** Upsert the opaque prefs blob verbatim (last write wins; the client owns the shape). */
  updateUserPrefs(userId: string, blob: string): { blob: string; updatedAt: number } {
    const updatedAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO user_prefs (user_id, favorites, recents, cards_algorithm, ads_api_token, updated_at, blob)
         VALUES (?, '[]', '[]', 'fsrs', NULL, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at`,
      )
      .run(userId, updatedAt, blob);
    return { blob, updatedAt };
  }

// --- per-user UI prefs (favorites/recents — server-side UI state) ---


  // --- node-scoped hosted views (custom tabs — the prefs channel) --------------

  /** The surface's custom views in tab order (dense sequence). Node-scoped: every user of the deployment shares them. */
  listNodeViews(nodeId: string, sectionKey: string): NodeViewRow[] {
    return (
      this.db
        .prepare(
          `SELECT id, node_id, section_key, name, sequence, query_ast, created_at, updated_at
           FROM node_view
           WHERE node_id = ? AND section_key = ?
           ORDER BY sequence ASC, created_at ASC`,
        )
        .all(nodeId, sectionKey) as NodeViewRaw[]
    ).map(toNodeViewRow);
  }

  /** The row, or null when the id does not exist. */
  getNodeView(viewId: string): NodeViewRow | null {
    const row = this.db
      .prepare(
        `SELECT id, node_id, section_key, name, sequence, query_ast, created_at, updated_at
         FROM node_view WHERE id = ?`,
      )
      .get(viewId) as NodeViewRaw | undefined;
    return row === undefined ? null : toNodeViewRow(row);
  }

  /**
   * Create a custom view, appended after the surface's current last tab.
   * The (node, section, name) unique key is the only collision source —
   * the route maps it to 409.
   */
  createNodeView(input: {
    nodeId: string;
    sectionKey: string;
    name: string;
    queryAst: unknown;
  }): NodeViewRow {
    const now = Date.now();
    const id = uuidv7();
    const last = this.db
      .prepare(
        `SELECT COALESCE(MAX(sequence), -1) AS last FROM node_view
         WHERE node_id = ? AND section_key = ?`,
      )
      .get(input.nodeId, input.sectionKey) as { last: number };
    this.db
      .prepare(
        `INSERT INTO node_view (id, node_id, section_key, name, sequence, query_ast, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.nodeId,
        input.sectionKey,
        input.name,
        last.last + 1,
        JSON.stringify(input.queryAst),
        now,
        now,
      );
    return this.getNodeView(id)!;
  }

  /** Patch a view's name and/or query; the unique key maps collisions to 409 at the route. */
  patchNodeView(viewId: string, patch: { name?: string; queryAst?: unknown }): NodeViewRow | null {
    const current = this.getNodeView(viewId);
    if (current === null) return null;
    this.db
      .prepare(
        `UPDATE node_view SET
           name = COALESCE(?, name),
           query_ast = COALESCE(?, query_ast),
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? null,
        patch.queryAst !== undefined ? JSON.stringify(patch.queryAst) : null,
        Date.now(),
        viewId,
      );
    return this.getNodeView(viewId);
  }

  /**
   * Reorder the surface's tabs: the body is the full ordered id list (the
   * client owns ordering, like the prefs lists); sequences are rewritten
   * 0..n-1 in one transaction. Unknown ids fail loud at the route; a list
   * that would drop a row fails loud here (the WHERE guards make dropped
   * ids survive with their old sequence — detect and throw instead).
   */
  reorderNodeViews(
    nodeId: string,
    sectionKey: string,
    orderedIds: string[],
  ): NodeViewRow[] {
    const reorder = this.db.transaction(() => {
      orderedIds.forEach((viewId, index) => {
        this.db
          .prepare(
            `UPDATE node_view SET sequence = ?, updated_at = ?
             WHERE id = ? AND node_id = ? AND section_key = ?`,
          )
          .run(index, Date.now(), viewId, nodeId, sectionKey);
      });
    });
    reorder();
    const views = this.listNodeViews(nodeId, sectionKey);
    const expected = new Set(orderedIds);
    const sequences = views.map((view) => view.sequence);
    const dense = sequences.every((seq, index) => seq === index);
    if (!dense || views.some((view) => !expected.has(view.id))) {
      throw new Error("node view reorder must name every view exactly once");
    }
    return views;
  }

  /** Delete a view; returns false when the row does not exist (404 there). */
  deleteNodeView(viewId: string): boolean {
    const result = this.db.prepare("DELETE FROM node_view WHERE id = ?").run(viewId);
    return result.changes > 0;
  }

  close(): void {
    this.db.close();
  }
}

// --- per-account login lockout -------------------------------------------------------

interface LockoutEntry {
  count: number;
  firstFailureAt: number;
  lockedUntil: number;
}

export interface LockoutStatus {
  locked: boolean;
  retryAfterSeconds: number;
}

/**
 * In-memory per-account lockout (5 failures within 15 min → locked for
 * 15 min). Deliberately not persisted: a restart clears both the failure
 * count and any active lock, the accepted fleet-wide tradeoff (Sonarly,
 * NextExplorer do the same).
 */
export class AccountLockout {
  private readonly entries = new Map<string, LockoutEntry>();

  private entry(email: string): LockoutEntry {
    const key = email.toLowerCase();
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = { count: 0, firstFailureAt: 0, lockedUntil: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }

  status(email: string, now = Date.now()): LockoutStatus {
    const entry = this.entry(email);
    if (entry.lockedUntil > now) {
      return { locked: true, retryAfterSeconds: Math.ceil((entry.lockedUntil - now) / 1000) };
    }
    if (entry.lockedUntil !== 0 && entry.lockedUntil <= now) {
      // Lock expired: reset the window.
      entry.count = 0;
      entry.lockedUntil = 0;
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  /** Record a failure; returns the resulting lock state. */
  recordFailure(email: string, now = Date.now()): LockoutStatus {
    const entry = this.entry(email);
    if (now - entry.firstFailureAt > LOCKOUT_WINDOW_MS) {
      entry.count = 0;
      entry.firstFailureAt = now;
    }
    entry.count += 1;
    if (entry.count >= LOCKOUT_THRESHOLD) {
      entry.lockedUntil = now + LOCKOUT_DURATION_MS;
      entry.count = 0;
      entry.firstFailureAt = 0;
    }
    return this.status(email, now);
  }

  recordSuccess(email: string): void {
    this.entries.delete(email.toLowerCase());
  }
}
