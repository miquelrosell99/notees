/**
 * Workspace API — the workspace-management slice of the sync server's
 * account surface. Plain fetch helpers mirroring core/auth-api's request
 * shape; the rename endpoint is PATCH /workspaces/:id (owner-only server
 * side).
 */

import type { AccountAgreementPublicJwk, RecipientWorkspaceKeyWrap } from "@notees/protocol";

export interface RenameWorkspaceResult {
  id: string;
  name: string | null;
}

async function request<T>(
  serverUrl: string,
  path: string,
  init: RequestInit = {},
  token?: string,
): Promise<T> {
  const headers = new Headers(init.headers);
  // Content-Type only when bytes ride along: Fastify rejects an empty body
  // with a declared JSON type (API-key revoke + workspace delete 400'd).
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
  return (await response.json()) as T;
}

/** Rename a workspace (the account must hold the owner membership role). */
export function renameWorkspace(
  serverUrl: string,
  token: string,
  workspaceId: string,
  name: string,
): Promise<RenameWorkspaceResult> {
  return request<RenameWorkspaceResult>(
    serverUrl,
    `/workspaces/${encodeURIComponent(workspaceId)}`,
    { method: "PATCH", body: JSON.stringify({ name }) },
    token,
  );
}

/** Delete a workspace AND all its data (owner-only server side). */
export function deleteWorkspace(
  serverUrl: string,
  token: string,
  workspaceId: string,
): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(
    serverUrl,
    `/workspaces/${encodeURIComponent(workspaceId)}`,
    { method: "DELETE" },
    token,
  );
}

export type WorkspaceAccessRole = "reader" | "editor";

export interface WorkspaceInvitation {
  id: string;
  workspaceId: string;
  workspaceName?: string | null;
  email: string;
  role: WorkspaceAccessRole;
  status: "awaiting-key" | "pending" | "accepted" | "revoked" | "declined";
  createdBy: string;
  recipientUserId?: string | null;
  inviterPublicJwk?: AccountAgreementPublicJwk;
  recipientPublicJwk?: AccountAgreementPublicJwk;
  wraps?: RecipientWorkspaceKeyWrap[];
  createdAt: number;
}

export interface WorkspaceMember {
  userId: string;
  email: string;
  displayName?: string | null;
  role: "owner" | WorkspaceAccessRole;
}

export function listWorkspaceInvitations(
  serverUrl: string,
  token: string,
  workspaceId: string,
): Promise<{ invitations: WorkspaceInvitation[] }> {
  return request<{ invitations: WorkspaceInvitation[] }>(
    serverUrl,
    `/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
    {},
    token,
  );
}

export function listWorkspaceMembers(
  serverUrl: string,
  token: string,
  workspaceId: string,
): Promise<{ workspaceId: string; currentEpoch: number; members: WorkspaceMember[] }> {
  return request<{ workspaceId: string; currentEpoch: number; members: WorkspaceMember[] }>(
    serverUrl,
    `/workspaces/${encodeURIComponent(workspaceId)}/members`,
    {},
    token,
  );
}

export function createWorkspaceInvitation(
  serverUrl: string,
  token: string,
  workspaceId: string,
  input: { email: string; role: WorkspaceAccessRole; wraps?: RecipientWorkspaceKeyWrap[] },
): Promise<{ invitation: WorkspaceInvitation }> {
  return request<{ invitation: WorkspaceInvitation }>(
    serverUrl,
    `/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
    { method: "POST", body: JSON.stringify(input) },
    token,
  );
}

export function listIncomingInvitations(
  serverUrl: string,
  token: string,
): Promise<{ invitations: WorkspaceInvitation[] }> {
  return request<{ invitations: WorkspaceInvitation[] }>(serverUrl, "/invitations/incoming", {}, token);
}

export function handoffWorkspaceInvitation(
  serverUrl: string,
  token: string,
  workspaceId: string,
  invitationId: string,
  wraps: RecipientWorkspaceKeyWrap[],
): Promise<{ invitation: WorkspaceInvitation }> {
  return request<{ invitation: WorkspaceInvitation }>(
    serverUrl,
    `/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
    { method: "PATCH", body: JSON.stringify({ wraps }) },
    token,
  );
}

export function acceptWorkspaceInvitation(
  serverUrl: string,
  token: string,
  invitationId: string,
): Promise<{ invitation: WorkspaceInvitation; membership: { workspaceId: string; userId: string; role: string } }> {
  return request<{ invitation: WorkspaceInvitation; membership: { workspaceId: string; userId: string; role: string } }>(
    serverUrl,
    `/invitations/${encodeURIComponent(invitationId)}/accept`,
    { method: "POST", body: JSON.stringify({}) },
    token,
  );
}

export function revokeWorkspaceInvitation(
  serverUrl: string,
  token: string,
  workspaceId: string,
  invitationId: string,
): Promise<{ invitation: WorkspaceInvitation }> {
  return request<{ invitation: WorkspaceInvitation }>(
    serverUrl,
    `/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
    { method: "DELETE" },
    token,
  );
}

