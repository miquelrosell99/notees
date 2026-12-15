import {
  b64uDecode,
  b64uEncode,
  exportWorkspaceKey,
  generateWorkspaceKey,
  publicKeyFromPrivate,
  sealKeyForPublicKey,
} from "@notees/protocol";

import { accountSessionClient } from "./account-session.js";
import type { ApiClient } from "./client.js";
import { CliError, EXIT } from "./exit-codes.js";
import {
  ensureAccountPrivateSeed,
  resolveAccountMasterKey,
  workspaceKeyringFromMaster,
  type MasterCryptoKey,
} from "./local-workspace.js";

export type WorkspaceRole = "owner" | "editor" | "member";

export interface WorkspaceMemberRow {
  userId: string;
  email: string;
  displayName: string | null;
  role: WorkspaceRole;
  keyPublic: string | null;
  hasKey: boolean;
}

async function masterFor(
  client: ApiClient,
  statePath?: string,
  stateKey?: string,
): Promise<{ session: ApiClient; master: MasterCryptoKey }> {
  const session = accountSessionClient(client, statePath, stateKey);
  const master = await resolveAccountMasterKey({
    base: client.server,
    apiKey: client.apiKey,
    ...(statePath !== undefined ? { statePath } : {}),
    ...(stateKey !== undefined ? { stateKey } : {}),
  });
  return { session, master: master.key };
}

async function sealKeyringFor(
  session: ApiClient,
  masterKey: MasterCryptoKey,
  workspaceId: string,
  recipientPublicKey: Uint8Array,
): Promise<Array<{ epoch: number; wrappedKey: string }>> {
  const keyring = await workspaceKeyringFromMaster(masterKey, {
    base: session.server,
    apiKey: session.apiKey,
    workspaceId,
  });
  return Promise.all(
    [...keyring.epochKeys.entries()].map(async ([epoch, key]) => ({
      epoch,
      wrappedKey: await sealKeyForPublicKey(recipientPublicKey, await exportWorkspaceKey(key)),
    })),
  );
}

export async function authKeyShow(
  client: ApiClient,
  statePath?: string,
  stateKey?: string,
): Promise<{ userId: string; publicKey: string; fingerprint: string; created: boolean }> {
  const { session, master } = await masterFor(client, statePath, stateKey);
  const existing = await session.getJson<{ publicKey: string }>("/api/auth/me/keys").then(
    (body) => body,
    (error: unknown) => {
      if (error instanceof CliError && (error.details as { status?: number } | undefined)?.status === 404) return null;
      throw error;
    },
  );
  const seed = await ensureAccountPrivateSeed(session, master);
  const publicKey = b64uEncode(await publicKeyFromPrivate(seed));
  const me = await session.getJson<{ id: string }>("/api/auth/me");
  return { userId: me.id, publicKey, fingerprint: publicKey, created: existing === null };
}

export async function workspaceMembers(client: ApiClient, workspaceId: string): Promise<WorkspaceMemberRow[]> {
  const body = await client.getJson<{ members: WorkspaceMemberRow[] }>(`/api/workspaces/${workspaceId}/members`);
  return body.members;
}

/** Add an existing account by sealing every workspace epoch key to its X25519 public key. */
export async function inviteWorkspaceMember(
  client: ApiClient,
  workspaceId: string,
  email: string,
  role: WorkspaceRole,
  statePath?: string,
  stateKey?: string,
): Promise<{ id: string; userId: string; email: string; role: WorkspaceRole; status: "active"; epochs: number }> {
  const { session, master } = await masterFor(client, statePath, stateKey);
  await ensureAccountPrivateSeed(session, master);
  const lookup = await session.getJson<{ id: string; email: string; keyPublic: string | null }>(
    `/api/users/lookup?email=${encodeURIComponent(email)}`,
  );
  if (lookup.keyPublic === null) {
    throw new CliError(EXIT.domain, `${lookup.email} has no account keypair yet — ask them to sign in once first`);
  }
  const keys = await sealKeyringFor(session, master, workspaceId, b64uDecode(lookup.keyPublic));
  const result = await session.postJson<{ userId: string; role: WorkspaceRole }>(`/api/workspaces/${workspaceId}/members`, {
    email: lookup.email,
    role,
    keys,
  });
  return { id: result.userId, userId: result.userId, email: lookup.email, role: result.role, status: "active", epochs: keys.length };
}

/** Remove a member and rotate the workspace keyring for the remaining members in one step. */
export async function revokeWorkspaceMember(
  client: ApiClient,
  workspaceId: string,
  memberRef: string,
  statePath?: string,
  stateKey?: string,
): Promise<{ removedUserId: string; email: string; activeEpoch: number }> {
  const { session, master } = await masterFor(client, statePath, stateKey);
  const members = await workspaceMembers(session, workspaceId);
  const target = members.find((m) => m.userId === memberRef || m.email.toLowerCase() === memberRef.toLowerCase());
  if (target === undefined) throw new CliError(EXIT.domain, `no such member ${memberRef}`);
  const remaining = members.filter((m) => m.userId !== target.userId);
  const next = await generateWorkspaceKey();
  const nextBytes = await exportWorkspaceKey(next);
  const wraps = await Promise.all(
    remaining.map(async (m) => {
      if (m.keyPublic === null) throw new CliError(EXIT.domain, `${m.email} has no account keypair yet`);
      return { userId: m.userId, wrappedKey: await sealKeyForPublicKey(b64uDecode(m.keyPublic), nextBytes) };
    }),
  );
  const result = await session.deleteJson<{ activeEpoch: number; removedUserId: string }>(
    `/api/workspaces/${workspaceId}/members/${target.userId}`,
    { keys: wraps },
  );
  return { removedUserId: result.removedUserId, email: target.email, activeEpoch: result.activeEpoch };
}

export async function rotateWorkspaceKey(
  client: ApiClient,
  workspaceId: string,
  statePath?: string,
  stateKey?: string,
): Promise<{ previousEpoch: number; currentEpoch: number; recipients: number }> {
  const { session, master } = await masterFor(client, statePath, stateKey);
  const { activeEpoch, members } = await session.getJson<{ activeEpoch: number; members: WorkspaceMemberRow[] }>(
    `/api/workspaces/${workspaceId}/members`,
  );
  await workspaceKeyringFromMaster(master, {
    base: session.server,
    apiKey: session.apiKey,
    workspaceId,
  });
  const next = await generateWorkspaceKey();
  const nextBytes = await exportWorkspaceKey(next);
  const keys = await Promise.all(
    members.map(async (m) => {
      if (m.keyPublic === null) {
        throw new CliError(EXIT.domain, `${m.email} has no account keypair yet — cannot rotate`);
      }
      return { userId: m.userId, wrappedKey: await sealKeyForPublicKey(b64uDecode(m.keyPublic), nextBytes) };
    }),
  );
  const result = await session.postJson<{ activeEpoch: number }>(`/api/workspaces/${workspaceId}/keys/rotate`, {
    reason: "manual",
    keys,
  });
  return { previousEpoch: activeEpoch, currentEpoch: result.activeEpoch, recipients: keys.length };
}
