/**
 * Shares API — the share-token slice of the sync server (routes-shares.ts
 * shares record). Plain fetch helpers mirroring core/auth-api's and
 * workspaceApi's request shape: the session token (or operator key) rides the
 * Authorization slot. All routes are owner/admin-gated server-side.
 */

export interface ShareEntry {
  /** The unified envelope id (additive) — the digest-only management surface addresses rows by it. */
  id?: string | null;
  token: string;
  /** The public route's path — prefix the server origin for the full link. */
  urlPath: string;
  nodeId: string;
  workspaceId: string;
  createdBy: string | null;
  createdAt: number;
  /** Epoch millis after which the link stops resolving; null = no expiry. */
  expiresAt: number | null;
  revokedAt: number | null;
  accessCount?: number;
  maxAccesses?: number | null;
}

// --- The unified sharing surface (the consolidation's digest-only API) --------

/**
 * One row of the unified management list: lifecycle and shape ONLY — never
 * the token (digest-only at rest, so a listing cannot leak a live
 * capability) and never artifact bytes. The raw token exists exactly once:
 * in the mint response.
 */
export interface UnifiedShareEntry {
  id: string;
  kind: "link" | "grant" | "sealed";
  nodeId: string;
  workspaceId: string;
  capability: "read" | "edit";
  subjectUserId: string | null;
  subjectEmail: string | null;
  /** The sealed kind's owner-written label; null for links and grants. */
  displayName: string | null;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  hasArtifact: boolean;
  /** Snapshot export time — when the client sealed the attached artifact. */
  sealedAt: number | null;
  sourceRevision?: number | null;
  /** Refresh chain: the row this one replaced (a reseal's predecessor). */
  replacesId: string | null;
  accessCount?: number;
  maxAccesses?: number | null;
}

/** The unified management list across all three share kinds (owner/admin only). */
export function listUnifiedShares(
  serverUrl: string,
  token: string,
  filter: { kind?: "link" | "grant" | "sealed"; nodeId?: string } = {},
): Promise<{ shares: UnifiedShareEntry[] }> {
  const params = new URLSearchParams();
  if (filter.kind !== undefined) params.set("kind", filter.kind);
  if (filter.nodeId !== undefined) params.set("nodeId", filter.nodeId);
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return request<{ shares: UnifiedShareEntry[] }>(serverUrl, `/sharing/shares${suffix}`, {}, token);
}

/** Revoke any share by its unified id — effective on the next request. */
export function revokeUnifiedShare(
  serverUrl: string,
  token: string,
  shareId: string,
): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(serverUrl, `/sharing/shares/${encodeURIComponent(shareId)}`, { method: "DELETE" }, token);
}

/**
 * The legacy-plaintext register (owner/admin): links still serving
 * server-rendered plaintext (the reseal candidates) plus the rows the
 * announced cutoff already revoked — reported, never silently deleted.
 */
export interface LegacyPlaintextEntry {
  id: string;
  nodeId: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  status: "pending-reseal" | "revoked-by-cutoff" | "revoked";
}

export function listLegacyPlaintext(
  serverUrl: string,
  token: string,
): Promise<{ cutoffAt: number | null; shares: LegacyPlaintextEntry[] }> {
  return request<{ cutoffAt: number | null; shares: LegacyPlaintextEntry[] }>(
    serverUrl,
    "/sharing/legacy-plaintext",
    {},
    token,
  );
}

/**
 * Reseal a link: store the client-sealed replacement artifact, mint the
 * replacement link (the fresh token rides THIS response only), and revoke
 * the predecessor. The server never reseals content itself.
 */
export function resealShare(
  serverUrl: string,
  token: string,
  shareId: string,
  artifact: string,
  expiresAt?: number,
  revision?: { sourceRevision: number; sealedAt: number },
): Promise<{
  share: {
    id: string;
    token: string;
    urlPath: string;
    nodeId: string;
    workspaceId: string;
    createdAt: number;
    expiresAt: number | null;
    sealedAt: number | null;
    replacesId: string;
  };
}> {
  return request(
    serverUrl,
    `/sharing/shares/${encodeURIComponent(shareId)}/reseal`,
    {
      method: "POST",
      body: JSON.stringify({
        artifact,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(revision !== undefined ? revision : {}),
      }),
    },
    token,
  );
}

/** Revoke a share and delete its stored ciphertext, preserving the audit tombstone. */
export function purgeShareArtifact(
  serverUrl: string,
  token: string,
  shareId: string,
): Promise<void> {
  return request<void>(serverUrl, `/sharing/shares/${encodeURIComponent(shareId)}/artifact`, { method: "DELETE" }, token);
}

/** The aggregated Shares Inbox — pending grants AND confidential shares in one read. */
export function fetchUnifiedInbox(
  serverUrl: string,
  token: string,
): Promise<{ grants: InboxGrantEntry[]; confidential: ConfidentialShareEntry[] }> {
  return request<{ grants: InboxGrantEntry[]; confidential: ConfidentialShareEntry[] }>(
    serverUrl,
    "/sharing/inbox",
    {},
    token,
  );
}

/**
 * One audit event: lifecycle and access facts ONLY — the audit surface has
 * no column that could carry a token, a key, a password, an IP, a user
 * agent, a title, or content (the privacy contract).
 */
export interface ShareAuditEvent {
  id: string;
  shareId: string;
  kind: "link" | "grant" | "sealed";
  event: string;
  actorId: string | null;
  at: number;
  outcome: "ok" | "denied" | "error";
}

/** The share audit trail (owner/admin only), newest first. */
export function fetchShareAudit(
  serverUrl: string,
  token: string,
  filter: { shareId?: string; kind?: "link" | "grant" | "sealed"; limit?: number } = {},
): Promise<{ events: ShareAuditEvent[] }> {
  const params = new URLSearchParams();
  if (filter.shareId !== undefined) params.set("shareId", filter.shareId);
  if (filter.kind !== undefined) params.set("kind", filter.kind);
  if (filter.limit !== undefined) params.set("limit", String(filter.limit));
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return request<{ events: ShareAuditEvent[] }>(serverUrl, `/sharing/audit${suffix}`, {}, token);
}

async function request<T>(
  serverUrl: string,
  path: string,
  init: RequestInit = {},
  token?: string,
): Promise<T> {
  const headers = new Headers(init.headers);
  // Content-Type only when bytes ride along: Fastify rejects an empty body
  // under an application/json content-type (the DELETE/GET routes take none).
  if (init.body !== undefined && init.body !== null) {
    headers.set("Content-Type", "application/json");
  }
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(`${serverUrl.replace(/\/$/, "")}/api${path}`, {
    ...init,
    headers,
  });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      if (body.error?.message) message = body.error.message;
    } catch {
      // Keep the HTTP status message.
    }
    throw new Error(message);
  }
  // 204 (and any empty) answers carry no JSON body.
  const text = await response.text();
  return (text === "" ? undefined : (JSON.parse(text) as T)) as T;
}

/** Atomically publish one client-sealed read-only snapshot. */
export function createShare(
  serverUrl: string,
  token: string,
  input: { nodeId: string; artifact: string; sourceRevision?: number; sealedAt?: number; expiresAt?: number; maxAccesses?: number },
): Promise<{ share: ShareEntry }> {
  return request<{ share: ShareEntry }>(
    serverUrl,
    "/shares",
    { method: "POST", body: JSON.stringify(input) },
    token,
  );
}

/** List the workspace's shares (optionally one page's), newest first. */
export function listShares(
  serverUrl: string,
  token: string,
  nodeId?: string,
): Promise<{ shares: ShareEntry[] }> {
  return request<{ shares: ShareEntry[] }>(
    serverUrl,
    nodeId === undefined ? "/shares" : `/shares?nodeId=${encodeURIComponent(nodeId)}`,
    {},
    token,
  );
}

/** Revoke a share link — the public view 404s from the next request on. */
export function revokeShare(
  serverUrl: string,
  token: string,
  shareToken: string,
): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(
    serverUrl,
    `/shares/${encodeURIComponent(shareToken)}`,
    { method: "DELETE" },
    token,
  );
}

// --- Per-node grants (the per-node-sharing trusted-circle v1) -----------------

export interface GrantEntry {
  id: string;
  nodeId: string;
  /** Set when the grantee already had an account at mint time. */
  granteeUserId: string | null;
  /** The email the grant was minted against (pending grants have no user id). */
  granteeEmail: string | null;
  role: "read" | "edit";
  createdBy: string;
  createdAt: number;
}

export interface InboxGrantEntry extends GrantEntry {
  workspaceId: string;
  /** Null when the operator key minted the grant (not a user row). */
  grantedByEmail: string | null;
  grantedByDisplayName: string | null;
  /** The caller's membership role on the grant's workspace ("member" = restricted). */
  workspaceRole: "owner" | "member" | string | null;
}

/** Grant a user read/edit access to the node's whole subtree (owner/admin only). */
export function createGrant(
  serverUrl: string,
  token: string,
  input: { nodeId: string; granteeUserId?: string; granteeEmail?: string; role?: "read" | "edit" },
): Promise<{ grant: GrantEntry }> {
  return request<{ grant: GrantEntry }>(serverUrl, "/grants", { method: "POST", body: JSON.stringify(input) }, token);
}

/** List a node's live grants (owner/admin only). */
export function listNodeGrants(serverUrl: string, token: string, nodeId: string): Promise<{ grants: GrantEntry[] }> {
  return request<{ grants: GrantEntry[] }>(serverUrl, `/grants?nodeId=${encodeURIComponent(nodeId)}`, {}, token);
}

/** Revoke a grant — the write-guard and the inbox drop it immediately. */
export function revokeGrant(serverUrl: string, token: string, grantId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(serverUrl, `/grants/${encodeURIComponent(grantId)}`, { method: "DELETE" }, token);
}

/** The Shares Inbox — the live grants matching the authenticated user. */
export function fetchGrantInbox(serverUrl: string, token: string): Promise<{ grants: InboxGrantEntry[] }> {
  return request<{ grants: InboxGrantEntry[] }>(serverUrl, "/grants/inbox", {}, token);
}

// --- Confidential shares (password-sealed reads for non-members) --------------

export interface ConfidentialShareEntry {
  id: string;
  workspaceId: string;
  nodeId: string;
  /** The owner's plaintext label — the addressee cannot resolve the node. */
  displayName: string;
  grantedByEmail: string | null;
  grantedByDisplayName: string | null;
  createdAt: number;
  expiresAt?: number | null;
  accessCount?: number;
  maxAccesses?: number | null;
}

export interface ConfidentialKdfWire {
  algorithm: "scrypt";
  N: number;
  r: number;
  p: number;
}

/** Publish a confidential read share — the CIPHERTEXT + KDF params only. */
export function createConfidentialShare(
  serverUrl: string,
  token: string,
  input: {
    nodeId: string;
    recipientEmail: string;
    displayName: string;
    artifact: string;
    salt: string;
    kdf: ConfidentialKdfWire;
    sourceRevision?: number;
    sealedAt?: number;
    expiresAt?: number;
    maxAccesses?: number;
  },
): Promise<{ share: { id: string; nodeId: string; createdAt: number } }> {
  return request<{ share: { id: string; nodeId: string; createdAt: number } }>(
    serverUrl,
    "/confidential-shares",
    { method: "POST", body: JSON.stringify(input) },
    token,
  );
}

/** The confidential-share inbox — rows addressed to the caller's email. */
export function fetchConfidentialInbox(serverUrl: string, token: string): Promise<{ shares: ConfidentialShareEntry[] }> {
  return request<{ shares: ConfidentialShareEntry[] }>(serverUrl, "/confidential-shares/inbox", {}, token);
}

/** Fetch one share's ciphertext + KDF params (the addressee's session only). */
export function fetchConfidentialArtifact(
  serverUrl: string,
  token: string,
  shareId: string,
): Promise<{ artifact: string; salt: string; kdf: ConfidentialKdfWire }> {
  return request<{ artifact: string; salt: string; kdf: ConfidentialKdfWire }>(
    serverUrl,
    `/confidential-shares/${encodeURIComponent(shareId)}/artifact`,
    {},
    token,
  );
}

/** Revoke a confidential share (owner/admin; the inbox drops it immediately). */
export function revokeConfidentialShare(serverUrl: string, token: string, shareId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(
    serverUrl,
    `/confidential-shares/${encodeURIComponent(shareId)}`,
    { method: "DELETE" },
    token,
  );
}
