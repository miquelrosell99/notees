/**
 * SharesHub — the Shares management hub behind the account popup's Shares
 * entry: every share in the workspace across all three kinds, newest first,
 * over the unified digest-only API (GET /api/sharing/shares).
 *
 * Rows: the shared node's icon and name (resolved through the local
 * projection — the server record carries no name), the kind/capability and
 * lifecycle stamps, the snapshot export time for sealed artifacts (or the
 * legacy-plaintext marker for links that predate sealing), Open (the node)
 * and Revoke (by unified id — the public view 404s from the next request
 * on). Links are NOT re-copyable here: tokens are digest-only at rest, so
 * the raw URL exists only at mint time (the Share dialog shows it once) —
 * that is the consolidation's security contract, not a missing feature.
 * Names re-render on client notifications; the list refreshes after a revoke.
 */

import { useCallback, useEffect, useState } from "react";

import { titleOfNode } from "../../ui/dateDisplay.js";

import type { WorkerClient } from "@/core/worker-client.js";
import type { WorkspaceClient } from "@/core/workspace-client/index.js";

import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { nodeIcon } from "../../ui/iconFor.js";
import { relativeTime } from "../page-sections/ActivityLogSection.js";
import { Badge } from "../../components/ui/kit/Badge.js";
import { Button } from "../../components/ui/kit/Button.js";
import { EmptyState } from "../../components/ui/kit/EmptyState.js";
import { InlineConfirmButton } from "../../components/ui/kit/InlineConfirmButton.js";
import { ListRow } from "../../components/ui/kit/index.js";
import { Spinner } from "../../components/ui/kit/Spinner.js";
import { SurfaceTopBar } from "../../components/ui/kit/SurfaceTopBar.js";
import { Tabs } from "../../components/ui/kit/Tabs.js";
import { copyToClipboard } from "../modals/clipboard.js";
import type { ExportClient } from "../export/exportSubtree.js";
import {
  fetchShareAudit,
  fetchUnifiedInbox,
  listUnifiedShares,
  purgeShareArtifact,
  revokeUnifiedShare,
  type ConfidentialShareEntry,
  type InboxGrantEntry,
  type ShareAuditEvent,
  type UnifiedShareEntry,
} from "./shareApi.js";
import { resealLegacyShare } from "./sealShare.js";
import { ConfidentialViewModal } from "./ConfidentialViewModal.js";
import "./SharesHub.css";

type AnyClient = WorkspaceClient | WorkerClient;
type SharesHubTab = "shares" | "activity";

export function SharesHub({
  client,
  serverUrl,
  credential,
  onOpenNode,
}: {
  client: AnyClient;
  serverUrl: string;
  credential: string;
  onOpenNode: (nodeId: string) => void;
}) {
  const [shares, setShares] = useState<UnifiedShareEntry[] | null>(null);
  /** The Shares Inbox — per-node grants pointing AT the caller (empty for full peers). */
  const [inbox, setInbox] = useState<InboxGrantEntry[] | null>(null);
  /** The confidential inbox — password-sealed reads addressed to the caller's email. */
  const [confidential, setConfidential] = useState<ConfidentialShareEntry[] | null>(null);
  const [openingConfidential, setOpeningConfidential] = useState<ConfidentialShareEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Replacement links minted by a re-publish this session: id → full #key URL. */
  const [resealedUrls, setResealedUrls] = useState<Record<string, string>>({});
  const [resealingId, setResealingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<SharesHubTab>("shares");
  /** The audit view — lifecycle/access events, never secrets or content. */
  const [audit, setAudit] = useState<ShareAuditEvent[] | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  /** Live node names/icons: re-render on any client notification. */
  const [, setVersion] = useState(0);
  useEffect(() => client.subscribe(() => setVersion((v) => v + 1)), [client]);

  const load = useCallback(() => {
    setError(null);
    listUnifiedShares(serverUrl, credential)
      .then((result) => setShares(result.shares))
      .catch((err: unknown) => {
        setShares(null);
        setError(err instanceof Error ? err.message : String(err));
      });
    // The inbox fails silently to empty when the surface is unavailable —
    // it is a convenience list, not the hub's reason to exist.
    fetchUnifiedInbox(serverUrl, credential)
      .then((result) => {
        setInbox(result.grants);
        setConfidential(result.confidential);
      })
      .catch(() => {
        setInbox([]);
        setConfidential([]);
      });
  }, [serverUrl, credential]);
  useEffect(() => {
    load();
  }, [load]);

  const liveShares = (shares ?? []).filter((entry) => entry.revokedAt === null);
  const managementDenied = error?.includes("owner/admin only") === true;

  function handleRevoke(id: string): void {
    revokeUnifiedShare(serverUrl, credential, id)
      .then(load)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }

  function handlePurge(id: string): void {
    purgeShareArtifact(serverUrl, credential, id)
      .then(load)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }

  /**
   * The sealed-only migration's owner action: re-render the live subtree,
   * seal a replacement artifact, and rotate the link (the legacy plaintext
   * predecessor is revoked server-side). The replacement's full #key URL is
   * shown once on the new row — like any mint.
   */
  async function handleReseal(entry: UnifiedShareEntry): Promise<void> {
    setResealingId(entry.id);
    setError(null);
    try {
      // The hub's client is the same store client the Share dialog seals
      // with — the ExportClient surface rides it.
      const { url, replacementId } = await resealLegacyShare(
        client as unknown as ExportClient,
        serverUrl,
        credential,
        entry.nodeId,
        entry.id,
      );
      setResealedUrls((prev) => ({ ...prev, [replacementId]: url }));
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setResealingId(null);
    }
  }

  async function handleCopy(id: string): Promise<void> {
    const url = resealedUrls[id];
    if (url === undefined) return;
    try {
      await copyToClipboard(url);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1500);
    } catch {
      setError("Clipboard access was denied — select the link text and copy manually.");
    }
  }

  const loadAudit = useCallback(() => {
    setAuditLoading(true);
    setAuditError(null);
    fetchShareAudit(serverUrl, credential, { limit: 100 })
      .then((result) => setAudit(result.events))
      .catch((err: unknown) => setAuditError(err instanceof Error ? err.message : String(err)))
      .finally(() => setAuditLoading(false));
  }, [serverUrl, credential]);

  function handleTabChange(tab: SharesHubTab): void {
    setActiveTab(tab);
    if (tab === "activity" && audit === null && auditError === null && !auditLoading) {
      loadAudit();
    }
  }

  /** The lifecycle line: kind + capability + snapshot/plaintext state + stamps. */
  function shareMeta(entry: UnifiedShareEntry): string {
    const parts: string[] = [];
    if (entry.kind === "link") {
      parts.push(entry.hasArtifact ? "Sealed link" : "No sealed artifact (404s)");
    } else if (entry.kind === "grant") {
      parts.push(entry.capability === "edit" ? "Can edit" : "Can read");
      parts.push(entry.subjectEmail ?? entry.subjectUserId ?? "member");
    } else {
      parts.push(`Confidential · ${entry.subjectEmail ?? ""}`.trim());
    }
    if (entry.sealedAt !== null) {
      parts.push(`Snapshot exported ${relativeTime(new Date(entry.sealedAt).toISOString())}`);
    }
    if (entry.sourceRevision !== undefined && entry.sourceRevision !== null) {
      parts.push(`revision ${entry.sourceRevision}`);
    }
    parts.push(`Created ${relativeTime(new Date(entry.createdAt).toISOString())}`);
    if (entry.expiresAt !== null) {
      parts.push(`Expires ${relativeTime(new Date(entry.expiresAt).toISOString())}`);
    }
    if (entry.maxAccesses !== undefined && entry.maxAccesses !== null) {
      parts.push(`${entry.accessCount ?? 0}/${entry.maxAccesses} views`);
    }
    return parts.join(" · ");
  }

  return (
    <>
    <Tabs value={activeTab} onChange={handleTabChange} className="nt-shares-hub">
      <SurfaceTopBar
        lead={
          <Tabs.List aria-label="Share management">
            <Tabs.Tab value="shares">
              Shares {liveShares.length > 0 && <Badge size="sm">{liveShares.length}</Badge>}
            </Tabs.Tab>
            <Tabs.Tab value="activity" icon="mdi mdi-history">
              Activity
            </Tabs.Tab>
          </Tabs.List>
        }
      />

      <Tabs.Panel value="shares" className="nt-shares-hub__panel">
        <div className="nt-shares-hub__body">
        <div className="nt-shares-hub__content">
          {shares === null && error === null ? (
            <div className="nt-shares-hub__loading">
              <Spinner />
            </div>
          ) : error !== null && shares === null && managementDenied ? (
            <EmptyState
              className="nt-shares-hub__state"
              icon={<Icon path="mdi-lock-outline" size={2} />}
              title="Shares are managed by workspace owners"
              description="Ask an owner or admin to manage share links for this workspace."
            />
          ) : error !== null && shares === null ? (
            <EmptyState
              className="nt-shares-hub__state"
              icon={<Icon path="mdi-cloud-off-outline" size={2} />}
              title="Failed to load shares"
              description={error}
              actionLabel="Try again"
              onAction={load}
            />
          ) : liveShares.length === 0 ? (
            <EmptyState
              className="nt-shares-hub__state"
              icon={<Icon path="mdi-share-variant" size={2} />}
              title="No shares yet"
              description="Share a page from its Share dialog (the page menu → Share) to publish a read-only link or grant access; the share lands here."
            />
          ) : (
            <ul className="nt-shares-hub__rows">
          {liveShares.map((entry) => {
            const node = client.getNode(entry.nodeId);
            const name =
              entry.kind === "sealed" && entry.displayName !== null
                ? entry.displayName
                : node !== undefined
                  ? titleOfNode(node) || "Untitled"
                  : "Untitled";
            const icon =
              entry.kind === "sealed"
                ? "mdi-lock-outline"
                : node !== undefined
                  ? (nodeIcon(node, client.effectiveClassIcons()) ?? "mdi-file-outline")
                  : "mdi-share-variant";
            return (
              <ListRow
                key={entry.id}
                className="nt-shares-hub__row"
                leading={
                  <span aria-hidden="true">
                    <Icon path={icon} size={0.9} />
                  </span>
                }
                primary={
                  <>
                    <button
                      type="button"
                      className="nt-shares-hub__name"
                      title={node !== undefined ? name : `${name} (${entry.nodeId})`}
                      onClick={() => onOpenNode(entry.nodeId)}
                    >
                      {name}
                    </button>
                    <span className="nt-shares-hub__meta">
                      <span className="nt-shares-hub__stamp">{shareMeta(entry)}</span>
                      {resealedUrls[entry.id] !== undefined && (
                        <code className="nt-shares-hub__url">{resealedUrls[entry.id]}</code>
                      )}
                    </span>
                  </>
                }
                trailing={
                  <span className="nt-shares-hub__actions">
                    {resealedUrls[entry.id] !== undefined && (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="mdi mdi-content-copy"
                        onClick={() => void handleCopy(entry.id)}
                      >
                        {copiedId === entry.id ? "Copied" : "Copy"}
                      </Button>
                    )}
                    {entry.kind === "link" && (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={entry.hasArtifact ? "mdi mdi-refresh" : "mdi mdi-lock-plus-outline"}
                        disabled={resealingId !== null}
                        title="Render the current subtree, mint a replacement link, and revoke this one"
                        onClick={() => void handleReseal(entry)}
                      >
                        {resealingId === entry.id ? "Sealing…" : entry.hasArtifact ? "Refresh" : "Re-publish sealed"}
                      </Button>
                    )}
                    <Button variant="ghost" size="sm" icon="mdi mdi-open-in-app" onClick={() => onOpenNode(entry.nodeId)}>
                      Open
                    </Button>
                    {entry.hasArtifact && (
                      <InlineConfirmButton
                        variant="danger"
                        size="sm"
                        title="Delete the shared ciphertext"
                        confirmTitle="Delete the shared copy now — the audit history is kept"
                        cancelTitle="Keep the shared copy"
                        onConfirm={() => handlePurge(entry.id)}
                      >
                        Delete copy
                      </InlineConfirmButton>
                    )}
                    <InlineConfirmButton
                      variant="danger"
                      size="sm"
                      title="Revoke this share"
                      confirmTitle="Revoke now — anyone holding the link or grant loses access immediately"
                      cancelTitle="Keep the share"
                      onConfirm={() => handleRevoke(entry.id)}
                    >
                      Revoke
                    </InlineConfirmButton>
                  </span>
                }
              />
            );
          })}
            </ul>
          )}
          {/* The Shares Inbox — per-node grants pointing AT the caller
              (the trusted-circle v1 surface) + password-sealed confidential
              reads (the §3.3 read half). Quiet when both are empty: full
              peers have no inbox, and the hub is not the place to advertise it. */}
          {((inbox !== null && inbox.length > 0) || (confidential !== null && confidential.length > 0)) && (
            <section className="nt-shares-hub__inbox" aria-label="Shared with me">
              <h3 className="nt-shares-hub__inbox-title">Shared with me</h3>
              <ul className="nt-shares-hub__rows">
                {(confidential ?? []).map((share) => (
                  <ListRow
                    key={`confidential-${share.id}`}
                    className="nt-shares-hub__row"
                    leading={
                      <span aria-hidden="true">
                        <Icon path="mdi-lock-outline" size={0.9} />
                      </span>
                    }
                    primary={
                      <>
                        <button
                          type="button"
                          className="nt-shares-hub__name"
                          title={`${share.displayName} — password required`}
                          onClick={() => setOpeningConfidential(share)}
                        >
                          {share.displayName}
                        </button>
                        <span className="nt-shares-hub__meta">
                          <span className="nt-shares-hub__stamp">
                            Confidential · password required · Shared by{" "}
                            {share.grantedByEmail ?? "the workspace owner"} ·{" "}
                            {relativeTime(new Date(share.createdAt).toISOString())}
                          </span>
                        </span>
                      </>
                    }
                    trailing={
                      <span className="nt-shares-hub__actions">
                        <Button
                          variant="ghost"
                          size="sm"
                          icon="mdi mdi-lock-open-outline"
                          onClick={() => setOpeningConfidential(share)}
                        >
                          Open
                        </Button>
                      </span>
                    }
                  />
                ))}
                {(inbox ?? []).map((grant) => {
                  const node = client.getNode(grant.nodeId);
                  const name = node !== undefined ? titleOfNode(node) || "Untitled" : "Untitled";
                  const icon =
                    node !== undefined
                      ? (nodeIcon(node, client.effectiveClassIcons()) ?? "mdi-file-outline")
                      : "mdi-share-variant";
                  return (
                    <ListRow
                      key={grant.id}
                      className="nt-shares-hub__row"
                      leading={
                        <span aria-hidden="true">
                          <Icon path={icon} size={0.9} />
                        </span>
                      }
                      primary={
                        <>
                          <button
                            type="button"
                            className="nt-shares-hub__name"
                            title={node !== undefined ? name : `${name} (${grant.nodeId})`}
                            onClick={() => onOpenNode(grant.nodeId)}
                          >
                            {name}
                          </button>
                          <span className="nt-shares-hub__meta">
                            <span className="nt-shares-hub__stamp">
                              {grant.role === "edit" ? "Can edit" : "Can read"} · Shared by{" "}
                              {grant.grantedByEmail ?? "the workspace owner"} ·{" "}
                              {relativeTime(new Date(grant.createdAt).toISOString())}
                            </span>
                          </span>
                        </>
                      }
                      trailing={
                        <span className="nt-shares-hub__actions">
                          <Button variant="ghost" size="sm" icon="mdi mdi-open-in-app" onClick={() => onOpenNode(grant.nodeId)}>
                            Open
                          </Button>
                        </span>
                      }
                    />
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      </div>
        {error !== null && shares !== null && <p className="nt-error">{error}</p>}
      </Tabs.Panel>

      <Tabs.Panel value="activity" className="nt-shares-hub__panel">
        <div className="nt-shares-hub__body">
          <div className="nt-shares-hub__content">
            {auditLoading || (audit === null && auditError === null) ? (
              <div className="nt-shares-hub__loading">
                <Spinner />
              </div>
            ) : auditError !== null ? (
              <EmptyState
                className="nt-shares-hub__state"
                icon={<Icon path="mdi-cloud-off-outline" size={2} />}
                title="Failed to load activity"
                description={auditError}
                actionLabel="Try again"
                onAction={loadAudit}
              />
            ) : audit === null || audit.length === 0 ? (
              <EmptyState
                className="nt-shares-hub__state"
                icon={<Icon path="mdi-history" size={2} />}
                title="No activity yet"
                description="Share creation, access, and revocation events appear here."
              />
            ) : (
              <ul className="nt-shares-hub__rows" aria-label="Share activity">
                {audit.map((event) => (
                  <ListRow
                    key={event.id}
                    className="nt-shares-hub__row nt-shares-hub__activity-row"
                    leading={
                      <span aria-hidden="true">
                        <Icon path={event.event === "access_denied" ? "mdi-cancel" : "mdi-history"} size={0.9} />
                      </span>
                    }
                    primary={`${auditKindLabel(event.kind)} ${auditEventLabel(event.event)}`}
                    secondary={event.outcome !== "ok" && event.event !== "access_denied" ? event.outcome : undefined}
                    trailing={
                      <span className="nt-shares-hub__stamp">
                        {relativeTime(new Date(event.at).toISOString())}
                      </span>
                    }
                  />
                ))}
              </ul>
            )}
          </div>
        </div>
      </Tabs.Panel>
    </Tabs>
    {openingConfidential !== null && (
      <ConfidentialViewModal
        serverUrl={serverUrl}
        credential={credential}
        share={openingConfidential}
        onClose={() => setOpeningConfidential(null)}
      />
    )}
    </>
  );
}

function auditKindLabel(kind: ShareAuditEvent["kind"]): string {
  if (kind === "link") return "Link";
  if (kind === "grant") return "Grant";
  return "Confidential";
}

function auditEventLabel(event: string): string {
  switch (event) {
    case "mint":
      return "created";
    case "refresh":
      return "refreshed";
    case "revoke":
      return "revoked";
    case "expire":
      return "expired";
    case "access_ok":
      return "opened";
    case "access_denied":
      return "access denied";
    case "backfill":
      return "migrated";
    case "cutoff_revoke":
      return "revoked at the plaintext cutoff";
    default:
      return event;
  }
}
