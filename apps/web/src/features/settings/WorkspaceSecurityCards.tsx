import { useCallback, useEffect, useState } from "react";
import { b64uDecode, PADDING_BUCKET_SIZES, sealKeyForPublicKey } from "@notees/protocol";

import {
  fetchSnapshotMeta,
  inviteWorkspaceMember,
  listWorkspaceMembers,
  lookupUserByEmail,
  pruneWorkspaceLog,
  removeWorkspaceMember,
  rotateWorkspaceKeys,
  type AccountUser,
  type SnapshotMetaWire,
  type WorkspaceMemberEntry,
} from "@/core/auth-api.js";
import {
  adoptRotatedWorkspaceKey,
  currentMasterKey,
  ensureAccountPrivateSeed,
  getWorkspaceKeyring,
  persistWorkspaceKeyForDevice,
  prepareWorkspaceKeyRotation,
  readWorkspaceKeyring,
  setWorkspacePaddingBucket,
} from "@/core/crypto-custody.js";
import type { AnyClient } from "@/ui/app/clients.js";

import { Button } from "../../components/ui/kit/Button.js";
import { ConfirmationModal } from "../../components/ui/kit/ConfirmationModal.js";
import { Dropdown } from "../../components/ui/kit/Dropdown.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { InlineConfirmButton } from "../../components/ui/kit/InlineConfirmButton.js";
import { ListRow } from "../../components/ui/kit/ListRow.js";
import { Pill } from "../../components/ui/kit/Pill.js";
import { Radio, RadioGroup } from "../../components/ui/kit/Radio.js";
import { TextField } from "../../components/ui/kit/TextField.js";
import { useDeviceSetting, workspacePaddingSettingKey } from "./deviceSettings.js";

interface CardNotice {
  kind: "ok" | "error";
  text: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Shared post-rotation adoption: refresh wraps, swap the engine keyring, persist device custody, author the marker, sync. */
async function applyRotation(
  serverUrl: string,
  token: string,
  userId: string,
  client: AnyClient,
  reason: "manual" | "member_removed" | "compromise",
  removeUserId?: string,
): Promise<number> {
  const master = currentMasterKey();
  if (master === null) {
    throw new Error("Rotating keys needs the account master key — sign in with your email and password.");
  }
  const workspaceId = client.getWorkspaceId();
  const rotation = await prepareWorkspaceKeyRotation(serverUrl, token, workspaceId, master, userId, {
    ...(removeUserId !== undefined ? { removeUserId } : {}),
  });
  if (removeUserId !== undefined) {
    await removeWorkspaceMember(serverUrl, token, workspaceId, removeUserId, rotation.wraps);
  } else {
    await rotateWorkspaceKeys(serverUrl, token, workspaceId, {
      reason,
      keys: rotation.wraps,
    });
  }
  const keyring = await readWorkspaceKeyring(serverUrl, token, workspaceId, master);
  if (keyring === null) throw new Error("workspace keyring missing right after rotation");
  await adoptRotatedWorkspaceKey(workspaceId, keyring);
  await client.updateWorkspaceKeyring(keyring);
  const active = keyring.epochs.find((entry) => entry.epoch === keyring.activeEpoch);
  if (active !== undefined) {
    try {
      await persistWorkspaceKeyForDevice(workspaceId, active.key);
    } catch (error) {
      console.warn(
        `[notees-web] rotated workspace key not persisted to device custody for ${workspaceId}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  await client.markWorkspaceKeyRotated(rotation.newEpoch, reason);
  await client.sync();
  return rotation.newEpoch;
}

export function WorkspaceKeyringCard({
  serverUrl,
  token,
  user,
  client,
  isOffline,
}: {
  serverUrl: string;
  token: string;
  user: AccountUser;
  client: AnyClient;
  isOffline: boolean;
}) {
  const workspaceId = client.getWorkspaceId();
  const [members, setMembers] = useState<WorkspaceMemberEntry[] | null>(null);
  const [activeEpoch, setActiveEpoch] = useState<number | null>(null);
  const [snapshot, setSnapshot] = useState<SnapshotMetaWire | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<CardNotice | null>(null);
  const [retireOpen, setRetireOpen] = useState(false);

  const isOwner = members?.some((m) => m.userId === user.id && m.role === "owner") ?? false;

  const reload = useCallback(async () => {
    if (isOffline) return;
    try {
      const [memberList, snap] = await Promise.all([
        listWorkspaceMembers(serverUrl, token, workspaceId),
        fetchSnapshotMeta(serverUrl, token, workspaceId),
      ]);
      setMembers(memberList.members);
      setActiveEpoch(memberList.activeEpoch);
      setSnapshot(snap);
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    }
  }, [isOffline, serverUrl, token, workspaceId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const rotate = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const epoch = await applyRotation(serverUrl, token, user.id, client, "manual");
      setNotice({
        kind: "ok",
        text: `Workspace key rotated to epoch ${epoch}. Synced peers pick up the new key automatically; removed or lost devices cannot open new content.`,
      });
      await reload();
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const retireOldKeys = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await client.sync();
      const snap = await fetchSnapshotMeta(serverUrl, token, workspaceId);
      if (!snap.hasSnapshot || snap.upToSeq === null || snap.upToSeq === 0) {
        throw new Error("No sealed checkpoint covers this workspace yet — wait for the snapshot upload to finish.");
      }
      if ((snap.keyEpoch ?? 0) !== (activeEpoch ?? 0)) {
        throw new Error(
          `The latest checkpoint is still sealed under epoch ${snap.keyEpoch ?? 0}, not epoch ${activeEpoch}. ` +
            "Let this device finish verifying the log (or rebuild from the log on a full-history device) so a fresh checkpoint uploads first.",
        );
      }
      const result = await pruneWorkspaceLog(serverUrl, token, workspaceId, 0);
      setRetireOpen(false);
      setNotice({
        kind: "ok",
        text: `Retired ${result.prunedCount} pre-checkpoint envelope(s) behind sealed checkpoint ${result.snapshotId.slice(0, 8)}… (seq ${result.watermarkSeq}). Old ciphertext is physically deleted from the relay.`,
      });
      await reload();
    } catch (error) {
      setRetireOpen(false);
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="settings-section__subtitle">
        Every workspace is end-to-end encrypted. Epoch rotation mints a fresh workspace key and
        delivers it only to current members — each peer seals their own copy to your X25519 public
        key, so the server never sees key material.
      </p>
      {isOffline ? (
        <p className="settings-section__subtitle">Connect this workspace to a server to manage key epochs and members.</p>
      ) : (
        <>
          <div className="settings-item">
            <div className="settings-item__info">
              <span className="settings-item__label">Active key epoch</span>
              <p className="settings-item__description">
                {activeEpoch === null
                  ? "Loading keyring…"
                  : `Epoch ${activeEpoch} · ${members?.length ?? 0} member(s) · snapshot ${
                      snapshot?.hasSnapshot
                        ? `at seq ${snapshot.upToSeq} (epoch ${snapshot.keyEpoch ?? 0})`
                        : "not uploaded yet"
                    }`}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              loading={busy}
              disabled={busy || !isOwner}
              title={isOwner ? undefined : "Only a workspace owner can rotate keys"}
              onClick={() => void rotate()}
            >
              Rotate workspace key
            </Button>
          </div>
          <div className="settings-item">
            <div className="settings-item__info">
              <span className="settings-item__label">Retire old keys</span>
              <p className="settings-item__description">
                Uploads a fresh checkpoint under the active epoch and physically prunes every older
                envelope from the relay, so pre-rotation ciphertext no longer exists on the server.
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || !isOwner}
              onClick={() => setRetireOpen(true)}
            >
              Retire old keys
            </Button>
          </div>
        </>
      )}
      {notice !== null && (
        <p className="settings-ads__notice" role={notice.kind === "error" ? "alert" : "status"} data-kind={notice.kind}>
          {notice.text}
        </p>
      )}
      <ConfirmationModal
        isOpen={retireOpen}
        title="Retire old workspace keys?"
        message="This prunes all relay history already covered by the active-epoch sealed checkpoint."
        secondaryMessage="Devices that have not synced yet will restore from the checkpoint. Keep a backup of this workspace before retiring keys."
        confirmLabel="Prune old history"
        variant="danger"
        onCancel={() => setRetireOpen(false)}
        onConfirm={retireOldKeys}
      />
    </>
  );
}

export function WorkspaceMembersCard({
  serverUrl,
  token,
  user,
  client,
  isOffline,
}: {
  serverUrl: string;
  token: string;
  user: AccountUser;
  client: AnyClient;
  isOffline: boolean;
}) {
  const workspaceId = client.getWorkspaceId();
  const [members, setMembers] = useState<WorkspaceMemberEntry[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"owner" | "editor" | "member">("editor");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<WorkspaceMemberEntry | null>(null);
  const [notice, setNotice] = useState<CardNotice | null>(null);

  const isOwner = members.some((m) => m.userId === user.id && m.role === "owner");

  const reload = useCallback(async () => {
    if (isOffline) return;
    try {
      const list = await listWorkspaceMembers(serverUrl, token, workspaceId);
      setMembers(list.members);
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    }
  }, [isOffline, serverUrl, token, workspaceId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const invite = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const master = currentMasterKey();
      if (master === null) throw new Error("Inviting needs the account master key — sign in with email and password.");
      await ensureAccountPrivateSeed(serverUrl, token, master);
      const target = await lookupUserByEmail(serverUrl, token, email.trim());
      if (target.keyPublic === null) {
        throw new Error(`${target.email} has no key-distribution keypair yet — ask them to sign in once first.`);
      }
      const keyring = await readWorkspaceKeyring(serverUrl, token, workspaceId, master);
      if (keyring === null) throw new Error("This workspace has no keyring to share.");
      const recipientPublic = b64uDecode(target.keyPublic);
      const keys = await Promise.all(
        keyring.epochs.map(async (entry) => ({
          epoch: entry.epoch,
          wrappedKey: await sealKeyForPublicKey(recipientPublic, entry.key),
        })),
      );
      await inviteWorkspaceMember(serverUrl, token, workspaceId, { email: target.email, role, keys });
      setEmail("");
      setNotice({ kind: "ok", text: `Invited ${target.email} as ${role === "owner" ? "full peer" : "restricted member"} with ${keys.length} epoch key(s).` });
      await reload();
    } catch (error) {
      setNotice({ kind: "error", text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const removeAndRotate = async () => {
    if (removing === null) return;
    setNotice(null);
    const epoch = await applyRotation(serverUrl, token, user.id, client, "member_removed", removing.userId);
    setRemoving(null);
    setNotice({
      kind: "ok",
      text: `Removed ${removing.email}, revoked their grants, and rotated to epoch ${epoch}. They keep only what they already synced.`,
    });
    await reload();
  };

  return (
    <>
      <p className="settings-section__subtitle">
        Full peers read and write the whole workspace. Restricted members only receive access to
        granted subtrees. Removing a member always rotates the workspace key in the same step.
      </p>
      {members.map((member) => (
        <ListRow
          key={member.userId}
          leading={<Icon path={member.role === "owner" ? "mdi-account-key" : "mdi-account-lock"} />}
          primary={member.displayName ?? member.email}
          secondary={member.displayName !== null ? member.email : member.userId === user.id ? "You" : undefined}
          trailing={
            <span className="settings-members__trailing">
              <Pill text={member.role === "owner" ? "Full peer" : "Restricted"} />
              {isOwner && member.userId !== user.id && (
                <InlineConfirmButton
                  variant="ghost"
                  size="sm"
                  title={`Remove ${member.email} and rotate keys`}
                  confirmTitle="Remove & rotate"
                  disabled={busy}
                  onConfirm={() => setRemoving(member)}
                >
                  Remove
                </InlineConfirmButton>
              )}
            </span>
          }
        />
      ))}
      {isOwner && !isOffline && (
        <div className="settings-members__invite">
          <TextField
            label="Invite by email"
            type="email"
            placeholder="teammate@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={busy}
          />
          <Dropdown<"owner" | "editor" | "member">
            id="invite-role"
            ariaLabel="Member role"
            size="sm"
            options={[
              { value: "editor", label: "Editor", description: "Read and write the whole workspace" },
              { value: "owner", label: "Owner", description: "Full peer + manage members and keys" },
              { value: "member", label: "Restricted", description: "Scoped to granted subtrees" },
            ]}
            value={role}
            onChange={(next) => setRole(next ?? "editor")}
            disabled={busy}
          />
          <Button
            variant="primary"
            size="sm"
            loading={busy}
            disabled={busy || email.trim() === ""}
            onClick={() => void invite()}
          >
            Invite & seal keys
          </Button>
        </div>
      )}
      {notice !== null && (
        <p className="settings-ads__notice" role={notice.kind === "error" ? "alert" : "status"} data-kind={notice.kind}>
          {notice.text}
        </p>
      )}
      <ConfirmationModal
        isOpen={removing !== null}
        title={`Remove ${removing?.email ?? "member"} and rotate keys?`}
        message="Their membership and node grants are revoked immediately, and a fresh workspace key is sealed for the remaining members."
        secondaryMessage="They keep any content they already synced before removal, but can never decrypt new content."
        confirmLabel="Remove & rotate"
        variant="danger"
        onCancel={() => setRemoving(null)}
        onConfirm={removeAndRotate}
      />
    </>
  );
}

export function EnvelopePaddingCard({ client }: { client: AnyClient }) {
  const workspaceId = client.getWorkspaceId();
  const [bucket, setBucket] = useDeviceSetting<number>(workspacePaddingSettingKey(workspaceId), 0);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const keyring = getWorkspaceKeyring(workspaceId);
    if (keyring !== null && (keyring.paddingBucket ?? 0) !== bucket) {
      const updated = setWorkspacePaddingBucket(workspaceId, bucket);
      if (updated !== null) void client.updateWorkspaceKeyring(updated);
    }
  }, [bucket, client, workspaceId]);

  const choices = [
    { value: 0, label: "Off (exact size)" },
    ...PADDING_BUCKET_SIZES.map((size) => ({
      value: size,
      label: size < 1024 ? `${size} B buckets` : `${size / 1024} KiB buckets`,
    })),
  ];

  return (
    <>
      <p className="settings-section__subtitle">
        Pads each sealed envelope with random bytes up to the next size bucket so the relay and
        network observers see coarse size classes instead of exact note lengths. Larger buckets hide
        more length detail at the cost of extra bandwidth and relay storage.
      </p>
      <RadioGroup
        aria-label="Envelope size padding"
        value={String(bucket)}
        onValueChange={(value) => {
          const next = Number(value);
          setBucket(next);
          const updated = setWorkspacePaddingBucket(workspaceId, next);
          if (updated !== null) {
            void Promise.resolve(client.updateWorkspaceKeyring(updated)).then(() => {
              setNotice(`Envelope padding set to ${choices.find((c) => c.value === next)?.label ?? next}. Applies to new envelopes on this device.`);
            });
          } else {
            setNotice("Padding preference saved — it applies when this workspace finishes unlocking.");
          }
        }}
      >
        {choices.map((choice) => (
          <Radio key={choice.value} value={String(choice.value)} label={choice.label} size="sm" />
        ))}
      </RadioGroup>
      {notice !== null && (
        <p className="settings-ads__notice" role="status" data-kind="ok">
          {notice}
        </p>
      )}
    </>
  );
}
