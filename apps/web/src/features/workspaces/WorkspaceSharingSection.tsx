import { useCallback, useEffect, useMemo, useState } from "react";

import {
  accountAgreementPublicKeyFingerprint,
  importWorkspaceKey,
  type AccountAgreementPublicJwk,
} from "@notees/protocol";

import { fetchUserPublicKey } from "@/core/auth-api.js";
import {
  ensureAccountIdentity,
  isWorkspaceFingerprintVerified,
  readWorkspaceKeyring,
  recipientWrapForWorkspaceKey,
  rotateWorkspaceEpoch,
  setWorkspaceFingerprintVerified,
  type AccountIdentityHandle,
  type WorkspaceEpochKeyList,
} from "@/core/crypto-custody.js";
import type { AnyClient } from "@/ui/app/clients.js";
import { Badge } from "@/components/ui/kit/Badge.js";
import { Button } from "@/components/ui/kit/Button.js";
import { ConfirmationModal } from "@/components/ui/kit/ConfirmationModal.js";
import { Dropdown, type DropdownOption } from "@/components/ui/kit/Dropdown.js";
import { Input } from "@/components/ui/kit/Input.js";
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  handoffWorkspaceInvitation,
  listIncomingInvitations,
  listWorkspaceInvitations,
  listWorkspaceMembers,
  revokeWorkspaceInvitation,
  type WorkspaceAccessRole,
  type WorkspaceInvitation,
  type WorkspaceMember,
} from "./workspaceApi.js";
import "./WorkspaceSharingSection.css";

const ROLE_OPTIONS: DropdownOption<WorkspaceAccessRole>[] = [
  { value: "reader", label: "Reader" },
  { value: "editor", label: "Editor" },
];

interface FingerprintValue {
  fingerprint: string;
  publicJwk: AccountAgreementPublicJwk;
}

function invitationNeedsHandoff(invitation: WorkspaceInvitation): boolean {
  return invitation.status === "awaiting-key";
}

export function WorkspaceSharingSection({
  serverUrl,
  credential,
  workspaceId,
  workspaceRole,
  client,
}: {
  serverUrl: string;
  credential: string;
  workspaceId: string;
  workspaceRole: string;
  client?: AnyClient | undefined;
}) {
  const owner = workspaceRole === "owner";
  const [identity, setIdentity] = useState<AccountIdentityHandle | null>(null);
  const [keyring, setKeyring] = useState<WorkspaceEpochKeyList | null>(null);
  const [outgoing, setOutgoing] = useState<WorkspaceInvitation[]>([]);
  const [incoming, setIncoming] = useState<WorkspaceInvitation[]>([]);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [fingerprints, setFingerprints] = useState<Record<string, FingerprintValue>>({});
  const [verified, setVerified] = useState<Record<string, boolean>>({});
  const [retained, setRetained] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WorkspaceAccessRole>("reader");
  const [rotationConfirm, setRotationConfirm] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const account = await ensureAccountIdentity(serverUrl, credential);
      const [incomingResult, ownerResult] = await Promise.all([
        listIncomingInvitations(serverUrl, credential),
        owner
          ? Promise.all([
              listWorkspaceInvitations(serverUrl, credential, workspaceId),
              readWorkspaceKeyring(serverUrl, credential, workspaceId, { userId: account.userId }),
              listWorkspaceMembers(serverUrl, credential, workspaceId),
            ])
          : Promise.resolve(null),
      ]);
      setIdentity(account);
      setIncoming(incomingResult.invitations);
      const invitations = ownerResult?.[0].invitations ?? [];
      const memberRows = ownerResult?.[2].members ?? [];
      setOutgoing(invitations);
      setMembers(memberRows);
      setKeyring(ownerResult?.[1] ?? null);

      const nextFingerprints: Record<string, FingerprintValue> = {
        [account.userId]: { fingerprint: account.fingerprint, publicJwk: account.publicJwk },
      };
      const invitationsToResolve = [...incomingResult.invitations, ...invitations];
      await Promise.all(invitationsToResolve.flatMap((invitation) => {
        const rows: Array<[string, AccountAgreementPublicJwk | undefined]> = [
          [invitation.createdBy, invitation.inviterPublicJwk],
        ];
        if (invitation.recipientUserId) {
          rows.push([invitation.recipientUserId, invitation.recipientPublicJwk]);
        }
        return rows.map(async ([userId, supplied]) => {
          if (nextFingerprints[userId] !== undefined) return;
          const publicJwk = supplied ?? (await fetchUserPublicKey(serverUrl, credential, userId)).publicJwk;
          nextFingerprints[userId] = {
            publicJwk,
            fingerprint: accountAgreementPublicKeyFingerprint(publicJwk),
          };
        });
      }));
      setFingerprints(nextFingerprints);
      setVerified(Object.fromEntries(Object.entries(nextFingerprints).map(([userId, value]) => [
        userId,
        isWorkspaceFingerprintVerified(serverUrl, userId, value.fingerprint),
      ])));
      const acceptedMembers = invitations
        .filter((invitation) => invitation.status === "accepted" && invitation.recipientUserId)
        .map((invitation) => ({
          userId: invitation.recipientUserId!,
          email: invitation.email,
          role: invitation.role,
        }));
      const allMembers = memberRows.length > 0 ? memberRows : acceptedMembers;
      setRetained(Object.fromEntries([
        [account.userId, true],
        ...allMembers.map((member) => [member.userId, true]),
      ]));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [credential, owner, serverUrl, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const rotationMembers = useMemo(() => {
    const rows = new Map<string, { userId: string; label: string; role: string }>();
    if (identity !== null) rows.set(identity.userId, { userId: identity.userId, label: "You", role: "owner" });
    const source = members.length > 0
      ? members
      : outgoing
          .filter((invitation) => invitation.status === "accepted" && invitation.recipientUserId)
          .map((invitation) => ({
            userId: invitation.recipientUserId!,
            email: invitation.email,
            displayName: null,
            role: invitation.role,
          }));
    for (const member of source) {
      rows.set(member.userId, {
        userId: member.userId,
        label: member.displayName || member.email,
        role: member.role,
      });
    }
    return [...rows.values()];
  }, [identity, members, outgoing]);

  function verify(userId: string): void {
    const value = fingerprints[userId];
    if (value === undefined) return;
    setWorkspaceFingerprintVerified(serverUrl, userId, value.fingerprint);
    setVerified((current) => ({ ...current, [userId]: true }));
  }

  async function run(id: string, action: () => Promise<void>): Promise<void> {
    setBusy(id);
    setError(null);
    setNotice(null);
    try {
      await action();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function invite(): Promise<void> {
    const trimmed = email.trim();
    if (trimmed === "") return;
    await run("invite", async () => {
      const invitation = await createWorkspaceInvitation(serverUrl, credential, workspaceId, { email: trimmed, role });
      setEmail("");
      setNotice(invitation.invitation.recipientUserId !== null
        ? "Invitation created. Hand off the key when you're ready."
        : "Invitation created. Key handoff stays pending until the recipient publishes an identity.");
    });
  }

  async function handoff(invitation: WorkspaceInvitation): Promise<void> {
    if (!invitation.recipientUserId || keyring === null) return;
    await run(`handoff-${invitation.id}`, async () => {
      const wraps = await Promise.all(keyring.keys.map(async (entry) => {
        const workspaceKey = await importWorkspaceKey(entry.key);
        const { wrap } = await recipientWrapForWorkspaceKey(
          serverUrl,
          credential,
          workspaceId,
          workspaceKey,
          entry.keyEpoch,
          invitation.recipientUserId!,
        );
        return wrap;
      }));
      await handoffWorkspaceInvitation(serverUrl, credential, workspaceId, invitation.id, wraps);
      setNotice(`Epoch ${keyring.currentEpoch} key handed off to ${invitation.email}.`);
    });
  }

  async function accept(invitation: WorkspaceInvitation): Promise<void> {
    await run(`accept-${invitation.id}`, async () => {
      if (!verified[invitation.createdBy]) {
        throw new Error("Verify the inviter fingerprint before accepting this workspace.");
      }
      await ensureAccountIdentity(serverUrl, credential);
      await acceptWorkspaceInvitation(serverUrl, credential, invitation.id);
      setNotice(`Accepted access to ${invitation.workspaceName ?? "workspace"}.`);
    });
  }

  async function rotate(): Promise<void> {
    setRotationConfirm(false);
    if (keyring === null || identity === null) return;
    const retainedUserIds = rotationMembers
      .map((member) => member.userId)
      .filter((userId) => userId === identity.userId || retained[userId] === true);
    const removeUserIds = rotationMembers
      .map((member) => member.userId)
      .filter((userId) => userId !== identity.userId && retained[userId] !== true);
    await run("rotate", async () => {
      const next = await rotateWorkspaceEpoch(
        serverUrl,
        credential,
        workspaceId,
        keyring.currentEpoch,
        retainedUserIds,
        removeUserIds,
        keyring.keys,
      );
      if (client?.getWorkspaceId() === workspaceId) await client.updateWorkspaceKeys(next);
      setKeyring(next);
      setNotice(`Workspace advanced to epoch ${next.currentEpoch}. Removed members keep no later key.`);
    });
  }

  function fingerprintBlock(userId: string, label: string) {
    const value = fingerprints[userId];
    if (value === undefined) return <p className="settings-item__description">{label}: identity unavailable.</p>;
    return (
      <div className="workspace-sharing__fingerprint-block">
        <span className="settings-item__label">{label}</span>
        <code className="workspace-sharing__fingerprint">{value.fingerprint}</code>
        <span className="workspace-sharing__verification">
          <Badge variant={verified[userId] ? "secondary" : "warning"}>
            {verified[userId] ? "Verified" : "Unverified"}
          </Badge>
          {!verified[userId] && (
            <Button size="sm" variant="outline" aria-label={`Verify ${label.toLowerCase()}`} onClick={() => verify(userId)}>
              Verify fingerprint
            </Button>
          )}
        </span>
      </div>
    );
  }

  if (loading) return <p className="settings-item__description">Loading encryption identities…</p>;

  return (
    <div className="settings-section workspace-sharing">
      <h3 className="settings-section__title">Encryption identity</h3>
      <p className="settings-item__description">
        Compare fingerprints through a trusted channel before accepting or handing off a workspace key.
      </p>
      {identity !== null && (
        <div className="workspace-sharing__own-identity">
          <code className="workspace-sharing__fingerprint" aria-label="Your public fingerprint">
            {identity.fingerprint}
          </code>
          <Button
            size="sm"
            variant="outline"
            icon="mdi mdi-content-copy"
            onClick={() => {
              void navigator.clipboard.writeText(identity.fingerprint).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? "Copied" : "Copy fingerprint"}
          </Button>
        </div>
      )}

      {error !== null && <p className="settings-error" role="alert">{error}</p>}
      {notice !== null && <p className="settings-success" role="status">{notice}</p>}

      <h3 className="settings-section__title settings-section__title--spaced">Incoming invitations</h3>
      {incoming.length === 0 && <p className="settings-item__description">No incoming invitations.</p>}
      {incoming.map((invitation) => (
        <div className="settings-item workspace-sharing__invitation" key={invitation.id}>
          <div className="settings-item__info">
            <span className="settings-item__label">{invitation.workspaceName ?? invitation.workspaceId}</span>
            <p className="settings-item__description">
              {invitation.role} access · {invitationNeedsHandoff(invitation)
                ? "Waiting for the owner to hand off your key."
                : "Key handoff is ready."}
            </p>
            {fingerprintBlock(invitation.createdBy, "Inviter fingerprint")}
          </div>
          <Button
            size="sm"
            variant="primary"
            loading={busy === `accept-${invitation.id}`}
            disabled={!verified[invitation.createdBy] || invitationNeedsHandoff(invitation)}
            onClick={() => void accept(invitation)}
          >
            Accept
          </Button>
        </div>
      ))}

      {owner && (
        <>
          <h3 className="settings-section__title settings-section__title--spaced">Invite a member</h3>
          <div className="workspace-sharing__invite-form">
            <Input
              type="email"
              aria-label="Recipient email"
              placeholder="name@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
            <Dropdown
              ariaLabel="Access role"
              options={ROLE_OPTIONS}
              value={role}
              onChange={(next) => {
                if (next !== null) setRole(next);
              }}
            />
            <Button variant="primary" loading={busy === "invite"} disabled={email.trim() === ""} onClick={() => void invite()}>
              Invite
            </Button>
          </div>

          <h3 className="settings-section__title settings-section__title--spaced">Outgoing invitations</h3>
          {outgoing.length === 0 && <p className="settings-item__description">No outgoing invitations.</p>}
          {outgoing.map((invitation) => (
            <div className="settings-item workspace-sharing__invitation" key={invitation.id}>
              <div className="settings-item__info">
                <span className="settings-item__label">{invitation.email} · {invitation.role}</span>
                <p className="settings-item__description">
                  {invitation.status === "awaiting-key" && !invitation.recipientUserId
                    ? "Pending email registration and encryption identity publication."
                    : invitationNeedsHandoff(invitation)
                      ? "Recipient identity published; key handoff is required."
                      : invitation.status}
                </p>
                {fingerprintBlock(identity?.userId ?? invitation.createdBy, "Your inviter fingerprint")}
                {invitation.recipientUserId
                  ? fingerprintBlock(invitation.recipientUserId, "Recipient fingerprint")
                  : <p className="settings-item__description">Recipient fingerprint pending.</p>}
              </div>
              <div className="workspace-sharing__actions">
                {invitationNeedsHandoff(invitation) && invitation.recipientUserId && (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busy === `handoff-${invitation.id}`}
                    disabled={!verified[invitation.recipientUserId]}
                    onClick={() => void handoff(invitation)}
                  >
                    Hand off key
                  </Button>
                )}
                {invitation.status !== "accepted" && invitation.status !== "revoked" && (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => void run(`revoke-${invitation.id}`, async () => {
                      await revokeWorkspaceInvitation(serverUrl, credential, workspaceId, invitation.id);
                    })}
                  >
                    Revoke
                  </Button>
                )}
              </div>
            </div>
          ))}

          <h3 className="settings-section__title settings-section__title--spaced">Members and key rotation</h3>
          <p className="settings-item__description">
            Current epoch: {keyring?.currentEpoch ?? "unknown"}. Unchecked members are removed and receive no wrap for the next epoch.
          </p>
          {rotationMembers.map((member) => (
            <label className="settings-item workspace-sharing__member" key={member.userId}>
              <span className="settings-item__info">
                <span className="settings-item__label">{member.label}</span>
                <span className="settings-item__description">{member.role}</span>
              </span>
              <input
                type="checkbox"
                aria-label={`Retain ${member.label}`}
                checked={member.userId === identity?.userId || retained[member.userId] === true}
                disabled={member.userId === identity?.userId}
                onChange={(event) => setRetained((current) => ({
                  ...current,
                  [member.userId]: event.target.checked,
                }))}
              />
            </label>
          ))}
          <Button
            variant="danger-solid"
            disabled={keyring === null}
            onClick={() => setRotationConfirm(true)}
          >
            Rotate and apply removals
          </Button>
        </>
      )}

      <ConfirmationModal
        isOpen={rotationConfirm}
        title={`Rotate workspace to epoch ${(keyring?.currentEpoch ?? 0) + 1}?`}
        message="A new random workspace key will be wrapped for every retained member. Unchecked members lose access to this and all later epochs."
        secondaryMessage="Existing history remains readable under its original epoch. Queued edits will seal under the new epoch."
        confirmLabel="Rotate workspace key"
        variant="danger"
        onCancel={() => setRotationConfirm(false)}
        onConfirm={() => void rotate()}
      />
    </div>
  );
}
