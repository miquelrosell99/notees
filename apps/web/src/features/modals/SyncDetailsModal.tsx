/**
 * SyncDetailsModal — the sync indicator's click target. Shows the
 * engine state and backlog, a force resync (push + pull), and a tabbed
 * activity section: Latest changes (the transient session feed of pushed
 * and pulled ops) and Conflicts (the bounded semantic conflict history —
 * conflicts are otherwise transient: emitted once by the engine, never
 * stored) with a count badge on its tab. Composes the ui primitives;
 * live-refreshes both feeds on worker notifications while open. The
 * status snapshot arrives from the App layer (it already polls on a cadence
 * and on every notification).
 */

import { useCallback, useEffect, useState } from "react";

import type {
  ConflictHistoryEntry,
  RecentChangeEntry,
  SyncStatusSnapshot,
} from "@/core/workspace-client/index.js";
import { Badge } from "../../components/ui/kit/Badge.js";
import { Button } from "../../components/ui/kit/Button.js";
import { EmptyState } from "../../components/ui/kit/EmptyState.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import { Progress } from "../../components/ui/kit/Progress.js";
import { Tabs } from "../../components/ui/kit/Tabs.js";
import { useClientVersion } from "../../components/ui/kit/useClientVersion.js";
import { Icon } from "../../ui/Icon.js";
import { titleOf } from "../../ui/dateDisplay.js";
import type { AnyClient } from "../../ui/app/Sidebar.js";

import "./SyncDetailsModal.css";

const formatMiB = (bytes: number): string =>
  bytes >= 1048576 ? `${(bytes / 1048576).toFixed(0)} MiB` : `${Math.round(bytes / 1024)} KiB`;

/** Relative age for the "last snapshot upload" row. */
const formatAge = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

const CONFLICT_LABELS: Record<string, string> = {
  move_move: "Concurrent moves",
  node_deleted: "Edit vs delete",
  class_conflict: "Class assignment clash",
  property_conflict: "Property set vs unset",
};

export function SyncDetailsModal({
  client,
  snapshot,
  isOpen,
  onClose,
}: {
  client: AnyClient;
  snapshot: SyncStatusSnapshot;
  isOpen: boolean;
  onClose: () => void;
}) {
  const [conflicts, setConflicts] = useState<ConflictHistoryEntry[]>([]);
  const [changes, setChanges] = useState<RecentChangeEntry[]>([]);
  const [tab, setTab] = useState<"changes" | "conflicts">("changes");
  const [resyncing, setResyncing] = useState(false);
  const [resyncError, setResyncError] = useState<string | null>(null);

  const refreshActivity = useCallback(() => {
    Promise.resolve(client.conflictHistory())
      .then(setConflicts)
      .catch((error: unknown) => {
        console.error("sync details: conflict history failed:", error);
      });
    Promise.resolve(client.recentChanges())
      .then(setChanges)
      .catch((error: unknown) => {
        console.error("sync details: recent changes failed:", error);
      });
  }, [client]);

  const version = useClientVersion(client);

  // Load on open and live-refresh on every worker notification while open.
  useEffect(() => {
    if (!isOpen) return;
    void version;
    refreshActivity();
  }, [isOpen, version, refreshActivity]);

  const resync = () => {
    setResyncing(true);
    setResyncError(null);
    // One push+pull cycle: local backlog out, seq catch-up in.
    client
      .sync()
      .then(() => {
        refreshActivity();
      })
      .catch((error: unknown) => {
        setResyncError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        setResyncing(false);
      });
  };

  const stateBadge =
    snapshot.status === "error" ? (
      <Badge variant="warning">error</Badge>
    ) : snapshot.status === "syncing" ? (
      <Badge variant="primary">syncing</Badge>
    ) : (
      <Badge variant="neutral">idle</Badge>
    );

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Sync" size="md">
      <div className="sync-details">
        <dl className="sync-details-grid">
          <div className="sync-details-row">
            <dt>State</dt>
            <dd>
              {stateBadge}
              {snapshot.realtime ? " · realtime" : " · realtime off"}
            </dd>
          </div>
          <div className="sync-details-row">
            <dt>Backlog</dt>
            <dd>
              {snapshot.pending} pending · {snapshot.failed} failed
            </dd>
          </div>
          {(snapshot.quarantined > 0 || snapshot.parked > 0) && (
            <div className="sync-details-row">
              <dt>Held</dt>
              <dd>
                {snapshot.quarantined > 0 ? `${snapshot.quarantined} quarantined` : null}
                {snapshot.quarantined > 0 && snapshot.parked > 0 ? " · " : null}
                {snapshot.parked > 0 ? `${snapshot.parked} parked` : null}
              </dd>
            </div>
          )}
          {snapshot.snapshotUpload !== null && (
            <div className="sync-details-row">
              <dt>Snapshot upload</dt>
              <dd>
                <Progress
                  value={snapshot.snapshotUpload.sentBytes}
                  max={snapshot.snapshotUpload.totalBytes}
                  label={
                    snapshot.snapshotUpload.phase === "sealing"
                      ? `Preparing (${formatMiB(snapshot.snapshotUpload.totalBytes)})`
                      : `${formatMiB(snapshot.snapshotUpload.sentBytes)} / ${formatMiB(snapshot.snapshotUpload.totalBytes)}`
                  }
                />
              </dd>
            </div>
          )}
          <div className="sync-details-row">
            <dt>Server seq</dt>
            <dd>{snapshot.cursorSeq}</dd>
          </div>
          <div className="sync-details-row">
            <dt>Server snapshot</dt>
            <dd>
              {snapshot.serverSnapshot === null
                ? "…"
                : !snapshot.serverSnapshot.hasSnapshot
                  ? "none yet"
                  : (() => {
                      const behind =
                        snapshot.serverSnapshot.upToSeq === null
                          ? 0
                          : Math.max(0, snapshot.cursorSeq - snapshot.serverSnapshot.upToSeq);
                      return behind === 0 ? "current" : `${behind.toLocaleString()} ops behind`;
                    })()}
            </dd>
          </div>
          <div className="sync-details-row">
            <dt>Last snapshot upload</dt>
            <dd>
              {snapshot.lastSnapshotUploadAt === null
                ? "never"
                : formatAge(Date.now() - snapshot.lastSnapshotUploadAt)}
            </dd>
          </div>
          {snapshot.error !== null && (
            <div className="sync-details-row sync-details-row-error">
              <dt>Last error</dt>
              <dd>{snapshot.error}</dd>
            </div>
          )}
        </dl>

        <div className="sync-details-actions">
          <Button variant="primary" onClick={resync} loading={resyncing} disabled={resyncing}>
            {resyncing ? "Resyncing…" : "Resync now"}
          </Button>
          <span className="sync-details-hint">Push, then pull.</span>
        </div>
        {resyncError !== null && <p className="sync-details-error">{resyncError}</p>}

        <Tabs value={tab} onChange={setTab} className="sync-details-tabs">
          <Tabs.List variant="ghost" aria-label="Sync activity">
            <Tabs.Tab value="changes">Latest changes</Tabs.Tab>
            <Tabs.Tab value="conflicts">
              Conflicts
              <span className="sync-details-tab-count">
                <Badge size="xs" variant="neutral">{conflicts.length}</Badge>
              </span>
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="changes">
            {changes.length === 0 ? (
              <EmptyState
                title="No changes yet"
                description="Ops this device pushes and pulls show up here."
              />
            ) : (
              <ul className="sync-details-changes">
                {changes
                  .slice()
                  .reverse()
                  .map((change, index) => {
                    const title =
                      change.nodeId !== null
                        ? (titleOf(client, change.nodeId, { read: "fallback", empty: "untitled" }) ??
                          "Untitled")
                        : null;
                    return (
                      <li key={`${change.at}-${index}`} className="sync-details-change">
                        <Icon
                          path={
                            change.direction === "local"
                              ? "mdi-cloud-upload-outline"
                              : "mdi-cloud-download-outline"
                          }
                          size={0.9}
                          className="sync-details-change-icon"
                          title={change.direction === "local" ? "This device" : "Relay"}
                        />
                        <span className="sync-details-change-body">
                          <span className="sync-details-change-name">{title ?? change.verb}</span>
                          <span className="sync-details-change-meta">
                            {[
                              title !== null ? change.verb : null,
                              formatAge(Date.now() - change.at),
                              change.direction === "local" ? "this device" : "relay",
                            ]
                              .filter((part) => part !== null)
                              .join(" · ")}
                          </span>
                        </span>
                      </li>
                    );
                  })}
              </ul>
            )}
          </Tabs.Panel>
          <Tabs.Panel value="conflicts">
            {conflicts.length === 0 ? (
              <EmptyState
                title="No conflicts"
                description="Semantic conflicts between this device and the relay show up here."
              />
            ) : (
              <ul className="sync-details-conflicts">
                {conflicts
                  .slice()
                  .reverse()
                  .map((conflict, index) => (
                    <li key={`${conflict.at}-${index}`} className="sync-details-conflict">
                      <span className="sync-details-conflict-name">
                        {titleOf(client, conflict.nodeId, { read: "fallback", empty: "untitled" }) ?? "Untitled"}
                      </span>
                      <span className="sync-details-conflict-type">
                        {CONFLICT_LABELS[conflict.conflictType] ?? conflict.conflictType}
                      </span>
                      <span className="sync-details-conflict-meta">
                        {new Date(conflict.at).toLocaleString()} · {conflict.localEnvelopeIds.length} local /{" "}
                        {conflict.remoteEnvelopeIds.length} remote ops
                      </span>
                    </li>
                  ))}
              </ul>
            )}
          </Tabs.Panel>
        </Tabs>
      </div>
    </Modal>
  );
}
