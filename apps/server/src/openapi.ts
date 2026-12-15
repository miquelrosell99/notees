/**
 * The OpenAPI 3.1 contract of the HTTP surface — served at
 * GET /api/openapi.json and gated in CI by the route-coverage test
 * (test/openapi-coverage.test.ts): every route the Fastify app actually
 * registers must appear here, so the document cannot drift from the code.
 *
 * Hand-maintained route table, honest about depth: summaries, parameters,
 * request bodies, and the pinned error taxonomy are normative; entity
 * response schemas are described where the API pins the shape (error
 * envelope, probes, create/update bodies) and left open
 * (`additionalProperties: true`, no invented fields) elsewhere. Cross-cutting
 * facts live in top-level extensions, all backed by code:
 *
 *  - `x-error-codes` — the pinned taxonomy (src/errors.ts).
 *  - `x-rate-limits`  — the real fixed-window limiters.
 *  - `x-api-key-scopes` — the scope vocabulary and enforcement rules.
 */

import { ERROR_TAXONOMY } from "./errors.js";
import { API_SCOPES } from "./scopes.js";

type HttpMethod = "get" | "post" | "patch" | "put" | "delete";

type JsonSchema = Record<string, unknown>;

interface OperationSpec {
  summary: string;
  description?: string;
  tags: [string, ...string[]];
  /** Path parameters beyond `:id` — a plain string is described as uuid;
   * pass `{ description, format? }` when the surface's identity law differs
   * (share tokens are opaque base64url, not uuid). */
  params?: Record<string, string | { description: string; format?: string }>;
  /** Query parameters the route reads (name → description). */
  query?: Record<string, { description: string; type?: string; required?: boolean }>;
  requestBody?: JsonSchema;
  /** Response for the success status: description + schema. */
  success?: { status?: number; description: string; schema?: JsonSchema };
  /** scope a scoped API key must carry for this operation. */
  requiredScope?: string;
  /** the mutation honors the Idempotency-Key header. */
  idempotency?: boolean;
  /** Extra error codes this operation throws, beyond the base {401,403,429}. */
  errors?: string[];
  /** WebSocket endpoint (not plain HTTP) — documented, flagged. */
  webSocket?: boolean;
  /**
   * Auth-free route (healthz, version, meta, openapi, server-info, setup,
   * login): answers carry no 401/403 (the global 429 still applies unless
   * rateLimitExempt).
   */
  public?: boolean;
  /** Exempt from the global per-IP limiter (only /healthz). */
  rateLimitExempt?: boolean;
}

/** OperationSpec plus its route path while building (path stripped before emit). */
interface InternalOperationSpec extends OperationSpec {
  __path?: string;
}

const errorRef: JsonSchema = { $ref: "#/components/schemas/ErrorEnvelope" };

function errorResponse(description: string): JsonSchema {
  return {
    description,
    content: { "application/json": { schema: errorRef } },
  };
}

function jsonContent(schema: JsonSchema | undefined): JsonSchema {
  return {
    "application/json": {
      schema: schema ?? { type: "object", additionalProperties: true },
    },
  };
}

/** The shared error set: success first, then auth (unless public), then route-specific codes. */
function responsesFor(spec: OperationSpec): JsonSchema {
  const responses: JsonSchema = {};
  const successStatus = spec.success?.status ?? 200;
  responses[String(successStatus)] = {
    description: spec.success?.description ?? "Success",
    content: jsonContent(spec.success?.schema),
  };
  const base = spec.public === true
    ? []
    : ["unauthenticated", "forbidden"];
  const codes = new Set<string>([
    ...base,
    ...(spec.rateLimitExempt === true ? [] : ["rate_limited"]),
    ...(spec.errors ?? []),
  ]);
  for (const code of codes) {
    const entry = ERROR_TAXONOMY[code as keyof typeof ERROR_TAXONOMY];
    if (entry === undefined) continue;
    responses[String(entry.status)] = errorResponse(`${code}: ${entry.description}`);
  }
  responses.default = errorResponse("internal: unclassified server failure");
  return responses;
}

function operationFor(spec: InternalOperationSpec): JsonSchema {
  const parameters: JsonSchema[] = [];
  const idPattern = /\/:id(\/|$)/;
  if (idPattern.test(spec.__path ?? "")) {
    parameters.push({
      name: "id",
      in: "path",
      required: true,
      // Surfaces whose identity law is NOT UUIDv7 (plugin ids are
      // reverse-domain or UUID) pass their own description via params.
      description:
        spec.params?.id ?? "UUIDv7 node/class/property-schema/workspace id (identity is always the uuid).",
      schema: spec.params?.id !== undefined ? { type: "string" } : { type: "string", format: "uuid" },
    });
  }
  for (const [name, param] of Object.entries(spec.params ?? {})) {
    if (name === "id") continue; // handled above — the identity law differs per surface
    const description = typeof param === "string" ? param : param.description;
    const format = typeof param === "string" ? "uuid" : (param.format ?? "string");
    parameters.push({
      name,
      in: "path",
      required: true,
      description,
      schema: { type: "string", ...(format === "uuid" ? { format: "uuid" } : {}) },
    });
  }
  for (const [name, param] of Object.entries(spec.query ?? {})) {
    parameters.push({
      name,
      in: "query",
      required: param.required ?? false,
      description: param.description,
      schema: { type: param.type ?? "string" },
    });
  }
  const operation: JsonSchema = {
    summary: spec.summary,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    tags: spec.tags,
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(spec.requestBody !== undefined
      ? {
          requestBody: {
            required: true,
            content: jsonContent(spec.requestBody),
          },
        }
      : {}),
    responses: responsesFor(spec),
  };
  if (spec.requiredScope !== undefined) operation["x-required-scope"] = spec.requiredScope;
  if (spec.idempotency === true) operation["x-idempotency-key"] = true;
  if (spec.webSocket === true) operation["x-webSocket"] = true;
  return operation;
}

/** uuid-shaped object id used across request bodies. */
const objectIdField: JsonSchema = { type: "string", format: "uuid" };

const accountPublicJwkBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kty", "crv", "x", "y"],
  properties: {
    kty: { const: "EC" },
    crv: { const: "P-256" },
    x: { type: "string", description: "canonical base64url, 32 bytes" },
    y: { type: "string", description: "canonical base64url, 32 bytes" },
  },
};

const recipientWrapBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["suite", "version", "workspaceId", "recipientId", "keyEpoch", "ephemeralPublicJwk", "salt", "sealedKey"],
  properties: {
    suite: { const: "notees-p256-ecdh-hkdf-sha256-aes-256-gcm" },
    version: { const: 1 },
    workspaceId: objectIdField,
    recipientId: objectIdField,
    keyEpoch: { type: "integer", minimum: 0 },
    ephemeralPublicJwk: accountPublicJwkBody,
    salt: { type: "string", description: "canonical base64url, 16 bytes" },
    sealedKey: { type: "string", description: "canonical base64url, 60 bytes (iv, tag, and wrapped AES-256 key)" },
  },
};

const accountKeysBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["publicJwk", "wrappedPrivateJwk", "fingerprint"],
  properties: {
    publicJwk: accountPublicJwkBody,
    wrappedPrivateJwk: { type: "string", description: "the account private JWK sealed with the account master key" },
    fingerprint: { type: "string", description: "base64url SHA-256 of the canonical public-JWK thumbprint" },
  },
};

const createObjectBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    isClass: { type: "boolean", description: "true declares a class node (always a root)" },
    isEmbedded: { type: "boolean", description: "embedding flag for parented non-class nodes (Revision 12)" },
    name: { type: "string", description: "initial text content (title-is-content)" },
    contentAst: { type: "array", items: { type: "object", additionalProperties: true }, description: "SCHEMA.md content tokens" },
    classIds: { type: "array", items: objectIdField },
    parentId: { ...objectIdField, nullable: true },
    id: { ...objectIdField, description: "caller-chosen id (deterministic ids); a taken id fails 409 conflict" },
  },
};

const updateObjectBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    isEmbedded: { type: "boolean", description: "embedding-flag toggle (promotion/demotion, Revision 12)" },
    icon: { type: "string" },
    color: { description: "preset token or #RRGGBB; null clears (SCHEMA.md color grammar)" },
    contentAst: { type: "array", items: { type: "object", additionalProperties: true } },
    coverAssetId: { ...objectIdField, nullable: true, description: "page cover asset node; null clears (wire node field)" },
    bannerAssetId: { ...objectIdField, nullable: true, description: "page banner asset node; null clears (wire node field)" },
    aliasedNodeId: { ...objectIdField, nullable: true, description: "the main page a node alias points at; null clears (wire node field)" },
    baseRevision: {
      type: "object",
      additionalProperties: false,
      properties: { physical: { type: "integer" }, logical: { type: "integer" } },
      description:
        "optimistic-concurrency guard: the node's `hlc` as last seen; a stale value fails 409 conflict. The field never enters the op payload (HTTP-layer check only).",
    },
  },
};

const propertyWriteBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["propertySchemaId", "value"],
  properties: {
    propertySchemaId: objectIdField,
    value: {},
    idx: { type: "integer", minimum: 0, default: 0 },
    metadata: { type: "object", additionalProperties: true },
  },
};

const queryBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ast"],
  properties: {
    ast: { description: "the versioned QueryAST (validated fail-loud by parseQueryAst)" },
  },
};

const apiKeyCreateBody: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: {
    name: { type: "string" },
    scopes: {
      type: "array",
      items: { type: "string", enum: API_SCOPES },
      description:
        "optional scope set; omit for the unrestricted default. Scoped keys are object-API-only: the relay surface rejects them with 403 scope_denied.",
    },
  },
};

/**
 * The route table. Keys are Fastify-style paths (`:param`); the builder
 * converts them to OpenAPI `{param}` form. The coverage test asserts this
 * table ↔ the live Fastify registration are the same set.
 */
const ROUTES: Array<[HttpMethod, string, InternalOperationSpec]> = [
  // --- public probes & developer self-description -------------------------------
  ["get", "/healthz", {
    summary: "Liveness probe (auth-free, for doctors and load balancers)",
    tags: ["Meta"],
    public: true,
    rateLimitExempt: true,
    success: { description: `{ "ok": true }` },
  }],
  ["get", "/api/version", {
    summary: "Server + wire protocol version probe (auth-free)",
    tags: ["Meta"],
    public: true,
  }],
  ["get", "/api/meta", {
    summary: "Server self-description: version, wire protocol versions, default workspace, setup state",
    description:
      "The default workspace id is a fixed system uuid (identity.ts), safe to expose unauthenticated; per-account workspace listing lives behind auth at GET /api/workspaces.",
    tags: ["Meta"],
    public: true,
  }],
  ["get", "/api/openapi.json", {
    summary: "This OpenAPI 3.1 document (the published HTTP contract)",
    tags: ["Meta"],
    public: true,
  }],
  ["get", "/api/operations", {
    summary: "Paginated read of the workspace's relay operation log (agent-safety feed)",
    description:
      "Cursor-paginated over the server seq, same shape as relay catch-up. Read access: any authenticated principal with workspace membership (or the operator key); scoped API keys need the objects.read scope.",
    tags: ["Meta"],
    query: {
      workspaceId: { description: "workspace uuid (defaults to the server default workspace)", type: "string" },
      afterSeq: { description: "return envelopes with seq > afterSeq", type: "integer" },
      limit: { description: "page size (default 1000, max 10000)", type: "integer" },
    },
    requiredScope: "objects.read",
    errors: ["validation_failed", "not_found"],
  }],
  ["get", "/word/*", {
    summary: "Word add-in statics (manifest + task-pane assets), auth-free by design",
    description:
      "Serves the Office.js add-in's files from NOTEES_WORD_ADDIN_DIR (unset → 404). Public: the add-in holds no credentials; only the localhost CLI bridge is authoritative. GET only; path traversal refused.",
    tags: ["Word add-in"],
    public: true,
    success: { description: "the requested static file" },
  }],

  // --- account & auth ---------------------------------------------------------------
  ["get", "/api/server-info", {
    summary: "First-run probe: setupRequired, signupEnabled, version, protocol versions",
    tags: ["Account"],
    public: true,
  }],
  ["post", "/api/setup", {
    summary: "Initial setup: create the first (admin) account (refused once any account exists)",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["email", "password"],
      properties: {
        email: { type: "string", format: "email" },
        password: { type: "string", minLength: 8, maxLength: 256 },
        displayName: { type: "string" },
      },
    },
    success: { status: 201, description: "session token, account, and the KDF record" },
    public: true,
    errors: ["validation_failed", "already_provisioned", "rate_limited"],
  }],
  ["post", "/api/auth/signup", {
    summary: "Open registration (NOTEES_SIGNUP_ENABLED only): create a non-admin account",
    description: "Gated by the NOTEES_SIGNUP_ENABLED env flag (default off): when disabled the route answers 404 — the surface does not exist at all. The account starts workspace-less; the login screen only offers the link while /api/server-info advertises signupEnabled.",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["email", "password"],
      properties: {
        email: { type: "string", format: "email" },
        password: { type: "string", minLength: 8, maxLength: 256 },
        displayName: { type: "string" },
      },
    },
    success: { status: 201, description: "session token, the new account (isAdmin false), and the KDF record" },
    public: true,
    errors: ["validation_failed", "not_found", "conflict", "rate_limited"],
  }],
  ["post", "/api/auth/login", {
    summary: "Email + password → session token",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["email", "password"],
      properties: { email: { type: "string" }, password: { type: "string" } },
    },
    public: true,
    errors: ["validation_failed", "invalid_credentials", "account_locked", "rate_limited"],
  }],
  ["post", "/api/auth/unlock", {
    summary: "Email + password → the kdf record ONLY (no session is minted)",
    description:
      "The unlock re-prompt's password check: validates the password (same scrypt verify, per-IP rate limit and per-account lockout as login — it is a password oracle) and returns the password-derived key record so the client can re-derive the master key. The caller already holds a live credential, so NO session row is created.",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["email", "password"],
      properties: { email: { type: "string" }, password: { type: "string" } },
    },
    public: true,
    success: { description: "{ kdf } — the password-derived key record; no token, no session" },
    errors: ["validation_failed", "invalid_credentials", "account_locked", "rate_limited"],
  }],
  ["post", "/api/auth/change-password", {
    summary: "Rewrap the master key under a new password (session required)",
    description:
      "Installs a replacement kdf record. The current password is verified; the new record's keyFp (HMAC fingerprint of the master key) MUST match the stored record's — the sameness gate that stops a mistyped new password from locking every other device out. Legacy stored records without a fingerprint are accepted with a one-time server warning. Sessions and API keys stay valid (the master key is unchanged); other devices need the new password at next unlock.",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["currentPassword", "newKdfRecord"],
      properties: {
        currentPassword: { type: "string" },
        newKdfRecord: { type: "object", additionalProperties: false, description: "the full scrypt kdf record INCLUDING keyFp" },
      },
    },
    errors: ["validation_failed", "invalid_credentials", "unauthenticated"],
  }],
  ["post", "/api/auth/recovery-codes", {
    summary: "Install a fresh set of recovery-code records (session required; revokes the previous set)",
    description:
      "Stores the OPAQUE recovery records the client built: per code, {id = b64u(SHA256(code)), salt, wrappedRecovery = AES-GCM wrap of the master key under scrypt(code, salt), verifier = HMAC for the redeem check}. The plaintext code, the recovery key, and the master key never reach the server.",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["records"],
      properties: { records: { type: "array", items: { type: "object" }, description: "1–50 opaque records" } },
    },
    errors: ["validation_failed", "unauthenticated"],
  }],
  ["get", "/api/auth/recovery-codes", {
    summary: "The account's live recovery records (ids + creation stamps only — session required)",
    tags: ["Account"],
  }],
  ["get", "/api/auth/recovery/:id", {
    summary: "A recovery record's public material (salt + wrapped master) for the redeem flow",
    description:
      "Public by design (the caller is locked out): returns the salt and the wrapped master key so the client can derive the recovery key from the typed code and unwrap. The verifier stays server-side. 404 for unknown or already-used codes.",
    tags: ["Account"],
    public: true,
    errors: ["not_found"],
  }],
  ["post", "/api/auth/redeem-recovery", {
    summary: "Redeem a recovery code — burn it and rewrap the master key under a new password",
    description:
      "The locked-out path: the client sends the record id, the verifier it computed from the typed code, and the new kdf record. A wrong verifier is 401 and the record is NOT burned (a typo must not cost a one-time code); the new record's keyFp must match the stored one (same master key); on success the code is deleted and the new record installed. Login rate limits apply.",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["id", "verifier", "newKdfRecord"],
      properties: {
        id: { type: "string" },
        verifier: { type: "string" },
        newKdfRecord: { type: "object", additionalProperties: false },
      },
    },
    public: true,
    errors: ["validation_failed", "invalid_credentials", "not_found", "rate_limited"],
  }],
  ["post", "/api/auth/logout", {
    summary: "Revoke the current session (session token required)",
    tags: ["Account"],
  }],
  ["get", "/api/auth/me", {
    summary: "The authenticated account (the operator key answers as a synthetic owner identity)",
    tags: ["Account"],
  }],
  ["post", "/api/auth/keys", {
    summary: "Install the account's P-256 agreement identity (account session or user API key; first write wins)",
    description: "Validates the canonical public JWK, its SHA-256 fingerprint, and the opaque wrapped private JWK. Repeating the identical record is idempotent; attempting to replace it answers 409.",
    tags: ["Account"],
    requestBody: accountKeysBody,
    success: { status: 201, description: "the installed public and wrapped-private identity", schema: accountKeysBody },
    errors: ["validation_failed", "conflict"],
  }],
  ["get", "/api/auth/keys", {
    summary: "Read the caller's public and wrapped-private agreement identity",
    tags: ["Account"],
    success: { description: "the caller's identity", schema: accountKeysBody },
    errors: ["not_found"],
  }],
  ["get", "/api/users/:userId/key", {
    summary: "Read another account's public agreement key and fingerprint",
    description: "The response never includes wrappedPrivateJwk or any other private material.",
    tags: ["Account"],
    params: { userId: "the account uuid" },
    success: {
      description: "public identity only",
      schema: {
        type: "object", additionalProperties: false, required: ["userId", "publicJwk", "fingerprint"],
        properties: { userId: objectIdField, publicJwk: accountPublicJwkBody, fingerprint: { type: "string" } },
      },
    },
    errors: ["not_found"],
  }],
  ["get", "/api/invitations/incoming", {
    summary: "List workspace invitations addressed to the caller by account id or email",
    tags: ["Workspaces"],
  }],
  ["post", "/api/invitations/:invitationId/accept", {
    summary: "Accept an invitation with a usable current-epoch recipient wrap",
    description: "Atomically installs the recipient wrap and creates membership. Awaiting-key, stale-epoch, wrong-recipient, and already-member attempts create no membership.",
    tags: ["Workspaces"],
    params: { invitationId: "the invitation uuid" },
    errors: ["not_found", "forbidden", "conflict"],
  }],
  ["post", "/api/invitations/:invitationId/decline", {
    summary: "Decline an incoming workspace invitation without creating membership",
    tags: ["Workspaces"],
    params: { invitationId: "the invitation uuid" },
    errors: ["not_found", "forbidden", "conflict"],
  }],
  ["get", "/api/actors", {
    summary: "Actor → user attribution registry (for resolving created-by / last-edited-by to a human)",
    description:
      "Every envelope carries a per-device actorId, not a user account. The relay records actorId → userId at first authenticated ingest (first claim wins); this route exposes the registry joined with the users table (email + display name). Any authenticated principal may read it. Clients fall back to the raw actorId prefix when an actor has no claim (operator-key writes, unclaimed devices).",
    tags: ["Account"],
  }],
  ["patch", "/api/auth/me", {
    summary: "Update profile fields (display name, name, surnames, avatar)",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      properties: {
        displayName: { type: ["string", "null"] },
        name: { type: ["string", "null"] },
        surnames: { type: ["string", "null"] },
        avatarUrl: { type: ["string", "null"] },
      },
    },
    errors: ["validation_failed"],
  }],
  ["get", "/api/me/prefs", {
    summary: "Per-user UI prefs: favorites + recents + the cards scheduler + the ADS API token (server-side UI state, not op-log state)",
    description:
      "favorites/recents are UI preferences, so they live in the sync server's per-user prefs store, NOT the operation log (\"device state is never an op\" stands). The row also carries the caller's own ADS (Astrophysics Data System) API credential for bibcode metadata lookups — `adsApiToken` is null when unset, returned to the OWNING user only, and sent on to api.adsabs.harvard.edu alone (the resolver's egress contract). Scoped to the authenticated principal (account session or per-user API key owner).",
    tags: ["Account"],
  }],
  ["post", "/api/admin/prune", {
    summary: "OPERATOR or workspace OWNER: prune log envelopes a stored snapshot covers, keeping a retention tail",
    description:
      "The trigger the WIRE.md compaction design ships without: deletes envelopes with seq <= the latest stored snapshot's watermark AND physical older than retentionDays (default 30 — the tail keeps recent value-history readable), records a compaction_segment row, and VACUUMs (vacuum:false skips). Refuses 409 no_snapshot when no snapshot covers the workspace — upload a restore point first; the watermark resolves server-side from latestSnapshot, never from client input. Authorized for the operator API key or the workspace owner's session (the web client's auto-prune after a successful restore-point upload rides the owner path).",
    tags: ["Admin"],
    requiredScope: "admin",
    errors: ["validation_failed", "no_snapshot", "forbidden", "unauthenticated"],
  }],
  ["put", "/api/me/prefs", {
    summary: "Merge-patch per-user UI prefs (each present list replaces its column; order-preserving dedupe, then caps)",
    description:
      "favorites ≤ 500 and recents ≤ 50 uuid-shaped node ids (validated after dedupe); a present cardsAlgorithm (\"sm2\" | \"fsrs\") replaces the scalar; a present adsApiToken (string ≤ 256 chars, or null/\"\" to clear) replaces the ADS credential column. At least one key required. Last write wins per list — the client owns ordering. No idempotency key: a retry replays the same full-list body harmlessly.",
    tags: ["Account"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      properties: {
        favorites: { type: "array", items: objectIdField, description: "ordered starred node ids (cap 500)" },
        recents: { type: "array", items: objectIdField, description: "most-recent-first node ids (cap 50)" },
        cardsAlgorithm: { type: "string", enum: ["sm2", "fsrs"], description: "the memorization-cards scheduler" },
        adsApiToken: { type: ["string", "null"], description: "the ADS API credential (null/\"\" clears it)" },
      },
    },
    errors: ["validation_failed"],
  }],
  ["get", "/api/nodes/:nodeId/sections/:sectionKey/views", {
    summary: "Node-scoped hosted views (custom tabs) for one surface of one node, in tab order",
    description:
      "Cross-device UI state on the prefs channel (like favorites/recents — never op-log state), but node-scoped: every user of the deployment shares a node's tabs (applied to system sections too). The default view is derived-not-stored: no default row exists, an empty table renders factory behavior. sectionKey ∈ linked-references | unlinked-mentions | classed-nodes, or the '-' sentinel for the empty key (a query node's main query).",
    tags: ["Nodes"],
    params: {
      nodeId: "the page/class/query node the surface lives on",
      sectionKey: "linked-references | unlinked-mentions | classed-nodes | - (empty = main query)",
    },
  }],
  ["post", "/api/nodes/:nodeId/sections/:sectionKey/views", {
    summary: "Create a hosted view (appends after the last tab)",
    description:
      "queryAst must parse against QueryAST v2 (the same grammar the FilterBuilderModal produces — a transient filter persists verbatim). The name is unique per (node, section) — a collision is 409. There is deliberately no viewMode: view modes are transient surface state, not stored.",
    tags: ["Nodes"],
    params: {
      nodeId: "the page/class/query node the surface lives on",
      sectionKey: "linked-references | unlinked-mentions | classed-nodes | - (empty = main query)",
    },
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["name", "queryAst"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120, description: "tab label (unique per surface)" },
        queryAst: { description: "QueryAST v2 (validated against the zod schema)" },
      },
    },
    success: { status: 201, description: "the created view" },
    errors: ["validation_failed", "conflict"],
  }],
  ["patch", "/api/nodes/:nodeId/sections/:sectionKey/views/:viewId", {
    summary: "Patch a hosted view — rename it and/or rewrite its query",
    description:
      "The row must exist and live on this node+surface — anything else is 404. A name collision on the surface's unique key is 409. The queryAst, when present, must parse against QueryAST v2; a rename-only patch omits it. At least one of name/queryAst is required.",
    tags: ["Nodes"],
    params: {
      nodeId: "the page/class/query node the surface lives on",
      sectionKey: "linked-references | unlinked-mentions | classed-nodes | - (empty = main query)",
      viewId: "the node view id (uuid)",
    },
    requestBody: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 120 },
        queryAst: { description: "QueryAST v2 (validated against the zod schema)" },
      },
    },
    errors: ["validation_failed", "not_found", "conflict"],
  }],
  ["put", "/api/nodes/:nodeId/sections/:sectionKey/views/order", {
    summary: "Reorder the surface's views (the full ordered id list; sequences rewrite 0..n-1)",
    description:
      "The client owns ordering, like the prefs lists. orderedIds must name every view of the surface exactly once — anything else is 422.",
    tags: ["Nodes"],
    params: {
      nodeId: "the page/class/query node the surface lives on",
      sectionKey: "linked-references | unlinked-mentions | classed-nodes | - (empty = main query)",
    },
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["orderedIds"],
      properties: { orderedIds: { type: "array", minItems: 1, items: objectIdField } },
    },
    errors: ["validation_failed"],
  }],
  ["delete", "/api/nodes/:nodeId/sections/:sectionKey/views/:viewId", {
    summary: "Delete a hosted view (204)",
    description:
      "Deleting every row of a surface restores factory behavior — the default view is derived-not-stored, so reset-to-default is just this route over all rows.",
    tags: ["Nodes"],
    params: {
      nodeId: "the page/class/query node the surface lives on",
      sectionKey: "linked-references | unlinked-mentions | classed-nodes | - (empty = main query)",
      viewId: "the node view id (uuid)",
    },
    success: { status: 204, description: "deleted" },
    errors: ["not_found"],
  }],
  ["get", "/api/workspaces", {
    summary: "The account's workspaces (membership view, with envelope stats and per-workspace encrypted flag; the operator key sees the whole directory)",
    tags: ["Workspaces"],
  }],
  ["post", "/api/workspaces", {
    summary: "Create a workspace (the creator becomes owner; session required)",
    description:
      "The body MAY carry a client-chosen `id` (uuid). Keying requires either the legacy wrappedKey string or an epoch-0 recipientWrap for the creator; both may be supplied for dual-read migration. A taken id answers 409 and nothing is minted.",
    tags: ["Workspaces"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", format: "uuid" },
        name: { type: "string" },
        wrappedKey: { type: "string", description: "legacy creator epoch-0 wrap" },
        recipientWrap: recipientWrapBody,
      },
    },
    success: { status: 201, description: "the new workspace id, owner role, currentKeyEpoch, and keyStatus" },
    errors: ["validation_failed", "keying_required", "conflict"],
  }],
  ["patch", "/api/workspaces/:id", {
    summary: "Rename a workspace (owner-only; non-members get 404)",
    tags: ["Workspaces"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: { name: { type: "string", minLength: 1 } },
    },
    errors: ["validation_failed", "not_found", "conflict"],
  }],
  ["delete", "/api/workspaces/:id", {
    summary: "Delete a workspace AND its data (relay log, snapshots, sealed assets, and custody; owner-only)",
    tags: ["Workspaces"],
    errors: ["not_found", "conflict"],
  }],
  ["get", "/api/workspaces/:id/key", {
    summary: "The workspace's wrapped E2EE key (member-scoped; opaque to the server)",
    description:
      "E2EE custody: one wrapped-key string per workspace, wrapped by the client with the account master key — the server never sees either key. A user without membership gets 404 (key existence is not revealed), as does a member when no key is stored; an API-key principal (operator) gets 403 — keys are user custody, not operator.",
    tags: ["Workspaces"],
    success: { description: "the wrapped key", schema: { type: "object", additionalProperties: false, properties: { wrappedKey: { type: "string" } }, required: ["wrappedKey"] } },
    errors: ["unauthenticated", "forbidden", "not_found"],
  }],
  ["put", "/api/workspaces/:id/key", {
    summary: "Store the workspace's wrapped E2EE key (member-scoped; FIRST write wins)",
    description:
      "Writes the opaque wrapped-key row. First write wins: when a row already exists the PUT is rejected with 409 and the stored key is left untouched — a concurrent first-opener must fetch and unwrap the winner's key (a blind upsert would permanently split the workspace's keys). Non-members get 403; the operator API key gets 403; unauthenticated 401.",
    tags: ["Workspaces"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["wrappedKey"],
      properties: { wrappedKey: { type: "string", minLength: 1, maxLength: 4096 } },
    },
    success: { status: 204, description: "stored" },
    errors: ["unauthenticated", "forbidden", "validation_failed", "conflict"],
  }],
  ["get", "/api/workspaces/:id/keys", {
    summary: "Read only the caller's recipient wraps and the workspace current epoch",
    description: "Returns {workspaceId,currentEpoch,wraps}. The creator also receives legacyWrappedKey:{keyEpoch:0,wrappedKey} when the legacy singleton exists. Removed users and non-members receive 404.",
    tags: ["Workspaces"],
    success: {
      description: "caller-scoped custody",
      schema: {
        type: "object", additionalProperties: false, required: ["workspaceId", "currentEpoch", "wraps"],
        properties: {
          workspaceId: objectIdField, currentEpoch: { type: "integer", minimum: 0 },
          wraps: { type: "array", items: recipientWrapBody },
          legacyWrappedKey: {
            type: "object", additionalProperties: false, required: ["keyEpoch", "wrappedKey"],
            properties: { keyEpoch: { const: 0 }, wrappedKey: { type: "string" } },
          },
        },
      },
    },
    errors: ["not_found"],
  }],
  ["get", "/api/workspaces/:id/members", {
    summary: "List workspace members and the current key epoch",
    tags: ["Workspaces"],
    errors: ["not_found"],
  }],
  ["delete", "/api/workspaces/:id/members/:userId", {
    summary: "Remove a member and delete their recipient-wrap custody",
    description: "Owner-only. The last owner cannot be removed. Live WebSocket subscriptions for the removed user are closed immediately.",
    tags: ["Workspaces"],
    params: { userId: "the member account uuid" },
    errors: ["not_found", "forbidden", "conflict"],
  }],
  ["post", "/api/workspaces/:id/invitations", {
    summary: "Invite a reader, editor, or restricted member by email",
    description: "Stores recipient wraps for every retained epoch when supplied and the recipient public key is known, producing status pending. Otherwise status is awaiting-key and acceptance is impossible until handoff. Duplicate epochs and incomplete or wrongly scoped sets are rejected.",
    tags: ["Workspaces"],
    requestBody: {
      type: "object", additionalProperties: false, required: ["email", "role"],
      properties: {
        email: { type: "string", format: "email" },
        role: { type: "string", enum: ["reader", "editor", "member"] },
        wraps: { type: "array", items: recipientWrapBody, minItems: 1, maxItems: 1000 },
      },
    },
    success: { status: 201, description: "the created invitation and its awaiting-key or pending status" },
    errors: ["validation_failed", "not_found", "forbidden", "conflict"],
  }],
  ["get", "/api/workspaces/:id/invitations", {
    summary: "List outgoing workspace invitations (owner-only)",
    tags: ["Workspaces"],
    errors: ["not_found", "forbidden"],
  }],
  ["patch", "/api/workspaces/:id/invitations/:invitationId", {
    summary: "Install or replace an invitation's complete retained-epoch recipient handoff",
    description: "Resolves the recipient account and public key at handoff time and moves the invitation to pending. wraps must cover every retained epoch exactly once, including the current epoch. Acceptance validates and installs the whole set atomically.",
    tags: ["Workspaces"],
    params: { invitationId: "the invitation uuid" },
    requestBody: { type: "object", additionalProperties: false, required: ["wraps"], properties: { wraps: { type: "array", items: recipientWrapBody, minItems: 1, maxItems: 1000 } } },
    errors: ["validation_failed", "not_found", "forbidden", "conflict"],
  }],
  ["delete", "/api/workspaces/:id/invitations/:invitationId", {
    summary: "Revoke an active outgoing invitation",
    tags: ["Workspaces"],
    params: { invitationId: "the invitation uuid" },
    errors: ["not_found", "forbidden", "conflict"],
  }],
  ["post", "/api/workspaces/:id/key-epochs", {
    summary: "Atomically rotate the independent workspace key and advance the current epoch",
    description: "Requires a strictly newer newEpoch, expectedEpoch equal to the current epoch, exactly one wrap for every retained member, and at least one retained owner. Removed members lose HTTP and WebSocket access; retained subscribers receive a keyEpoch frame.",
    tags: ["Workspaces"],
    requestBody: {
      type: "object", additionalProperties: false, required: ["expectedEpoch", "newEpoch", "wraps", "removeUserIds"],
      properties: {
        expectedEpoch: { type: "integer", minimum: 0 },
        newEpoch: { type: "integer", minimum: 1 },
        wraps: { type: "array", items: recipientWrapBody },
        removeUserIds: { type: "array", items: objectIdField, default: [] },
      },
    },
    success: {
      description: "the committed epoch and removals",
      schema: {
        type: "object", additionalProperties: false, required: ["workspaceId", "currentEpoch", "removedUserIds"],
        properties: {
          workspaceId: objectIdField, currentEpoch: { type: "integer", minimum: 1 },
          removedUserIds: { type: "array", items: objectIdField },
        },
      },
    },
    errors: ["validation_failed", "not_found", "forbidden", "conflict"],
  }],
  ["put", "/api/workspaces/:id/edit-leases/:nodeId", {
    summary: "Acquire or renew this device's advisory edit lease on a node (upsert; TTL-extending)",
    description:
      "Advisory same-block edit leases are server COORDINATION state, never op-log state: a lease is a hint that one device of the account is editing the node right now, and it only feeds the web client's \"also being edited on another device — last write wins\" notice. Writes are NEVER refused because of a lease — the op log stays the only authority and LWW stays the merge semantic. One row per (workspace, node, device); a renew keeps acquiredAt and extends expiresAt (45 s TTL, server-side — a silent device simply ages out). The payload carries a device id ONLY (no content — safe for keyed workspaces). Membership-scoped: a non-member gets 404 (existence is not revealed); the operator key gets 401 (leases belong to user devices).",
    tags: ["Workspaces"],
    params: { nodeId: "the node being edited (uuid)" },
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["deviceId"],
      properties: { deviceId: { type: "string", minLength: 1, maxLength: 128 } },
    },
    success: {
      description: "the fresh lease",
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["lease"],
        properties: {
          lease: {
            type: "object",
            additionalProperties: false,
            required: ["nodeId", "deviceId", "acquiredAt", "expiresAt"],
            properties: {
              nodeId: { type: "string", format: "uuid" },
              deviceId: { type: "string" },
              acquiredAt: { type: "integer" },
              expiresAt: { type: "integer" },
            },
          },
        },
      },
    },
    errors: ["validation_failed", "not_found"],
  }],
  ["delete", "/api/workspaces/:id/edit-leases/:nodeId", {
    summary: "Release this device's advisory edit lease on a node (idempotent — a lease not held is still 204)",
    description:
      "Releasing a lease never touches content and never blocks anything; the row simply stops answering batch reads. Same membership scope as the acquire.",
    tags: ["Workspaces"],
    params: { nodeId: "the node whose lease to release (uuid)" },
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["deviceId"],
      properties: { deviceId: { type: "string", minLength: 1, maxLength: 128 } },
    },
    success: { status: 204, description: "released" },
    errors: ["validation_failed", "not_found"],
  }],
  ["get", "/api/workspaces/:id/edit-leases", {
    summary: "Batch-read fresh advisory edit leases on a set of nodes, excluding the caller's own device",
    description:
      "The peer-editing probe the web client runs when a block enters edit mode: returns only FRESH leases (server-side expiry) on the requested nodes, never the caller's own device (a device never warns about itself). Ids and device ids only — no content.",
    tags: ["Workspaces"],
    query: {
      nodes: { description: "comma-separated node uuids (1..100)", type: "string", required: true },
      deviceId: { description: "the caller's device id — excluded from the answer", type: "string", required: true },
    },
    success: {
      description: "the fresh foreign leases",
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["leases"],
        properties: {
          leases: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["nodeId", "deviceId", "acquiredAt", "expiresAt"],
              properties: {
                nodeId: { type: "string", format: "uuid" },
                deviceId: { type: "string" },
                acquiredAt: { type: "integer" },
                expiresAt: { type: "integer" },
              },
            },
          },
        },
      },
    },
    errors: ["validation_failed", "not_found"],
  }],


  ["get", "/api/api-keys", {
    summary: "List the account's API keys (session required; keys are name + scopes + prefix + machine flag)",
    tags: ["Account"],
  }],
  ["post", "/api/api-keys", {
    summary: "Mint an API key (full token returned exactly once; sha256 at rest)",
    description:
      "an optional `scopes` list makes the key a scoped object-API credential. Omit scopes for the unrestricted default.",
    tags: ["Account"],
    requestBody: apiKeyCreateBody,
    success: { status: 201, description: "the key row and the full token (once)" },
    errors: ["validation_failed"],
  }],
  ["delete", "/api/api-keys/:id", {
    summary: "Revoke an API key (session revokes any of the account's keys; a key may revoke only itself)",
    tags: ["Account"],
    errors: ["not_found", "conflict"],
  }],
  ["post", "/api/api-keys/:id/custody", {
    summary: "Install a machine key's opaque custody record (session required; the wrap is client-side AES-GCM of the master key under a key derived from the key's own token)",
    description:
      "minting is two-phase — POST /api-keys returns the token once, then this route installs the wrap the client built from it. Idempotent: an installed record is never overwritten. Revocation clears the record with the key.",
    tags: ["Account"],
    requestBody: {
      required: true,
      properties: {
        salt: { type: "string", minLength: 1, maxLength: 256 },
        wrappedMaster: { type: "string", minLength: 1, maxLength: 8192 },
      },
    },
    success: { status: 204, description: "stored (or already installed)" },
    errors: ["unauthenticated", "validation_failed", "not_found"],
  }],
  ["get", "/api/api-keys/self/custody", {
    summary: "Fetch this key's machine-custody record (the API key itself authenticates; sessions and the operator key are refused)",
    description:
      "a client holding a machine key derives the unwrap key from its own token and opens the wrap locally — encrypted workspaces without the password. Human keys answer 404; the wrap is AES-GCM self-authenticating, so the record carries no separate verifier.",
    tags: ["Account"],
    success: {
      status: 200,
      description: "{ salt, wrappedMaster } — the opaque wrap; AES-GCM self-authenticating",
      schema: {
        type: "object",
        required: ["salt", "wrappedMaster"],
        properties: { salt: { type: "string" }, wrappedMaster: { type: "string" } },
      },
    },
    errors: ["unauthenticated", "forbidden", "not_found"],
  }],

  // --- objects ------------------------------------------------------------------------
















  ["get", "/api/resolve", {
    summary: "Resolve a node id from its exact display name, OR source metadata from an identifier (DOI / ISBN / arXiv / PMID / ADS bibcode)",
    description:
      "Two query modes on one route. `?name=` — case-insensitive exact-name match over the ranked FTS candidates (the one-round-trip name→id resolution; CLI `linked:`, query builders). 404 when no active node carries the exact name. `?doi=` / `?isbn=` / `?arxiv=` / `?pmid=` / `?ads=` — exactly one required (400 otherwise): the server's metadata resolver fetches the record from Crossref / OpenLibrary / arXiv / PubMed / ADS — the ONLY outbound egress the server ever makes, identifier-only (see the route module's privacy note) — and answers the unified record {classKey, title, authors[], editors[], fields{}, doi?, isbn?, pmid?, url?, year?, publisher?}. When the record carries a DOI, an Unpaywall lookup adds `pdf: { url }`, the open-access PDF link when one exists (never fails the resolve). Cached 24 h (server state). The workspace's `sources` settings can hard-off the egress: `resolverEnabled: false` → 403 resolver_disabled (absent = default ON). Provider failure/timeout → 502 resolver_unavailable; an unknown identifier → 404. The `?ads=` branch requires a USER principal (the operator key is not a user → 401) and takes the caller's ADS API token from the `x-ads-api-token` header (wrapped/keyed prefs blobs are opaque to the server — the web client sends its unwrapped credential) or, keyless, from their unwrapped prefs blob (`GET/PUT /api/me/prefs`); no token → 422.",
    tags: ["Search & Query"],
    requiredScope: "search",
    query: {
      name: { description: "the node's display name (name→id mode)", type: "string" },
      doi: { description: "a DOI — Crossref lookup (metadata mode)", type: "string" },
      isbn: { description: "an ISBN — OpenLibrary lookup (metadata mode)", type: "string" },
      arxiv: { description: "an arXiv id — arXiv API lookup (metadata mode)", type: "string" },
      pmid: { description: "a PubMed id — NCBI esummary lookup (metadata mode)", type: "string" },
      ads: { description: "an ADS bibcode — authenticated ADS lookup (metadata mode; needs the user's adsApiToken pref)", type: "string" },
    },
    errors: ["validation_failed", "not_found", "resolver_unavailable"],
  }],
  ["post", "/api/resolve/pdf", {
    summary: "Resolve source metadata from a PDF — DOI extraction over the raw bytes, then the resolver",
    description:
      "The owner's PDF flow: intake a PDF either as a multipart upload (one file part, the /api/assets idiom) or via `?url=` for a server-side fetch (http(s) only — loopback/private/link-local literals refused by the SSRF guard; the cap applies to both paths: 25MB). The server scans the RAW BYTES (latin1 decode) with the DOI pattern, first hit wins (trailing punctuation trimmed, percent-entities decoded), resolves it through the ordinary DOI path (same pref gate, same 24 h cache, Crossref), and answers the unified metadata record plus — in `?url=` mode — `pdf: { url }`, the source URL the web client's create flow uploads to CAS. No DOI in the bytes → 422 no_identifier_found. The scan is dependency-free by design: a DOI in the first pages' uncompressed text layer suffices for the vast majority of papers; deflated object streams simply yield no hit. When both an upload and `?url=` arrive, `?url=` wins.",
    tags: ["Search & Query"],
    requestBody: { type: "string", format: "binary", description: "multipart/form-data with one PDF file part (absent in ?url= mode)" },
    query: {
      url: { description: "a public http(s) URL of the PDF for the server to fetch (SSRF-guarded; wins over an uploaded file)", type: "string" },
    },
    requiredScope: "search",
    errors: ["validation_failed", "no_identifier_found", "not_found", "resolver_unavailable"],
  }],

  ["get", "/api/assets", {
    summary: "Workspace asset index (newest first, ?limit=1..1000, default 100)",
    description:
      "Every sealed CAS metadata row for the workspace. Response: { assets: [{ assetId, hash, mimeType, size, originalName, uploadedAt, refs, keyEpoch }], limit, total }. Attachment relationships are client-authored operation-log state.",
    tags: ["Assets"],
    requiredScope: "assets.read",
    errors: ["validation_failed"],
  }],
  ["post", "/api/assets", {
    summary: "Multipart upload (magic-byte sniffed, audio extension fallback; CAS by sha256)",
    description:
      "Idempotency-Key is deliberately NOT honored here: identical bytes dedupe to one CAS hash. Every upload requires encrypted=1 with sealed bytes, declared mimeType, and iv; undeclared plaintext refuses 422, or 409 e2ee_required when the workspace already carries key custody or sealed history. The retired objectId field refuses 422; keyed clients author asset.attach through the operation log. Multipart keyEpoch must match the workspace current epoch. X-Workspace-Id selects and authorizes the workspace.",
    tags: ["Assets"],
    requestBody: { type: "string", format: "binary", description: "multipart/form-data with one file part" },
    success: { status: 201, description: "{ assetId, hash, mimeType, size, originalName, refs, keyEpoch }" },
    requiredScope: "assets.write",
    errors: ["validation_failed", "not_found", "forbidden", "conflict", "e2ee_required"],
  }],
  ["get", "/api/assets/:id", {
    summary: "Download asset bytes (Range requests → 206)",
    tags: ["Assets"],
    requiredScope: "assets.read",
    errors: ["not_found", "validation_failed"],
  }],
  ["get", "/api/assets/:id/info", {
    summary: "Asset metadata (hash, mime, size, ref count)",
    tags: ["Assets"],
    requiredScope: "assets.read",
    errors: ["not_found"],
  }],

  // --- capture ---------------------------------------------------------------------------
  ["post", "/api/relay/v2/batch", {
    summary: "Ingest a batch of envelopes (idempotent by envelope id)",
    description:
      "Scoped API keys are rejected on the whole relay surface with 403 scope_denied. Keyed or sealed workspaces reject plaintext envelope ingest with 409 e2ee_required; unkeyed legacy workspaces retain plaintext ingest.",
    tags: ["Relay"],
    requestBody: { type: "object", additionalProperties: true, required: ["envelopes"], properties: { envelopes: { type: "array", items: { type: "object", additionalProperties: true } } } },
    errors: ["validation_failed", "scope_denied", "e2ee_required"],
  }],
  ["post", "/api/relay/v2/catch-up", {
    summary: "Envelopes after a seq cursor (paginated log read)",
    tags: ["Relay"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId"],
      properties: {
        workspaceId: objectIdField,
        afterSeq: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", default: 1000 },
      },
    },
    errors: ["validation_failed"],
  }],
  ["get", "/api/relay/v2/snapshot", {
    summary: "Latest snapshot pointer and log-completeness metadata for a workspace",
    description:
      "Returns {snapshotId, hlc, hasSnapshot, restoreEpoch, upToSeq, sealed, oldestSeq, prunedEnvelopeCount}. oldestSeq is the oldest surviving envelope seq (null when the log is empty) and prunedEnvelopeCount counts envelopes pruned from this workspace's log — prunedEnvelopeCount > 0 tells clients a from-scratch replay (ignoreSnapshot) cannot rebuild pre-prune state.",
    tags: ["Relay"],
    query: { workspaceId: { description: "workspace uuid", type: "string", required: true } },
    errors: ["validation_failed"],
  }],
  ["get", "/api/relay/v2/snapshot/data", {
    summary: "Snapshot bytes (application/octet-stream)",
    description:
      "Served identity by default; when the request advertises gzip in Accept-Encoding the blob crosses gzipped with Content-Encoding: gzip (SQLite images compress ~4-5x). Clients that parse the body themselves without advertising gzip are unaffected. An optional snapshotId pins the fetch to that snapshot — the relay serves exactly that image or 404s (superseded by retention or an epoch bump; retry from a fresh meta). Without the pin the latest image rides; the snapshot row only moves forward, so an unpinned fetch can be newer than the caller's meta, never older.",
    tags: ["Relay"],
    query: {
      workspaceId: { description: "workspace uuid", type: "string", required: true },
      snapshotId: { description: "optional snapshot pin — serve exactly this snapshot or 404", type: "string" },
    },
    success: { description: "the serialized derived-state SQLite bytes", schema: { type: "string", format: "binary" } },
    errors: ["validation_failed", "not_found"],
  }],
  ["put", "/api/relay/v2/snapshot/data", {
    summary: "Publish a sealed snapshot checkpoint (raw body)",
    description:
      "Publishes a client-produced checkpoint at the producer-covered upToSeq watermark, which is required and must not exceed the current workspace log tip when the write lock commits. Concurrent later ops remain outside the checkpoint and must be caught up. E2EE is the only mode: every checkpoint is a SEALED image by construction — the server stores the opaque blob without inspection (a corrupt sealed image fails loudly at client restore) and the snapshot row always carries sealed:true. The retired mode=import refuses with 404. A gzipped upload is transparently decompressed before the store; invalid gzip is rejected 400 and nothing is stored.",
    tags: ["Relay"],
    query: {
      workspaceId: { description: "workspace uuid", type: "string", required: true },
      physical: { description: "HLC physical component", type: "integer", required: true },
      logical: { description: "HLC logical component", type: "integer", required: true },
      upToSeq: { description: "producer-covered sequence watermark; nonnegative integer no greater than the current log tip", type: "integer", required: true },
      keyEpoch: { description: "snapshot key epoch; must match both the sealed header and current workspace epoch (legacy absence/header means 0)", type: "integer" },
    },
    success: { status: 201, description: "the new snapshot id, sequence watermark, and keyEpoch" },
    errors: ["validation_failed", "not_found", "forbidden", "conflict"],
  }],
  ["put", "/api/relay/v2/snapshot/data/part", {
    summary: "Stage one chunk of a multipart snapshot upload",
    description:
      "Part of the multipart flow for checkpoint images past the single-body threshold. The first part binds the upload id to its workspace, initiating principal, and producer-covered upToSeq; every later part and commit must repeat that binding. Each index stages exactly once; a duplicate index is rejected 422. Stale part dirs and bindings from a torn upload are wiped at boot.",
    tags: ["Relay"],
    query: {
      workspaceId: { description: "workspace uuid", type: "string", required: true },
      upload: { description: "client-generated multipart upload id (uuid)", type: "string", required: true },
      index: { description: "zero-based part index", type: "integer", required: true },
      upToSeq: { description: "producer-covered sequence watermark; must match the first part on every later part", type: "integer", required: true },
    },
    success: { status: 201, description: "the staged upload id and index" },
    errors: ["validation_failed"],
  }],
  ["post", "/api/relay/v2/snapshot/data/commit", {
    summary: "Concatenate a multipart snapshot upload and store the checkpoint",
    description:
      "Concatenates the upload's parts 0..parts-1 in order and stores the checkpoint at the upload's bound upToSeq, then deletes the staged parts. The workspace, principal, and upToSeq must match the first part; the watermark is revalidated against the current log tip under the write lock. Unknown upload 404; a parts count that does not match the staged indexes 422.",
    tags: ["Relay"],
    query: {
      workspaceId: { description: "workspace uuid", type: "string", required: true },
      upload: { description: "multipart upload id (uuid)", type: "string", required: true },
      parts: { description: "number of parts (must match the staged indexes exactly)", type: "integer", required: true },
      physical: { description: "HLC physical component", type: "integer", required: true },
      logical: { description: "HLC logical component", type: "integer", required: true },
      upToSeq: { description: "producer-covered sequence watermark; nonnegative integer no greater than the current log tip", type: "integer", required: true },
      keyEpoch: { description: "snapshot key epoch; must match both the sealed header and current workspace epoch (legacy absence/header means 0)", type: "integer" },
    },
    success: { status: 201, description: "the new snapshot id (same body shape as the single PUT)" },
    errors: ["validation_failed", "not_found", "forbidden", "conflict"],
  }],
  ["get", "/api/relay/v2/stats", {
    summary: "Workspace relay stats (envelope/snapshot counts, log-pruning metadata, max HLC, restore epoch)",
    description:
      "Pure relay metadata: envelopeCount, snapshotCount, compactedOperationCount, oldestSeq (oldest surviving envelope seq, null when empty), prunedEnvelopeCount (> 0 when the log was pruned), maxHlc, restoreEpoch, latestSnapshotHlc. The server holds no derived workspace projection (E2EE is the only mode), so no projection* readiness fields are reported.",
    tags: ["Relay"],
    query: { workspaceId: { description: "workspace uuid", type: "string", required: true } },
    errors: ["validation_failed"],
  }],
  ["get", "/api/relay/v2/ws/:workspaceId", {
    summary: "WebSocket sync socket (hello/ops/ack/error frames, framing version 2)",
    description:
      "Not plain HTTP: upgrade endpoint. Auth via Authorization header (native clients) or a single-use ?ticket= minted at POST /api/relay/v2/tickets (browsers); the principal is re-authorized per batch frame. Fail loud on newer framing versions (WIRE.md).",
    tags: ["Relay"],
    params: { workspaceId: "workspace uuid" },
    webSocket: true,
  }],
  ["post", "/api/relay/v2/tickets", {
    summary: "Mint a WebSocket admission ticket (single-use, 60 s, workspace-bound)",
    description:
      "Authenticated with the normal credential headers (X-API-Key / Authorization: Bearer). Returns {ticket, expiresAt}; the ticket admits one connection to /ws/{workspaceId} for its workspace and dies on first use — browser WebSocket clients cannot set upgrade headers, so this keeps bearer credentials out of URLs and their logs (WIRE.md §2).",
    tags: ["Relay"],
    requestBody: {
      type: "object",
      properties: { workspaceId: { type: "string", format: "uuid" } },
      required: ["workspaceId"],
      additionalProperties: false,
    },
    success: { description: "{ ticket: string, expiresAt: number (epoch ms) }" },
    errors: ["validation_failed", "unauthenticated", "forbidden", "scope_denied"],
  }],

  // --- plugins (manifest schema + inert registry; the RUNTIME is parked) ----
  ["get", "/api/plugins", {
    summary: "List installed plugin manifests (inert registry data — nothing is loaded or executed)",
    description:
      "The registry is server state, NOT log state (the prefs/shares ruling) — no envelope, no op type. The plugin runtime that would consume these rows (capability broker, subprocess host) is parked. Owner/admin-scoped: operator key or administrator account; a scoped API key needs the admin scope.",
    tags: ["Plugins"],
    requiredScope: "admin",
  }],
  ["post", "/api/plugins", {
    summary: "Install a plugin manifest (the body IS the manifest; zod-strict validated fail-loud)",
    description:
      "Idempotent on id+version: a repeat install answers the existing row (200, alreadyInstalled). The same id at a DIFFERENT version is 409 — versioned updates ship with the parked runtime. The manifest grammar (SCHEMA.md) is normative; `entrypoint`/`permissions` are reserved vocabulary, stored only.",
    tags: ["Plugins"],
    requestBody: {
      type: "object",
      additionalProperties: true,
      description: "the plugin manifest per the grammar (manifestVersion 1; strict — unknown keys rejected)",
    },
    success: { status: 201, description: "{ plugin, alreadyInstalled: false } (200 + alreadyInstalled: true on a repeat install)" },
    requiredScope: "admin",
    errors: ["validation_failed", "conflict"],
  }],
  ["delete", "/api/plugins/:id", {
    summary: "Uninstall a plugin (every version of the id; inert data deletion)",
    description:
      "Nothing was ever loaded, so there is nothing to unload — the row is deleted.",
    tags: ["Plugins"],
    params: { id: "plugin id (reverse-domain or UUID — identity, not the display name)" },
    requiredScope: "admin",
    errors: ["not_found"],
  }],
  ["post", "/api/plugins/:id/enabled", {
    summary: "Enable/disable a plugin ({ enabled: boolean }; stored bit only — a parked runtime reads nothing)",
    description: "Applies to every installed version of the id.",
    tags: ["Plugins"],
    params: { id: "plugin id (reverse-domain or UUID)" },
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["enabled"],
      properties: { enabled: { type: "boolean" } },
    },
    requiredScope: "admin",
    errors: ["validation_failed", "not_found"],
  }],

  // --- isolated shared spaces -------------------------------------------------
  ["post", "/api/shared-spaces", {
    summary: "Link a source subtree to an independently keyed shared workspace (both workspace owners required)",
    description: "Creates a metadata-only shared-space record and never copies content or keys through the relay. Account callers must own both source and target workspaces. The client performs keyed bootstrap and mirroring. Active roots and target workspaces are unique.",
    tags: ["Shares"],
    requestBody: {
      type: "object", additionalProperties: false, required: ["sourceWorkspaceId", "rootNodeId", "sharedWorkspaceId"],
      properties: { sourceWorkspaceId: { type: "string" }, rootNodeId: { type: "string" }, sharedWorkspaceId: { type: "string" } },
    },
    success: { status: 201, description: "{ space: metadata-only shared-space record }" },
    errors: ["validation_failed", "forbidden"],
  }],
  ["get", "/api/shared-spaces", {
    summary: "List shared spaces for a source or target workspace (owner only)",
    description: "Exactly one of sourceWorkspaceId or sharedWorkspaceId selects the owner-scoped discovery direction. Returns metadata only: source/root/target ids, owner, and lifecycle timestamps. No titles, keys, plaintext, or mirror mappings.",
    tags: ["Shares"],
    query: {
      sourceWorkspaceId: { type: "string", description: "source workspace UUID; mutually exclusive with sharedWorkspaceId" },
      sharedWorkspaceId: { type: "string", description: "target workspace UUID; mutually exclusive with sourceWorkspaceId" },
    },
    success: { description: "{ spaces: metadata-only records }" },
    errors: ["validation_failed", "forbidden"],
  }],
  ["delete", "/api/shared-spaces/:id", {
    summary: "Revoke a shared-space link and its mirror leadership (source or target workspace owner)",
    tags: ["Shares"], params: { id: { description: "shared space UUID", format: "uuid" } }, success: { description: "{ ok: true }" }, errors: ["not_found", "forbidden"],
  }],
  ["get", "/api/shared-spaces/:id/state", {
    summary: "Read a shared-space record and current leader (owner only)",
    tags: ["Shares"], params: { id: { description: "shared space UUID", format: "uuid" } }, success: { description: "{ space, leader }" }, errors: ["not_found", "forbidden"],
  }],
  ["get", "/api/shared-spaces/:id/history", {
    summary: "Read bounded shared-space lifecycle history (owner only)",
    tags: ["Shares"], params: { id: { description: "shared space UUID", format: "uuid" } },
    query: { limit: { type: "integer", description: "maximum rows (bounded)" } },
    success: { description: "{ events: metadata-only lifecycle history }" }, errors: ["not_found", "forbidden"],
  }],
  ["post", "/api/shared-spaces/:id/leader/acquire", {
    summary: "Acquire the single mirror-leader lease for a shared space (source workspace owner only)",
    description: "A bounded 30-second lease rejects a different live leader; the same leader may acquire again. Leader state contains no content or mirror mappings.",
    tags: ["Shares"], params: { id: { description: "shared space UUID", format: "uuid" } },
    requestBody: { type: "object", additionalProperties: false, required: ["leaderId"], properties: { leaderId: { type: "string", minLength: 1, maxLength: 128 } } },
    success: { description: "{ leader: lease }" }, errors: ["validation_failed", "forbidden", "conflict"],
  }],
  ["post", "/api/shared-spaces/:id/leader/renew", {
    summary: "Renew the caller's mirror-leader lease (source workspace owner only)",
    tags: ["Shares"], params: { id: { description: "shared space UUID", format: "uuid" } },
    requestBody: { type: "object", additionalProperties: false, required: ["leaderId"], properties: { leaderId: { type: "string", minLength: 1, maxLength: 128 } } },
    success: { description: "{ leader: lease }" }, errors: ["validation_failed", "forbidden", "conflict"],
  }],
  ["delete", "/api/shared-spaces/:id/leader", {
    summary: "Release the caller's mirror-leader lease (source workspace owner only)",
    tags: ["Shares"], params: { id: { description: "shared space UUID", format: "uuid" } }, success: { description: "{ ok: true }" }, errors: ["not_found", "forbidden"],
  }],

  // --- sealed static publications and trusted-circle grants -------------------
  ["post", "/api/shares", {
    summary: "Atomically publish a sealed public read-only artifact (owner/admin only)",
    description:
      "One request carries the client-sealed artifact (legacy base64url iv ‖ tag ‖ ct or a version 2 envelope authenticating workspaceId, nodeId, sourceRevision, and sealedAt; 5 MiB cap) and its lifecycle policy; there is no plaintext mint or separate artifact PUT. The server reads no workspace content. Returns the 24-byte base64url token and urlPath exactly once; only its SHA-256 digest is stored. expiresAt and maxAccesses are optional positive controls. Unknown, revoked, expired, and exhausted capabilities answer the same 404.",
    tags: ["Shares"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["nodeId", "artifact"],
      properties: {
        nodeId: objectIdField,
        artifact: { type: "string", minLength: 1, description: "legacy base64url or version 2 sealed artifact, maximum 5 MiB" },
        sourceRevision: { type: "integer", description: "client revision; must match a version 2 artifact" },
        sealedAt: { type: "integer", description: "export epoch millis; must match a version 2 artifact" },
        expiresAt: { type: "integer", description: "future epoch millis after which the link stops resolving" },
        maxAccesses: { type: "integer", description: "positive maximum number of successful artifact claims" },
      },
    },
    success: { status: 201, description: "{ share: { id, token, urlPath, nodeId, workspaceId, createdBy, createdAt, expiresAt, revokedAt, accessCount, maxAccesses, hasArtifact, sealedAt, sourceRevision } }" },
    errors: ["validation_failed"],
  }],
  ["get", "/api/shares", {
    summary: "List public share lifecycle rows (owner/admin only; ?nodeId= filters)",
    description:
      "Every public link of the default workspace, newest first, including revoked history. Rows carry accessCount/maxAccesses and artifact metadata, never a raw token or artifact bytes.",
    tags: ["Shares"],
    query: {
      nodeId: { description: "filter to one node's shares", type: "string" },
    },
  }],
  ["post", "/api/grants", {
    summary: "Grant a user read/edit access to a node's whole subtree (owner/admin only)",
    description:
      "The per-node-sharing trusted-circle v1 grant: coverage is the grant root's descendant closure, derived at read time over parentage — children created later are covered automatically. The grantee must hold a membership on the workspace (role \"member\" = restricted, write-guarded to her edit closures via the relay's affectedNodeIds check; role \"owner\" = full peer) — the op log is the sync boundary, so per-node grants ride membership, not replace it. Pass exactly one of granteeUserId (an existing account) or granteeEmail (a PENDING grant that starts matching the moment an account with that email exists — no invite tokens). Role read|edit, read by default. Confidential sharing for non-members stays parked (user keypairs / shadow workspaces).",
    tags: ["Shares"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["nodeId"],
      properties: {
        nodeId: { type: "string", format: "uuid" },
        granteeUserId: { type: "string", format: "uuid" },
        granteeEmail: { type: "string", format: "email" },
        role: { type: "string", enum: ["read", "edit"] },
      },
    },
    errors: ["validation_failed", "not_found"],
  }],
  ["get", "/api/grants", {
    summary: "List a node's live grants (owner/admin only)",
    description:
      "The LIVE grants on one node of the default workspace, newest first — grantee user id and/or the pending email, role, granter. Revoked rows are not listed (revocation removes the grant from every surface; the Shares Inbox answers empty for the grantee on the next read).",
    tags: ["Shares"],
    query: {
      nodeId: { description: "the granted node", type: "string" },
    },
  }],
  ["delete", "/api/grants/:id", {
    summary: "Revoke a grant (owner/admin only; effective immediately)",
    description:
      "Sets revoked_at — the write-guard and the Shares Inbox drop the grant on their next read. Unknown or already-revoked ids 404.",
    tags: ["Shares"],
    params: { id: { description: "the grant uuid" } },
    errors: ["not_found"],
  }],
  ["get", "/api/grants/inbox", {
    summary: "The Shares Inbox: the live grants matching the authenticated user (any account session)",
    description:
      "Every live grant whose grantee is the caller — by user id or by email (a pending email grant matches from the moment an account with that email exists) — restricted to workspaces the caller is a member of, with the granter's identity. The operator key is not a grantee and answers an empty list. The client resolves node titles from its local store and shows restricted members only their grant roots and closures (a UX boundary under the trusted-circle model, not confidentiality).",
    tags: ["Shares"],
  }],
  ["put", "/api/workspaces/:id/members/:userId", {
    summary: "Set a member's role — owner, editor, reader, or restricted member (owner-only)",
    description:
      "Readers cannot ingest or upload snapshots/assets. Editors have ordinary read/write access without workspace/member management. Restricted members retain the existing edit-grant write guard. The last owner cannot be demoted; non-members get 404.",
    tags: ["Account"],
    params: {
      id: { description: "the workspace uuid" },
      userId: { description: "the member account uuid" },
    },
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["role"],
      properties: { role: { type: "string", enum: ["owner", "editor", "reader", "member"] } },
    },
    errors: ["validation_failed", "not_found", "forbidden"],
  }],
  ["post", "/api/confidential-shares", {
    summary: "Publish a CONFIDENTIAL read share — a password-sealed subtree render for a non-member (owner/admin only)",
    description:
      "One atomic request stores ONLY the client-sealed ciphertext + KDF salt/params + recipient email and lifecycle policy. The server never reads workspace content, plaintext, or password. The addressee needs an account matching recipientEmail and the out-of-band password. expiresAt and maxAccesses use the same liveness and transactional claim rules as public links; displayName is the owner-written label for a recipient who cannot resolve the node.",
    tags: ["Shares"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["nodeId", "recipientEmail", "displayName", "artifact", "salt", "kdf"],
      properties: {
        nodeId: { type: "string", format: "uuid" },
        recipientEmail: { type: "string", format: "email" },
        displayName: { type: "string", maxLength: 200 },
        artifact: { type: "string" },
        salt: { type: "string" },
        kdf: {
          type: "object",
          additionalProperties: false,
          required: ["algorithm", "N", "r", "p"],
          properties: {
            algorithm: { type: "string", enum: ["scrypt"] },
            N: { type: "integer" },
            r: { type: "integer" },
            p: { type: "integer" },
          },
        },
        expiresAt: { type: "integer", description: "future epoch millis after which the artifact stops resolving" },
        maxAccesses: { type: "integer", description: "positive maximum number of successful artifact claims" },
      },
    },
    errors: ["validation_failed", "not_found"],
  }],
  ["get", "/api/confidential-shares/inbox", {
    summary: "The confidential-share inbox — password-sealed reads addressed to the caller's email",
    description:
      "Every live confidential share whose recipient email matches the caller, with granter identity, display name, expiresAt, accessCount, and maxAccesses. Revoked, expired, exhausted, and purged rows stay out. The operator key answers an empty list.",
    tags: ["Shares"],
  }],
  ["get", "/api/confidential-shares/:id/artifact", {
    summary: "Fetch one confidential share's CIPHERTEXT (the addressee's session only)",
    description:
      "Atomically claims the artifact + KDF salt/params for a live confidential share whose recipient email matches the caller. Successful claims increment accessCount; denied, expired, revoked, exhausted, and wrong-account reads return the same 404 without incrementing it.",
    tags: ["Shares"],
    params: { id: { description: "the confidential share uuid" } },
    errors: ["not_found"],
  }],
  ["delete", "/api/confidential-shares/:id", {
    summary: "Revoke a confidential share (owner/admin only; effective immediately)",
    description:
      "Sets revoked_at — the inbox and the artifact route drop the share on their next read. Unknown or already-revoked ids 404.",
    tags: ["Shares"],
    params: { id: { description: "the confidential share uuid" } },
    errors: ["not_found"],
  }],
  ["get", "/api/sharing/shares", {
    summary: "The unified share list across all three kinds (owner/admin only)",
    description:
      "Every share of the default workspace — public links, member grants, and confidential shares — newest first, revoked included. Filter with ?kind=link|grant|sealed and/or ?nodeId=. Rows carry identity, lifecycle, accessCount/maxAccesses, hasArtifact, and sealedAt; never a raw token, token digest, or artifact bytes.",
    tags: ["Shares"],
    query: {
      kind: { description: "filter to one share kind: link | grant | sealed", type: "string" },
      nodeId: { description: "filter to one node's shares", type: "string" },
    },
  }],
  ["delete", "/api/sharing/shares/:id", {
    summary: "Revoke any share by its internal id (owner/admin only; effective immediately)",
    description:
      "Revokes the envelope row; the next public, inbox, or artifact read denies it. Unknown or already-revoked ids 404.",
    tags: ["Shares"],
    params: { id: { description: "the unified share id" } },
    errors: ["not_found"],
  }],
  ["delete", "/api/sharing/shares/:id/artifact", {
    summary: "Purge a public or confidential artifact while retaining minimal audit (owner/admin only)",
    description:
      "Deletes the ciphertext and its envelope row in one transaction. The public capability or confidential inbox entry dies immediately; mint/revoke/access/purge audit events remain without token, digest, content, or ciphertext. Unknown rows and grants 404.",
    tags: ["Shares"],
    params: { id: { description: "the unified share id" } },
    success: { status: 204, description: "purged" },
    errors: ["not_found"],
  }],
  ["get", "/api/sharing/inbox", {
    summary: "The aggregated Shares Inbox: the caller's grants AND confidential shares in one read (any account session)",
    description:
      "The unified inbox: {grants, confidential} — the live member grants matching the caller (pending email grants included, with the granter's identity and the caller's workspace role) plus the confidential shares addressed to her email. Item shapes are byte-identical to the legacy GET /api/grants/inbox and GET /api/confidential-shares/inbox routes, which stay as thin aliases during the transition. The operator key answers empty lists.",
    tags: ["Shares"],
  }],
  ["post", "/api/sharing/shares/:id/reseal", {
    summary: "Reseal a link share: mint the sealed replacement, revoke the predecessor (owner/admin only)",
    description:
      "Atomically mints a sealed replacement and revokes its predecessor in one SQLite transaction. The fresh token is returned once and chained via replacesId. Omit expiresAt or maxAccesses to inherit the predecessor's policy; accessCount starts at zero. Unknown, expired, exhausted, revoked, or non-link ids 404; any failure rolls back both sides.",
    tags: ["Shares"],
    params: { id: { description: "the unified share id of the link to replace" } },
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["artifact"],
      properties: {
        artifact: { type: "string", minLength: 1 },
        expiresAt: { type: "integer", description: "future epoch millis; omit to inherit the predecessor's expiry" },
        maxAccesses: { type: "integer", description: "positive access limit; omit to inherit the predecessor's limit" },
      },
    },
    success: { status: 201, description: "{ share: { id, token, urlPath, nodeId, workspaceId, createdAt, expiresAt, sealedAt, replacesId, accessCount, maxAccesses } } — the token rides this response only" },
    errors: ["validation_failed", "not_found"],
  }],
  ["get", "/api/sharing/audit", {
    summary: "The share audit trail (owner/admin only) — lifecycle and access events, never secrets or content",
    description:
      "Mint, revoke, expire, purge, artifact access (ok/denied), and backfill events for the default workspace, newest first; filter with ?shareId= / ?kind= / ?limit=. A row carries only share id, kind, event, actor, timestamp, and outcome. Artifact and workspace purge delete envelope rows and ciphertext but retain this minimal audit trail.",
    tags: ["Shares"],
    query: {
      shareId: { description: "filter to one share's events", type: "string" },
      kind: { description: "filter to one share kind: link | grant | sealed", type: "string" },
      limit: { description: "max events (default 200, cap 1000)", type: "integer" },
    },
  }],
  ["get", "/s/:token", {
    summary: "The sealed public share viewer (UNAUTHENTICATED BY DESIGN)",
    description:
      "Transactionally claims the stored ciphertext and returns the local-decryption viewer; the key remains in the URL fragment. Successful claims increment accessCount and can exhaust the link. Missing, revoked, expired, exhausted, purged, and source-deleted capabilities are indistinguishable 404s. Responses carry no-store, nosniff, no-referrer, and a strict CSP.",
    tags: ["Shares"],
    params: { token: { description: "the opaque share token from POST /api/shares", format: "opaque" } },
    success: { description: "text/html — the standalone read-only share document" },
    public: true,
    errors: ["not_found"],
  }],
  ["get", "/api/workflows", {
    summary: "List workflow rules of the default workspace (any authenticated principal)",
    description:
      "issue #13: rule definitions are server coordination state in relay.db (the prefs/shares/plugins ruling) — no envelope, no op type. Rules are evaluated post-ingest by the server-side engine; their EFFECTS are ordinary op envelopes written by a server actor (client claim \"rules-engine\") through the one write path, so every derived store converges on them. Read: any authenticated principal; writes are owner/admin only.",
    tags: ["Workflows"],
  }],
  ["post", "/api/workflows", {
    summary: "Create a workflow rule (owner/admin only; criteria + actions validated fail-loud)",
    description:
      "issue #13. Body: { name, enabled?, trigger: { opType }, criteria, actions }. trigger opType ∈ object.create | property.set | class.assign — the last is the semantic name for the wire's class-add carrier (a re-issued object.create carrying classIds; there is no class.assign op). criteria is a strict QueryAST v2 node filter (no aggregation — 422) compiled against the derived store and probed for the trigger envelope's affected nodes. actions (1..10): { type: \"property.set\", propertySchemaId, value, idx? } | { type: \"class.assign\", classId } — each translates to an EXISTING wire op at execution time (class.assign → object.create re-issue with classIds), validated against the wire payload schema. 409 at the 100-rules-per-workspace cap.",
    tags: ["Workflows"],
    requestBody: {
      type: "object",
      additionalProperties: true,
      description: "{ name, enabled?, trigger: { opType }, criteria: QueryAst v1, actions: [property.set | class.assign] } — strict; unknown keys rejected",
    },
    success: { status: 201, description: "{ rule }" },
    errors: ["validation_failed", "conflict"],
  }],
  ["get", "/api/workflows/:id", {
    summary: "One workflow rule (any authenticated principal)",
    description: "issue #13: 404 outside the default workspace.",
    tags: ["Workflows"],
    errors: ["not_found"],
  }],
  ["patch", "/api/workflows/:id", {
    summary: "Merge-patch a workflow rule (owner/admin only)",
    description:
      "issue #13: any of name/enabled/trigger/criteria/actions; present fields are re-validated exactly as on create (criteria: strict QueryAST, no aggregation, trial-compiled).",
    tags: ["Workflows"],
    requestBody: {
      type: "object",
      additionalProperties: true,
      description: "subset of the create body; at least one field required",
    },
    errors: ["validation_failed", "not_found"],
  }],
  ["delete", "/api/workflows/:id", {
    summary: "Delete a workflow rule (owner/admin only)",
    description: "issue #13: the run audit is NOT cascade-deleted — the rows stay in relay.db for forensics but become unreachable through the API (runs list 404s with the rule gone).",
    tags: ["Workflows"],
    errors: ["not_found"],
  }],
  ["get", "/api/workflows/:id/runs", {
    summary: "The append-only run audit of a rule, newest first (any authenticated principal; capped page)",
    description:
      "issue #13: one row per (rule, trigger envelope, matched node) firing attempt. outcome ∈ actions_written | actions_failed | skipped_loop | skipped_depth_cap — the last two are the loop policy made observable: engine envelopes never re-trigger the same rule (skipped_loop), and rule chains beyond depth 1 do not execute (skipped_depth_cap). A failed action ingest is recorded with its error and never blocks the triggering ingest.",
    tags: ["Workflows"],
    errors: ["not_found"],
  }],
  ["post", "/api/workflows/:id/runs", {
    summary: "Upload the client-side evaluator's run rows (any authenticated principal)",
    description:
      "The port: the server evaluates nothing since the probes retired, so each device's workflow evaluator posts its run rows here — the coordination table holds every device's audit and the GET stays the single read surface.",
    tags: ["Workflows"],
    requestBody: {
      type: "object",
      additionalProperties: false,
      required: ["runs"],
      properties: { runs: { type: "array", items: { type: "object" }, description: "1–100 run rows" } },
    },
    errors: ["validation_failed", "not_found"],
  }],
];

function toOpenApiPath(fastifyPath: string): string {
  return fastifyPath.replace(/:([A-Za-z]+)/g, "{$1}");
}

/** Build the document. Called once per process by routes-meta; cached there. */
export function buildOpenApiDocument(serverVersion: string): JsonSchema {
  const paths: JsonSchema = {};
  for (const [method, fastifyPath, spec] of ROUTES) {
    const openApiPath = toOpenApiPath(fastifyPath);
    const pathItem = ((paths[openApiPath] ??= {}) as JsonSchema);
    pathItem[method] = operationFor({ ...spec, __path: fastifyPath });
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Notees server API",
      version: serverVersion,
      description:
        "The HTTP surface of the Notees sync server: the object/assets machine API under /api (every write is an envelope through the one write path), the relay sync API under /api/relay/v2 (WIRE.md is its normative spec), and account routes. Auth: `X-API-Key` (operator key or per-user API key) or `Authorization: Bearer` (session token) on every route except the public probes; workspace selection via `X-Workspace-Id` (else the server default). This document is served at GET /api/openapi.json and gated by a route-coverage test (every registered route must appear here). Versioning policy: paths stay UNVERSIONED forever (`/api/*`, no `/api/v2`); the API version IS the server's X.Y.Z semver, self-described at `GET /api/meta` (`version`) and `GET /api/version`; additive changes ship inside a version per the WIRE.md culture (additive-doesn't-bump, fail-loud on a newer `protocolVersion`); wire-affecting changes ride the three-client lockstep (git tags remain the release mechanism).",
    },
    servers: [{ url: "/" }],
    "x-versioning-policy": {
      scheme: "server-semver",
      versionHeader: null,
      versionProbe: ["GET /api/meta", "GET /api/version"],
      pathsVersioned: false,
      additiveCulture: "WIRE.md — additive-doesn't-bump; fail-loud on newer protocolVersion",
      decided: " (X.Y.Z from v3.0.0; the 2.0.0-mN milestone tags retired)",
    },
    tags: [
      { name: "Meta", description: "Public probes and developer self-description" },
      { name: "Account", description: "Setup, sessions, profile, API keys" },
      { name: "Workspaces", description: "Membership-scoped workspace management and export" },
      { name: "Objects", description: "Node CRUD, class membership, trash/restore" },
      { name: "Properties", description: "Typed property values and schemas" },
      { name: "Search & Query", description: "FTS search and the compiled QueryAST" },
      { name: "Classes", description: "The class catalog (classes are nodes)" },
      { name: "Assets", description: "Content-addressed asset storage" },
      { name: "Relay", description: "Sync API — WIRE.md is the normative spec" },
      { name: "Plugins", description: "Inert plugin-manifest registry (schema + storage shipped; the runtime is parked)" },
      { name: "Shares", description: "Read-only public page shares — token management (owner/admin) + the unauthenticated GET /s/:token view" },
      { name: "Workflows", description: "Server-side workflow rules (issue #13) — \"when X happens to nodes matching Y, do Z\": rule CRUD (read: any authenticated principal; write: owner/admin) + the append-only run audit. Coordination state, not log state; effects are ordinary ops by a server actor" },
    ],
    paths,
    components: {
      schemas: {
        ErrorEnvelope: {
          type: "object",
          additionalProperties: false,
          required: ["error"],
          properties: {
            error: {
              type: "object",
              additionalProperties: false,
              required: ["code", "message", "status"],
              properties: {
                code: { type: "string", enum: Object.keys(ERROR_TAXONOMY) },
                message: { type: "string" },
                status: { type: "integer" },
              },
            },
          },
        },
      },
    },
    // Cross-cutting facts, all backed by code (see module header).
    "x-error-codes": Object.fromEntries(
      Object.entries(ERROR_TAXONOMY).map(([code, entry]) => [
        code,
        { status: entry.status, description: entry.description },
      ]),
    ),
    "x-rate-limits": {
      note: "Single fixed-window limiters, in-process (restart clears counters). 429 answers carry code rate_limited (account lockouts: account_locked). Per-endpoint-class tightening is follow-up work.",
      global: {
        default: "10000 req/min/IP",
        env: "NOTEES_GLOBAL_REQ_PER_MINUTE",
        appliesTo: "every route except /healthz",
      },
      relayBatch: {
        default: "30000 envelopes/min/workspace",
        env: "NOTEES_RELAY_BATCH_PER_MINUTE",
        appliesTo: "POST /api/relay/v2/batch (and WS batch frames), charged per envelope",
      },
      login: {
        default: "10 attempts/min/IP",
        env: "NOTEES_LOGIN_PER_MINUTE",
        appliesTo: "POST /api/auth/login, POST /api/auth/signup",
        accountLockout: "5 failures within 15 min locks the account for 15 min (429 account_locked, in-memory)",
      },
      editLease: {
        default: "240 req/min/workspace/device",
        env: null,
        appliesTo: "the /api/workspaces/:id/edit-leases* advisory lease routes (constant — generous for renew-every-15s across many blocks, tight enough to cut a runaway loop)",
      },
    },
    "x-api-key-scopes": {
      note: "POST /api/api-keys accepts an optional `scopes` list; keys created without one (and the operator key, and account sessions) are unrestricted. Enforcement is per-route via the x-required-scope operation extension: a scoped key calling a route outside its set gets 403 scope_denied.",
      vocabulary: API_SCOPES,
      reservedNotYetEnforced: [
        "relations.read",
        "relations.write",
        "annotations",
        "citations",
        "collections.write",
      ],
      mapping: {
        "objects.read": "GET /api/operations (reserved vocabulary; workspace content reads are client-side under E2EE)",
        "objects.write": "Reserved vocabulary (schema/binding writes are client-side sealed ops under E2EE)",
        "assets.read": "GET /api/assets/*",
        "assets.write": "POST /api/assets",
        "capture.write": "POST /api/capture/web-page",
        "search": "GET /api/resolve (name→id + the metadata resolver), POST /api/resolve/pdf (the PDF→DOI flow)",
        "admin": "the whole /api/plugins surface — the FIRST enforcement of the reserved admin scope; sessions additionally require the administrator flag (routes-plugins requireAdmin)",
      },
      relaySurface: "scoped keys are rejected on all /api/relay/v2 routes (403 scope_denied)",
      accountRoutes: "account routes keep requiring an account session (or key self-revocation); scopes never widen that",
    },
    "x-idempotency-key": {
      note: "Operations flagged x-idempotency-key replay the first successful (2xx) response within 24h for an identical replay (method + URL + body); a key reused with a different request fails 409 idempotency_replay. Multipart uploads are excluded (CAS hash dedupe). In-memory, single-process.",
      window: "24h",
      replayHeader: "x-idempotency-replay: true marks a replayed response",
    },
  };
}

/**
 * The documented route inventory, in Fastify form (method + `:param` path)
 * with each route's enforced scope. The coverage test compares this against
 * the live Fastify registration (a route added in code but not here fails
 * CI), and app.ts builds the scope-enforcement map from `requiredScope` — the
 * OpenAPI `x-required-scope` extension and the middleware are one source of
 * truth.
 */
export function documentedRoutes(): Array<{ method: string; path: string; requiredScope?: string }> {
  return ROUTES.map(([method, path, spec]) => ({
    method: method.toUpperCase(),
    path,
    ...(spec.requiredScope !== undefined ? { requiredScope: spec.requiredScope } : {}),
  }));
}
