/**
 * SharePageModal — create / list / revoke a page's READ-ONLY public share
 * links (sealed snapshot or live E2EE stream) over the unified digest-only
 * API, create an independently keyed live shared space for this subtree,
 * grant people read/edit access, or publish a password-sealed confidential
 * read.
 *
 * Anyone holding a link gets a static, read-only render of the page (the
 * server's `GET /s/<token>` — no app, no account, no write path); revocation
 * is immediate and an optional server-side expiry / access cap exists. The
 * listing rides GET /api/sharing/shares (kind=link): rows carry lifecycle
 * only — tokens are digest-only at rest, so the full URL is shown ONLY for
 * links minted in this session (the mint response is the one and only time
 * the raw token exists server-side). Older links list with their status and
 * stay revocable, but cannot be re-copied — re-mint instead. Revoke rides
 * the unified DELETE by envelope id. Kit primitives only.
 *
 * (key-in-fragment): creating a link renders + seals client-side; only the
 * ciphertext reaches the server, and the key travels in the link's
 * `#fragment`. Copy preserves the fragment; copying a sealed link WITHOUT
 * the key warns (it would be undecryptable).
 */

import { useCallback, useEffect, useState } from "react";

import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { Modal } from "../../components/ui/kit/Modal.js";
import { Button } from "../../components/ui/kit/Button.js";
import { Spinner } from "../../components/ui/kit/Spinner.js";
import { EmptyState } from "../../components/ui/kit/EmptyState.js";
import { InlineConfirmButton } from "../../components/ui/kit/InlineConfirmButton.js";
import { Pill } from "../../components/ui/kit/Pill.js";
import { SelectionButton } from "../../components/ui/kit/SelectionButton.js";
import { copyToClipboard } from "../modals/clipboard.js";
import {
  listUnifiedShares,
  revokeUnifiedShare,
  type UnifiedShareEntry,
} from "./shareApi.js";
import { GrantPeopleSection } from "./GrantPeopleSection.js";
import { ConfidentialSection } from "./ConfidentialSection.js";
import { publishLiveShare, publishSealedShare } from "./sealShare.js";
import { LiveSharedSpaceSection } from "./LiveSharedSpaceSection.js";
import type { AnyClient } from "@/ui/app/clients.js";
import { resolveSharePolicy, SharePolicyControls, type SharePolicyDraft } from "./SharePolicyControls.js";
import "./SharePageModal.css";

export interface SharePageModalProps {
  isOpen: boolean;
  onClose: () => void;
  serverUrl: string;
  /** The session token or operator key (Authorization slot). */
  token: string;
  nodeUuid: string;
  nodeName?: string | undefined;
  /** The store client — required to publish sealed links. */
  client?: AnyClient | undefined;
}

function statusLabel(entry: UnifiedShareEntry): string {
  if (entry.revokedAt !== null) return "Revoked";
  if (entry.expiresAt !== null) return `Expires ${new Date(entry.expiresAt).toLocaleDateString()}`;
  return `Created ${new Date(entry.createdAt).toLocaleDateString()}`;
}

export function SharePageModal({ isOpen, onClose, serverUrl, token, nodeUuid, nodeName, client }: SharePageModalProps) {
  /** Links minted this session: envelope id → the full URL (sealed carries #key). */
  const [sessionUrls, setSessionUrls] = useState<Record<string, { url: string; sealed: boolean }>>({});
  const [shares, setShares] = useState<UnifiedShareEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [linkMode, setLinkMode] = useState<"snapshot" | "live">("snapshot");
  const [policy, setPolicy] = useState<SharePolicyDraft>({ expiresIn: "never", maxAccesses: "" });

  const refresh = useCallback(async () => {
    const { shares: list } = await listUnifiedShares(serverUrl, token, { kind: "link", nodeId: nodeUuid });
    setShares(list);
  }, [serverUrl, token, nodeUuid]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setCopiedId(null);
    refresh()
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, refresh]);

  async function handleCreate() {
    if (client === undefined) {
      setError("Publishing needs the app client — open this dialog in the app.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const sealed =
        linkMode === "live"
          ? await publishLiveShare(client, serverUrl, token, nodeUuid, undefined, resolveSharePolicy(policy))
          : await publishSealedShare(client, serverUrl, token, nodeUuid, undefined, resolveSharePolicy(policy));
      if (sealed.entry.id != null) {
        setSessionUrls((prev) => ({ ...prev, [sealed.entry.id as string]: { url: sealed.url, sealed: true } }));
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(shareId: string) {
    setError(null);
    try {
      await revokeUnifiedShare(serverUrl, token, shareId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCopy(entry: UnifiedShareEntry, options: { withKey?: boolean } = {}) {
    const session = sessionUrls[entry.id];
    if (session === undefined) return;
    try {
      if (session.sealed && options.withKey === false) {
        await copyToClipboard(session.url.split("#")[0] as string);
        setCopiedId(null);
        setError("Copied the link WITHOUT its key — anyone opening it alone cannot decrypt the share. Send the full link (with #…) instead.");
        return;
      }
      await copyToClipboard(session.url);
      setCopiedId(entry.id);
      setError(null);
    } catch {
      setError("Clipboard access was denied — select the link text and copy manually.");
    }
  }

  const liveShares = shares.filter((entry) => entry.revokedAt === null);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={nodeName !== undefined && nodeName.length > 0 ? `Share "${nodeName}"` : "Share page"}
      size="md"
      footer={
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
      }
    >
      <p className="nt-share__hint">
        Anyone with the link can read this page — a static, read-only view. Links work until
        revoked. A link's full URL is shown once, when it is created — older links stay listed
        and revocable, but cannot be re-copied (re-mint instead).
      </p>
      {client === undefined && (
        <p className="nt-share__hint">Publishing needs the app client — open this dialog in the app.</p>
      )}
      <SharePolicyControls value={policy} onChange={setPolicy} disabled={busy || client === undefined} />

      {loading ? (
        <div className="nt-share__loading">
          <Spinner />
        </div>
      ) : shares.length === 0 ? (
        <EmptyState
          icon={<Icon path="mdi-share-variant" size={1.5} />}
          title="No share links yet"
          description="Create a link to publish a read-only copy of this page."
          {...(client !== undefined ? { actionLabel: "Create link", onAction: () => void handleCreate() } : {})}
        />
      ) : (
        <ul className="nt-share__list">
          {shares.map((entry) => (
            <li
              key={entry.id}
              className={entry.revokedAt !== null ? "nt-share__row nt-share__row--revoked" : "nt-share__row"}
            >
              <span className="nt-share__meta">
                {entry.mode === "live" && <Pill text="Live" />}
                {statusLabel(entry)}
              </span>
              {sessionUrls[entry.id] !== undefined ? (
                <code className="nt-share__url">{sessionUrls[entry.id]!.url}</code>
              ) : (
                <span className="nt-share__meta">
                  {entry.mode === "live"
                    ? "Live E2EE link · streams subtree updates"
                    : entry.hasArtifact
                      ? `Sealed snapshot${entry.sealedAt !== null ? ` · exported ${new Date(entry.sealedAt).toLocaleDateString()}` : ""}`
                      : "Legacy plaintext link"}
                </span>
              )}
              <span className="nt-share__actions">
                {sessionUrls[entry.id] !== undefined && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="mdi mdi-content-copy"
                    disabled={entry.revokedAt !== null}
                    onClick={() => void handleCopy(entry)}
                  >
                    {copiedId === entry.id ? "Copied" : "Copy"}
                  </Button>
                )}
                {sessionUrls[entry.id]?.sealed === true && entry.revokedAt === null && (
                  <Button
                    variant="ghost"
                    size="sm"
                    title="Copy the link without its key"
                    onClick={() => void handleCopy(entry, { withKey: false })}
                  >
                    Link only
                  </Button>
                )}
                {entry.revokedAt === null && (
                  <InlineConfirmButton
                    variant="danger"
                    size="sm"
                    title="Revoke this link"
                    confirmTitle="Revoke now — anyone holding the link loses access immediately"
                    cancelTitle="Keep the link"
                    onConfirm={() => handleRevoke(entry.id)}
                  >
                    Revoke
                  </InlineConfirmButton>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {client !== undefined && (
        <div className="nt-share__mode">
          <SelectionButton
            id="share-link-mode"
            size="sm"
            options={[
              { value: "snapshot", icon: "mdi-camera", label: "Snapshot" },
              { value: "live", icon: "mdi-broadcast", label: "Live" },
            ]}
            value={linkMode}
            onChange={(value) => setLinkMode(value as "snapshot" | "live")}
            showOptionLabels
          />
          <p className="nt-share__hint">
            {linkMode === "live"
              ? "Live links seal a subtree key in the #fragment and stream edits to this page and its blocks in real time. Revoking the link or rotating the subtree key stops future updates."
              : "Snapshot links publish a sealed, static copy of this page as it is right now."}
          </p>
        </div>
      )}
      {!loading && (
        <div className="nt-share__create">
          <Button variant="primary" icon="mdi mdi-plus" disabled={busy || client === undefined} onClick={() => void handleCreate()}>
            {busy ? "Creating…" : liveShares.length > 0 ? "Create another link" : "Create a new link"}
          </Button>
        </div>
      )}

      <LiveSharedSpaceSection
        serverUrl={serverUrl}
        credential={token}
        rootNodeId={nodeUuid}
        client={client}
      />

      {!loading && <GrantPeopleSection serverUrl={serverUrl} token={token} nodeUuid={nodeUuid} client={client} />}

      {!loading && (
        <ConfidentialSection
          serverUrl={serverUrl}
          token={token}
          nodeUuid={nodeUuid}
          nodeName={nodeName}
          client={client}
          policy={policy}
        />
      )}

      {error !== null && <p className="nt-error">{error}</p>}
    </Modal>
  );
}
