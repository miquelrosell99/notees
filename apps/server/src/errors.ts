/**
 * Error envelope (WIRE.md): every endpoint failure answers
 * {"error": {code, message, status}} with stable machine codes.
 *
 * The code list below IS the pinned taxonomy. Every AppError a
 * route throws must use one of these codes, the OpenAPI document
 * (`src/openapi.ts`) exposes the same table under `x-error-codes`, and
 * test/error-taxonomy.test.ts fails on any drift between the three
 * (union ↔ taxonomy ↔ routes actually throwing it).
 */

export type ErrorCode =
  | "unauthenticated"
  | "invalid_ticket"
  | "forbidden"
  | "scope_denied"
  | "validation_failed"
  | "keying_required"
  | "not_found"
  | "rate_limited"
  | "conflict"
  | "already_provisioned"
  | "invalid_credentials"
  | "account_locked"
  | "idempotency_replay"
  | "attach_failed"
  | "resolver_disabled"
  | "resolver_unavailable"
  | "no_identifier_found"
  | "feature_disabled"
  | "e2ee_required"
  | "invalid_timezone"
  | "no_snapshot"
  | "internal";

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export interface ErrorBody {
  error: { code: string; message: string; status: number };
}

export function errorBody(status: number, code: ErrorCode, message: string): ErrorBody {
  return { error: { code, message, status } };
}

/**
 * The pinned taxonomy: code → HTTP status → one-line meaning.
 * `status` is the canonical status (what the OpenAPI document and the error
 * envelope pin); `aliases` lists additional statuses the code legitimately
 * answers with today (e.g. the permanent-delete confirm guard answers 400
 * rather than 422 — pre-existing behavior kept additive). `internal` is the
 * 500 fallback of the global error handler; every other code is thrown
 * explicitly by route code. `scope_denied` is the 403 a scoped API key
 * gets when a route needs a scope the key does not carry;
 * `idempotency_replay` is the 409 for reusing an Idempotency-Key with a
 * different request than the original.
 */
export const ERROR_TAXONOMY: Readonly<
  Record<ErrorCode, { status: number; aliases?: readonly number[]; description: string }>
> = {
  unauthenticated: { status: 401, description: "missing, unknown, or expired credentials" },
  invalid_ticket: { status: 401, description: "WS admission ticket unknown, expired, or bound to another workspace (single-use; consumed on attempt)" },
  forbidden: { status: 403, description: "authenticated but not allowed (membership, role, self-revocation rules)" },
  scope_denied: { status: 403, description: "a scoped API key called a route outside its scope set" },
  validation_failed: {
    status: 422,
    aliases: [400, 416],
    description: "body/query/payload failed schema validation (fail loud, never half-applied)",
  },
  // the creation gate: POST /workspaces and the clone route refuse to mint
  // a workspace without a wrappedKey bundle (keying is unconditional — no
  // env switch) — the 422 names the missing bundle and precedes the mint.
  keying_required: { status: 422, description: "workspace creation requires a wrappedKey bundle (keying is mandatory)" },
  not_found: { status: 404, description: "the addressed object/class/asset/workspace/snapshot does not exist" },
  rate_limited: { status: 429, description: "a fixed-window limiter refused the call (global IP, relay batch, login)" },
  conflict: { status: 409, description: "write rejected: id already exists, stale base revision, or conflicting state" },
  already_provisioned: { status: 409, description: "POST /setup after the first account exists" },
  invalid_credentials: { status: 401, description: "login rejected (unknown email or wrong password, indistinguishable)" },
  account_locked: { status: 429, description: "per-account login lockout after 5 failures in 15 minutes" },
  idempotency_replay: { status: 409, description: "an Idempotency-Key was replayed with a different request than the original" },
  // the upload route's fail-loud guard — the CAS bytes stored but the
  // asset.attach write never reached the log (never half-attach; observed
  // as 801 silent losses in a bulk run).
  attach_failed: { status: 500, description: "the upload's asset.attach write never reached the log (fail loud, never half-attach)" },
  // GET /api/resolve metadata egress: the workspace's sources settings turned
  // the resolver hard-off (task-5 web toggle owns the bit).
  resolver_disabled: { status: 403, description: "the metadata resolver is disabled by the workspace's sources settings" },
  // the resolver's upstream provider (Crossref / OpenLibrary / arXiv) failed,
  // answered an error status, or timed out — the identifier never resolved.
  resolver_unavailable: { status: 502, description: "the metadata provider failed or timed out" },
  // POST /api/resolve/pdf: the PDF bytes carried no extractable DOI — there
  // is nothing to resolve (the scan is documented on the route).
  no_identifier_found: { status: 422, description: "the PDF carried no extractable identifier (DOI)" },
  // POST /api/capture/web-page: the workspace's readItLater feature row is
  // disabled (F2: an absent row means enabled, so only an explicit
  // disabled row answers this).
  feature_disabled: { status: 403, description: "the workspace's readItLater feature is disabled" },
  // Workspace is end-to-end encrypted and the server holds no plaintext
  // channel: capture rides the tab relay; /compact and /clone refuse to
  // image the stripped derived projection and name the keyed-client route.
  e2ee_required: { status: 409, description: "workspace is end-to-end encrypted — use a keyed client (the server never images sealed stores)" },
  // POST /api/calendars: the subscription's timezone must be a real IANA
  // zone (the feed's times convert into it).
  invalid_timezone: { status: 422, description: "the calendar subscription's timezone is not a valid IANA zone" },
  no_snapshot: { status: 409, description: "a log prune was requested for a workspace no stored snapshot covers — upload a restore point first" },
  internal: { status: 500, description: "unclassified server failure (the only code not thrown by route code)" },
};

/** Taxonomy codes a route can throw explicitly (`internal` is the handler fallback). */
export const THROWN_ERROR_CODES: readonly ErrorCode[] = (
  Object.keys(ERROR_TAXONOMY) as ErrorCode[]
).filter((code) => code !== "internal");
