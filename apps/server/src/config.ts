/**
 * Server configuration from the environment.
 *
 *  - NOTEES_DATA_DIR (default ./data): relay log, snapshots, derived DBs,
 *    CAS asset bytes, and the bootstrap API-key file all live under here;
 *  - NOTEES_API_KEY: bootstrap key (`nk_` + 32 chars). When absent, the first
 *    boot generates a key and persists it to <dataDir>/api_key.txt (0600) so
 *    the operator can recover it; the key is logged once on generation;
 *  - NOTEES_PORT (default 8377), NOTEES_HOST (default 0.0.0.0);
 *  - NOTEES_SIGNUP_ENABLED (default off): open POST /auth/signup so visitors
 *    can create their own (non-admin) accounts. Off → the route answers 404,
 *    the surface does not exist at all (the sonarly pattern);
 *  - NOTEES_CORS_ORIGIN: comma-separated browser origins allowed to call the
 *    API cross-origin (web client served from another origin/port). Absent/empty
 *    (default) sends no CORS headers: same-origin and non-browser clients (CLI)
 *    are unaffected, browsers are denied. `*` allows any origin — LAN-trusted
 *    deployments only, there is no cookie/credential surface to protect.
 *  - NOTEES_RESOLVER_TIMEOUT_MS (default 10000): the metadata resolver's
 *    (GET /api/resolve) per-request upstream timeout.
 *  - NOTEES_WORD_ADDIN_DIR: the Word add-in statics directory served at
 *    /word/ (GET only, no auth); empty/absent (default) disables hosting.
 *
 * Workspace keying has no env switch: creation (POST /workspaces and the
 * clone route) always requires a wrappedKey bundle — creation without one
 * answers 422 keying_required. The only carve-out is the seeded demo
 * fixtures' exemption allowlist (KEYING_EXEMPT_WORKSPACE_IDS, auth.ts), and
 * the test suites' internal config seam (`requireKeyed`, NOT env-reachable).
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const API_KEY_PATTERN = /^nk_[A-Za-z0-9_-]{32}$/;

export interface ServerConfig {
  dataDir: string;
  apiKey: string;
  port: number;
  host: string;
  logger: boolean;
  /** Envelopes per workspace per minute accepted by the relay (30k). */
  relayBatchPerMinute: number;
  /** Global fallback: requests per minute per IP (WIRE.md). */
  globalRequestsPerMinute: number;
  /** Media size cap (50MB). */
  maxMediaBytes: number;
  /** Document (pdf/epub) size cap (100MB). */
  maxDocumentBytes: number;
  /** Login attempts per minute per IP (account routes). */
  loginPerMinute: number;
  /**
   * Open registration (NOTEES_SIGNUP_ENABLED): POST /auth/signup exists and
   * creates non-admin accounts. Default false — the route 404s when off.
   */
  signupEnabled: boolean;
  /**
   * Workspace keying requirement: ALWAYS true in production — the field is an
   * internal test seam only (the wsTicketTtlMs pattern), never parsed from an
   * env var: the creation routes reject a workspace without a wrappedKey
   * bundle (422 keying_required). The seeded demo fixtures are exempt via
   * KEYING_EXEMPT_WORKSPACE_IDS (auth.ts).
   */
  requireKeyed: boolean;
  /**
   * Browser origins allowed to call the API cross-origin: the desktop
   * shell's fixed webview origins (DESKTOP_CORS_ORIGINS, always present)
   * plus any NOTEES_CORS_ORIGIN entries (web client on another origin/port).
   */
  corsOrigins: string[];
  /**
   * WS admission-ticket lifetime (`POST /tickets`, WIRE.md). Internal test
   * hook — not env-configurable; unset means the 60 s default.
   */
  wsTicketTtlMs?: number;
  /**
   * The metadata resolver's per-request provider timeout (GET /api/resolve
   * metadata egress; NOTEES_RESOLVER_TIMEOUT_MS, default 10 s — an
   * AbortController cancels the upstream call past it).
   */
  resolverTimeoutMs: number;
  /**
   * Word add-in statics directory served at /word/ (GET only, no auth;
   * NOTEES_WORD_ADDIN_DIR). Absent or empty (the default) disables hosting —
   * the route answers 404.
   */
  wordAddinDir?: string;
  /**
   * The share read source (NOTEES_SHARE_READS): "envelope" (default) serves
   * the unified share surface from the consolidated digest-only envelope;
   * "legacy" is the rollback switch — reads come from the retained legacy
   * tables while dual-write stays active, so flipping back is zero-data-movement.
   */
  shareReads: "envelope" | "legacy";
  /**
   * The announced legacy-plaintext cutoff (NOTEES_LEGACY_SHARE_CUTOFF, epoch
   * millis; absent = none announced): past it, live link shares still serving
   * server-rendered PLAINTEXT are revoked (never deleted) and listed to the
   * owner — the sealed-only migration's enforcement arm. Resealing itself is
   * always client-side (the server cannot reseal E2EE content).
   */
  legacyShareCutoff: number | null;
}

export function generateApiKey(): string {
  // 24 random bytes → exactly 32 base64url characters.
  return `nk_${randomBytes(24).toString("base64url")}`;
}

export function isValidApiKeyShape(key: string): boolean {
  return API_KEY_PATTERN.test(key);
}

export interface ApiKeyResolution {
  apiKey: string;
  /** True when the key was generated on this boot (log it once). */
  generated: boolean;
}

/** Resolve the active API key: env > key file > generate + persist. */
export function resolveApiKey(dataDir: string, env: NodeJS.ProcessEnv = process.env): ApiKeyResolution {
  mkdirSync(dataDir, { recursive: true });
  const fromEnv = env.NOTEES_API_KEY;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    if (!isValidApiKeyShape(fromEnv)) {
      throw new Error(`NOTEES_API_KEY must match ${API_KEY_PATTERN} (got "${fromEnv.slice(0, 8)}…")`);
    }
    return { apiKey: fromEnv, generated: false };
  }
  const keyFile = join(dataDir, "api_key.txt");
  if (existsSync(keyFile)) {
    const stored = readFileSync(keyFile, "utf8").trim();
    if (!isValidApiKeyShape(stored)) {
      throw new Error(`refusing to start: ${keyFile} does not contain a valid nk_ API key`);
    }
    return { apiKey: stored, generated: false };
  }
  const apiKey = generateApiKey();
  writeFileSync(keyFile, `${apiKey}\n`, { mode: 0o600 });
  return { apiKey, generated: true };
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer (got "${raw}")`);
  }
  return value;
}

function boolFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

/**
 * Parse NOTEES_CORS_ORIGIN: a comma (or whitespace) separated origin list.
 * An entry of `*` becomes the wildcard origin. Absent/empty → no extra
 * origins (the desktop origins below still apply).
 */
export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[,\s]+/)
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

/**
 * The Tauri desktop shell's webview origins — fixed by the platform, and
 * unspoofable from a regular browser (the origin exists only inside a Tauri
 * webview; a website cannot mint it). Always allowed: the desktop app is a
 * first-class client like the CLI, and header-based auth carries no ambient
 * browser credentials, so this opens nothing a non-browser client could not
 * already do.
 */
export const DESKTOP_CORS_ORIGINS: readonly string[] = [
  "http://tauri.localhost",
  "tauri://localhost",
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig & { generatedKey: boolean } {
  const dataDir = resolve(env.NOTEES_DATA_DIR ?? "./data");
  const { apiKey, generated } = resolveApiKey(dataDir, env);
  const envCorsOrigins = parseCorsOrigins(env.NOTEES_CORS_ORIGIN);
  return {
    dataDir,
    apiKey,
    generatedKey: generated,
    port: intFromEnv(env, "NOTEES_PORT", 8377),
    host: env.NOTEES_HOST ?? "0.0.0.0",
    logger: env.NOTEES_LOG?.toLowerCase() !== "false",
    relayBatchPerMinute: intFromEnv(env, "NOTEES_RELAY_BATCH_PER_MINUTE", 30_000),
    globalRequestsPerMinute: intFromEnv(env, "NOTEES_GLOBAL_REQ_PER_MINUTE", 10_000),
    maxMediaBytes: intFromEnv(env, "NOTEES_MAX_MEDIA_BYTES", 50 * 1024 * 1024),
    maxDocumentBytes: intFromEnv(env, "NOTEES_MAX_DOCUMENT_BYTES", 100 * 1024 * 1024),
    loginPerMinute: intFromEnv(env, "NOTEES_LOGIN_PER_MINUTE", 10),
    signupEnabled: boolFromEnv(env, "NOTEES_SIGNUP_ENABLED", false),
    // Keying is unconditional — no env switch (the test suites inject
    // requireKeyed: false through the config object directly, see test/helpers.ts).
    requireKeyed: true,
    corsOrigins: [
      ...envCorsOrigins,
      ...DESKTOP_CORS_ORIGINS.filter((origin) => !envCorsOrigins.includes(origin)),
    ],
    resolverTimeoutMs: intFromEnv(env, "NOTEES_RESOLVER_TIMEOUT_MS", 10_000),
    wordAddinDir: env.NOTEES_WORD_ADDIN_DIR ?? "",
    shareReads: env.NOTEES_SHARE_READS?.trim().toLowerCase() === "legacy" ? "legacy" : "envelope",
    legacyShareCutoff:
      env.NOTEES_LEGACY_SHARE_CUTOFF !== undefined && env.NOTEES_LEGACY_SHARE_CUTOFF.trim().length > 0
        ? intFromEnv(env, "NOTEES_LEGACY_SHARE_CUTOFF", 0)
        : null,
  };
}
