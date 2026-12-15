import {
  accountAgreementPublicKeyFingerprint,
  generateWorkspaceKey,
  importAccountAgreementPublicKey,
  wrapWorkspaceKeyForRecipient,
  type AccountAgreementPublicJwk,
  type RecipientWorkspaceKeyWrap,
} from "@notees/protocol";

import type { ApiClient } from "./client.js";
import { CliError, EXIT } from "./exit-codes.js";
import {
  resolveAccountMasterKey,
  resolveKeyedCrypto,
  workspaceKeyringFromMaster,
} from "./local-workspace.js";
import { accountSessionClient, ensureAccountIdentity } from "./recipient-custody.js";

export type WorkspaceRole = "reader" | "editor";

export interface WorkspaceInvitation {
  id: string;
  workspaceId: string;
  email: string;
  recipientUserId: string | null;
  recipientPublicJwk?: AccountAgreementPublicJwk | null;
  recipientFingerprint?: string | null;
  role: string;
  status: string;
  wrap?: RecipientWorkspaceKeyWrap | null;
  wraps?: RecipientWorkspaceKeyWrap[];
  createdBy?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface WorkspaceMember {
  userId: string;
  email: string;
  displayName: string | null;
  role: string;
  createdAt: number;
}

function masterOptions(client: ApiClient, statePath: string, stateKey: string) {
  return { base: client.server, apiKey: client.apiKey, fetchImpl: fetch, statePath, stateKey };
}

function keyedOptions(client: ApiClient, workspaceId: string, statePath: string, stateKey: string) {
  return { ...masterOptions(client, statePath, stateKey), workspaceId };
}

export async function authKeyShow(
  client: ApiClient,
  statePath: string,
  stateKey: string,
): Promise<{ fingerprint: string; publicJwk: AccountAgreementPublicJwk; userId: string; created: boolean; keySource: string }> {
  const master = await resolveAccountMasterKey(masterOptions(client, statePath, stateKey));
  const { identity, created } = await ensureAccountIdentity(
    client,
    master.key,
    accountSessionClient(client, statePath, stateKey),
  );
  return { ...identity, created, keySource: master.source };
}

export async function incomingInvitations(client: ApiClient): Promise<WorkspaceInvitation[]> {
  const body = await client.getJson<{ invitations: WorkspaceInvitation[] }>("/api/invitations/incoming");
  return body.invitations;
}

export async function acceptWorkspaceInvitation(
  client: ApiClient,
  invitationId: string,
  statePath: string,
  stateKey: string,
): Promise<{ invitationId: string; workspaceId: string; role: string; accepted: true }> {
  const invitation = (await incomingInvitations(client)).find((entry) => entry.id === invitationId);
  if (invitation === undefined) throw new CliError(EXIT.domain, `incoming invitation ${invitationId} was not found`);
  const wraps = invitation.wraps ?? (invitation.wrap !== null && invitation.wrap !== undefined ? [invitation.wrap] : []);
  if (wraps.length === 0 || invitation.recipientUserId === null) {
    throw new CliError(EXIT.domain, `invitation ${invitationId} has no recipient key handoff yet`);
  }
  const master = await resolveAccountMasterKey(masterOptions(client, statePath, stateKey));
  const { identity } = await ensureAccountIdentity(
    client,
    master.key,
    accountSessionClient(client, statePath, stateKey),
  );
  const currentEpoch = Math.max(...wraps.map((wrap) => wrap.keyEpoch));
  await workspaceKeyringFromMaster(master.key, {
    kind: "recipient",
    workspaceId: invitation.workspaceId,
    currentEpoch,
    wraps: wraps.map((wrap) => ({ keyEpoch: wrap.keyEpoch, wrap })),
    account: identity,
  });
  await client.postJson(`/api/invitations/${encodeURIComponent(invitationId)}/accept`, {});
  return { invitationId, workspaceId: invitation.workspaceId, role: invitation.role, accepted: true };
}

export async function inviteWorkspaceMember(
  client: ApiClient,
  workspaceId: string,
  email: string,
  role: WorkspaceRole,
): Promise<WorkspaceInvitation> {
  const body = await client.postJson<WorkspaceInvitation | { invitation: WorkspaceInvitation }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
    { email, role },
  );
  return "invitation" in body ? body.invitation : body;
}

export async function workspaceMembers(client: ApiClient, workspaceId: string): Promise<WorkspaceMember[]> {
  const body = await client.getJson<{ members: WorkspaceMember[] }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members`,
  );
  return body.members;
}

async function outgoingInvitations(client: ApiClient, workspaceId: string): Promise<WorkspaceInvitation[]> {
  const body = await client.getJson<{ invitations: WorkspaceInvitation[] }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
  );
  return body.invitations;
}

async function recipientPublicKey(
  client: ApiClient,
  invitation: WorkspaceInvitation,
): Promise<{ publicJwk: AccountAgreementPublicJwk; fingerprint: string }> {
  if (invitation.recipientUserId === null) {
    throw new CliError(EXIT.domain, "the invitation recipient has no account yet");
  }
  let publicJwk = invitation.recipientPublicJwk;
  let fingerprint = invitation.recipientFingerprint;
  if (publicJwk === undefined || publicJwk === null || fingerprint === undefined || fingerprint === null) {
    const body = await client.getJson<
      | { publicJwk: AccountAgreementPublicJwk; fingerprint: string }
      | { key: { publicJwk: AccountAgreementPublicJwk; fingerprint: string } }
    >(`/api/users/${encodeURIComponent(invitation.recipientUserId)}/key`);
    const key = "key" in body ? body.key : body;
    publicJwk = key.publicJwk;
    fingerprint = key.fingerprint;
  }
  if (accountAgreementPublicKeyFingerprint(publicJwk) !== fingerprint) {
    throw new CliError(EXIT.auth, "the recipient public key does not match its fingerprint");
  }
  return { publicJwk, fingerprint };
}

export async function handoffWorkspaceInvitation(
  client: ApiClient,
  workspaceId: string,
  invitationId: string,
  statePath: string,
  stateKey: string,
): Promise<{ invitationId: string; workspaceId: string; recipientId: string; keyEpoch: number; fingerprint: string }> {
  const invitation = (await outgoingInvitations(client, workspaceId)).find((entry) => entry.id === invitationId);
  if (invitation === undefined) throw new CliError(EXIT.domain, `invitation ${invitationId} was not found in this workspace`);
  if (invitation.recipientUserId === null) throw new CliError(EXIT.domain, "the invitation recipient has no account yet");
  const recipient = await recipientPublicKey(client, invitation);
  const resolved = await resolveKeyedCrypto(keyedOptions(client, workspaceId, statePath, stateKey));
  const keyEpoch = resolved.keyring.currentEpoch;
  const agreementKey = await importAccountAgreementPublicKey(recipient.publicJwk);
  const wraps = await Promise.all(
    [...resolved.keyring.keys.entries()].map(async ([epoch, workspaceKey]) =>
      wrapWorkspaceKeyForRecipient(agreementKey, workspaceKey, {
        workspaceId,
        recipientId: invitation.recipientUserId!,
        keyEpoch: epoch,
      }),
    ),
  );
  await client.patchJson(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
    { wraps },
  );
  return {
    invitationId,
    workspaceId,
    recipientId: invitation.recipientUserId,
    keyEpoch,
    fingerprint: recipient.fingerprint,
  };
}

export async function revokeWorkspaceInvitation(
  client: ApiClient,
  workspaceId: string,
  invitationId: string,
): Promise<{ invitationId: string; workspaceId: string; revoked: true }> {
  await client.deleteJson(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
  );
  return { invitationId, workspaceId, revoked: true };
}

export async function rotateWorkspaceKey(
  client: ApiClient,
  workspaceId: string,
  statePath: string,
  stateKey: string,
): Promise<{ workspaceId: string; previousEpoch: number; currentEpoch: number; recipients: number }> {
  const master = await resolveAccountMasterKey(masterOptions(client, statePath, stateKey));
  await ensureAccountIdentity(client, master.key, accountSessionClient(client, statePath, stateKey));
  const resolved = await resolveKeyedCrypto(keyedOptions(client, workspaceId, statePath, stateKey));
  const previousEpoch = resolved.keyring.currentEpoch;
  if (!Number.isSafeInteger(previousEpoch) || previousEpoch >= Number.MAX_SAFE_INTEGER) {
    throw new CliError(EXIT.domain, "the workspace cannot advance its key epoch");
  }
  const currentEpoch = previousEpoch + 1;
  const members = await workspaceMembers(client, workspaceId);
  const recipients: RecipientWorkspaceKeyWrap[] = [];
  const workspaceKey = await generateWorkspaceKey();
  for (const member of members) {
    const key = await recipientPublicKey(client, {
      id: "",
      workspaceId,
      email: member.email,
      recipientUserId: member.userId,
      role: member.role,
      status: "accepted",
    });
    const wrap = await wrapWorkspaceKeyForRecipient(
      await importAccountAgreementPublicKey(key.publicJwk),
      workspaceKey,
      { workspaceId, recipientId: member.userId, keyEpoch: currentEpoch },
    );
    recipients.push(wrap);
  }
  await client.postJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/key-epochs`, {
    expectedEpoch: previousEpoch,
    newEpoch: currentEpoch,
    wraps: recipients,
    removeUserIds: [],
  });
  return { workspaceId, previousEpoch, currentEpoch, recipients: recipients.length };
}
