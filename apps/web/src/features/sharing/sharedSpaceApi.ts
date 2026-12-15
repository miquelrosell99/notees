export interface SharedSpaceRecord {
  id: string;
  sourceWorkspaceId: string;
  rootNodeId: string;
  sharedWorkspaceId: string;
  ownerUserId: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface SharedSpaceLeaderLease {
  leaderId: string;
  acquiredAt: number;
  expiresAt: number;
}

export class SharedSpaceApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "SharedSpaceApiError";
  }
}

async function request<T>(
  serverUrl: string,
  credential: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && init.body !== null) headers.set("Content-Type", "application/json");
  headers.set("Authorization", `Bearer ${credential}`);
  const response = await fetch(`${serverUrl.replace(/\/$/, "")}/api${path}`, { ...init, headers });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = await response.json() as { error?: { message?: string } };
      if (body.error?.message) message = body.error.message;
    } catch {
      // The status carries the failure when the body is not the API envelope.
    }
    throw new SharedSpaceApiError(response.status, message);
  }
  return await response.json() as T;
}

export async function createSharedSpace(
  serverUrl: string,
  credential: string,
  input: { sourceWorkspaceId: string; rootNodeId: string; sharedWorkspaceId: string },
): Promise<SharedSpaceRecord> {
  const result = await request<{ sharedSpace: SharedSpaceRecord }>(
    serverUrl,
    credential,
    "/shared-spaces",
    { method: "POST", body: JSON.stringify(input) },
  );
  return result.sharedSpace;
}

export async function deleteSharedSpace(
  serverUrl: string,
  credential: string,
  sharedSpaceId: string,
): Promise<SharedSpaceRecord> {
  const result = await request<{ sharedSpace: SharedSpaceRecord }>(
    serverUrl,
    credential,
    `/shared-spaces/${encodeURIComponent(sharedSpaceId)}`,
    { method: "DELETE" },
  );
  return result.sharedSpace;
}

export async function listSharedSpaces(
  serverUrl: string,
  credential: string,
  sourceWorkspaceId: string,
): Promise<SharedSpaceRecord[]> {
  const result = await request<{ sharedSpaces: SharedSpaceRecord[] }>(
    serverUrl,
    credential,
    `/shared-spaces?sourceWorkspaceId=${encodeURIComponent(sourceWorkspaceId)}`,
  );
  return result.sharedSpaces;
}

export function acquireSharedSpaceLeader(
  serverUrl: string,
  credential: string,
  sharedSpaceId: string,
  leaderId: string,
): Promise<{ lease: SharedSpaceLeaderLease }> {
  return request<{ lease: SharedSpaceLeaderLease }>(
    serverUrl,
    credential,
    `/shared-spaces/${encodeURIComponent(sharedSpaceId)}/leader/acquire`,
    { method: "POST", body: JSON.stringify({ leaderId }) },
  );
}

export function renewSharedSpaceLeader(
  serverUrl: string,
  credential: string,
  sharedSpaceId: string,
  leaderId: string,
): Promise<{ lease: SharedSpaceLeaderLease }> {
  return request<{ lease: SharedSpaceLeaderLease }>(
    serverUrl,
    credential,
    `/shared-spaces/${encodeURIComponent(sharedSpaceId)}/leader/renew`,
    { method: "POST", body: JSON.stringify({ leaderId }) },
  );
}

export function releaseSharedSpaceLeader(
  serverUrl: string,
  credential: string,
  sharedSpaceId: string,
  leaderId: string,
): Promise<{ released: boolean }> {
  return request<{ released: boolean }>(
    serverUrl,
    credential,
    `/shared-spaces/${encodeURIComponent(sharedSpaceId)}/leader`,
    { method: "DELETE", body: JSON.stringify({ leaderId }) },
  );
}
