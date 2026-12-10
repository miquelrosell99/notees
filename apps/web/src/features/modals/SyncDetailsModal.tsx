/**
 * SyncDetailsModal — the sync indicator's click target. Leads with the
 * SyncStatusHero (a tonal icon + the plain-language answer to "is my work
 * on the server?"), surfaces the last error as an actionable panel that
 * points at the Resync footer action (the full local rebuild: park unsent
 * ops, wipe the derived store, replay the log from seq 0, requeue), and
 * closes with a tabbed
 * activity section: the Queue (default — live outbox rows with their state
 * machine: pending / pushing / failed / quarantined, then the session's
 * completed transfers, direction-flagged; its tab carries a count badge for
 * the ACTIVE depth — done rows don't count — warning-variant once anything
 * is failed or quarantined, absent at zero) and Conflicts — a CONDITIONAL
 * tab that only exists once the session has seen a semantic conflict (the
 * tab appearing is the alert; the log is append-only in-session, so it
 * never vanishes mid-view). Composes the ui primitives; live-refreshes on worker notifications AND a
 * light interval while open (outbox state churn — acks, retries — notifies
 * no read-cache version). The status snapshot arrives from the App layer
 * (it already polls on a cadence and on every notification).
 */

import { useCallback, useEffect, useState } from "react";

import type {
  ConflictHistoryEntry,
  SyncQueueItem,
  SyncStatusSnapshot,
} from "@/core/workspace-client/index.js";
import { excerptOf } from "@notees/domain";
import {
  rebuildServerProjection,
  type ServerReadiness,
} from "@/core/server-readiness.js";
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
import { SyncStatusHero } from "./SyncStatusHero.js";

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
  content_conflict: "Concurrent edits",
};

/** The queue card's state chip text (failed rows count down their backoff). */
function queueStateLabel(item: SyncQueueItem): string {
  switch (item.state) {
    case "in_flight":
      return "Pushing…";
    case "pending":
      return "Pending";
    case "failed": {
      if (item.nextRetryAt !== null) {
        const seconds = Math.max(1, Math.round((item.nextRetryAt - Date.now()) / 1000));
        return seconds >= 60 ? `Retry in ${Math.round(seconds / 60)} min` : `Retry in ${seconds}s`;
      }
      return "Failed";
    }
    case "quarantined":
      return "Quarantined";
    case "done":
      return item.result === "pushed" ? "Pushed" : "Applied";
  }
}

const QUEUE_STATE_VARIANTS: Record<SyncQueueItem["state"], "primary" | "warning" | "neutral"> = {
  in_flight: "primary",
  pending: "neutral",
  failed: "warning",
  quarantined: "warning",
  done: "neutral",
};

export function SyncDetailsModal({
  client,
  snapshot,
  syncProgress = null,
  isOpen,
  onClose,
  serverReadiness = null,
  serverUrl,
  credential,
  workspaceId,
}: {
  client: AnyClient;
  snapshot: SyncStatusSnapshot;
  /** Live pull progress — the Queue tab's "Receiving" header while a catch-up runs. */
  syncProgress?: { applied: number; total: number } | null;
  isOpen: boolean;
  onClose: () => void;
  /** Server projection readiness (the reindex-observability slice) — null = unknown. */
  serverReadiness?: ServerReadiness | null;
  /** The owner-initiated server rebuild action's coordinates (absent = action hidden). */
  serverUrl?: string;
  credential?: string;
  workspaceId?: string;
}) {
  const [conflicts, setConflicts] = useState<ConflictHistoryEntry[]>([]);
  const [restoredConflicts, setRestoredConflicts] = useState<ReadonlySet<string>>(new Set());
  // The worker's boot-time durability probe (null before it lands, and on
  // the in-process fallback client — that path has its own banner).
  const storageHealth =
    "storageHealth" in client && typeof client.storageHealth === "function"
      ? client.storageHealth()
      : null;
  const [queue, setQueue] = useState<SyncQueueItem[]>([]);
  const [tab, setTab] = useState<"queue" | "conflicts">("queue");
  const [resyncing, setResyncing] = useState(false);
  const [resyncError, setResyncError] = useState<string | null>(null);
  const [rebuildingIndex, setRebuildingIndex] = useState(false);
  const [rebuildError, setRebuildError] = useState<string | null>(null);

  const rebuildServerIndex =
    serverUrl !== undefined && credential !== undefined && workspaceId !== undefined
      ? () => {
          setRebuildingIndex(true);
          setRebuildError(null);
          void rebuildServerProjection(serverUrl, credential, workspaceId)
            .catch((error: unknown) => {
              setRebuildError(error instanceof Error ? error.message : String(error));
            })
            .finally(() => {
              setRebuildingIndex(false);
            });
        }
      : null;

  const refreshActivity = useCallback(() => {
    Promise.resolve(client.conflictHistory())
      .then(setConflicts)
      .catch((error: unknown) => {
        console.error("sync details: conflict history failed:", error);
      });
    Promise.resolve(client.syncQueue())
      .then(setQueue)
      .catch((error: unknown) => {
        console.error("sync details: queue failed:", error);
      });
  }, [client]);

  const version = useClientVersion(client);

  // Load on open, live-refresh on worker notifications, and ride a light
  // interval meanwhile: outbox churn (acks, retry countdowns) notifies no
  // read-cache version, and the queue is exactly the surface that must move.
  useEffect(() => {
    if (!isOpen) return;
    void version;
    refreshActivity();
    const interval = setInterval(refreshActivity, 2000);
    return () => clearInterval(interval);
  }, [isOpen, version, refreshActivity]);

  const resync = () => {
    setResyncing(true);
    setResyncError(null);
    // The full local rebuild: park unsent ops, wipe the derived store,
    // replay the log from seq 0, requeue — the heal for a wedged pull
    // cursor, which a plain push+pull cycle would retry forever.
    client
      .rebuildFromServer()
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

  const activeQueueCount = queue.filter((item) => item.state !== "done").length;
  const queueNeedsAttention = queue.some(
    (item) => item.state === "failed" || item.state === "quarantined",
  );
  // The rebuild's own failure is fresher than the engine's last error.
  const errorText = resyncError ?? snapshot.error;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Sync"
      size="md"
      footer={
        <div className="sync-details__footer">
          {rebuildServerIndex !== null && (
            <Button
              variant="ghost"
              onClick={rebuildServerIndex}
              loading={rebuildingIndex}
              disabled={rebuildingIndex || resyncing}
              title="Drops the server's derived projection; the next read rehydrates it from the log — the remedy for a wedged or poisoned server index (heavy on big logs)"
            >
              {rebuildingIndex ? "Rebuilding…" : "Rebuild server index"}
            </Button>
          )}
          <Button variant="primary" onClick={resync} loading={resyncing} disabled={resyncing}>
            {resyncing ? "Resyncing…" : "Resync now"}
          </Button>
        </div>
      }
    >
      <div className="sync-details">
        <SyncStatusHero snapshot={snapshot} syncProgress={syncProgress} resyncing={resyncing} />

        {serverReadiness !== null && !serverReadiness.ready && (
          <div className="sync-error-panel" role="status">
            <Icon path="mdi-sync" size={0.95} className="sync-error-panel__icon" />
            <span className="sync-error-panel__body">
              <span className="sync-error-panel__message">
                The server's search index is rebuilding — results may be incomplete until it
                finishes{serverReadiness.pending > 0 ? ` (${serverReadiness.pending} operations pending)` : ""}.
              </span>
              <span className="sync-error-panel__hint">
                Rebuild server index forces a fresh rebuild; nothing is lost — the log is the authority.
              </span>
            </span>
          </div>
        )}
        {rebuildError !== null && (
          <div className="sync-error-panel" role="alert">
            <Icon path="mdi-alert-circle-outline" size={0.95} className="sync-error-panel__icon" />
            <span className="sync-error-panel__body">
              <span className="sync-error-panel__message">{rebuildError}</span>
            </span>
          </div>
        )}
        {errorText !== null && (
          <div className="sync-error-panel" role="alert">
            <Icon path="mdi-alert-circle-outline" size={0.95} className="sync-error-panel__icon" />
            <span className="sync-error-panel__body">
              <span className="sync-error-panel__message">{errorText}</span>
              <span className="sync-error-panel__hint">
                Resync rebuilds this device's copy from the server — it fixes most sync problems.
              </span>
            </span>
          </div>
        )}

        {/* Live progress rides directly under the hero it belongs to: the
            catch-up pull's op counts, and the restore-point upload's bytes. */}
        {(snapshot.status === "syncing" && syncProgress !== null && syncProgress.total > 0) ||
        snapshot.snapshotUpload !== null ? (
          <div className="sync-details-progress">
            {snapshot.status === "syncing" && syncProgress !== null && syncProgress.total > 0 && (
              <Progress
                value={syncProgress.applied}
                max={syncProgress.total}
                label={`Receiving · ${syncProgress.applied} of ${syncProgress.total} ops`}
              />
            )}
            {snapshot.snapshotUpload !== null && (
              <Progress
                value={snapshot.snapshotUpload.sentBytes}
                max={snapshot.snapshotUpload.totalBytes}
                label={
                  snapshot.snapshotUpload.phase === "sealing"
                    ? `Preparing restore point (${formatMiB(snapshot.snapshotUpload.totalBytes)})…`
                    : `Uploading restore point · ${formatMiB(snapshot.snapshotUpload.sentBytes)} / ${formatMiB(snapshot.snapshotUpload.totalBytes)}`
                }
              />
            )}
          </div>
        ) : null}

        {/* The deep diagnostics — present for support, de-emphasized so they
            don't compete with the state. */}
        <dl className="sync-details-grid sync-details-tech">
          <div className="sync-details-row">
            <dt>Server seq</dt>
            <dd>{snapshot.cursorSeq}</dd>
          </div>
          <div className="sync-details-row">
            <dt>Restore point</dt>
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
            <dt>Restore point updated</dt>
            <dd>
              {snapshot.lastSnapshotUploadAt === null
                ? "never"
                : formatAge(Date.now() - snapshot.lastSnapshotUploadAt)}
            </dd>
          </div>
          {storageHealth !== null && (
            <div className="sync-details-row">
              <dt>Mode</dt>
              <dd>
                <Badge
                  size="xs"
                  variant={storageHealth.durable ? "neutral" : "warning"}
                  title={
                    storageHealth.durable
                      ? `The device copy lives in OPFS (${storageHealth.backend === "sqlite-wasm-opfs" ? "sqlite-wasm VFS" : "sql.js whole-file"}), verified by a write/read-back probe at boot.`
                      : `The boot probe could not verify durable storage${storageHealth.detail !== undefined ? ` (${storageHealth.detail})` : ""} — changes may not survive a browser restart; sync to the server before closing.`
                  }
                >
                  {storageHealth.durable ? "Local storage" : "Local storage (volatile)"}
                </Badge>
              </dd>
            </div>
          )}
        </dl>

        <Tabs value={tab} onChange={setTab} className="sync-details-tabs">
          <Tabs.List variant="ghost" aria-label="Sync activity">
            <Tabs.Tab value="queue">
              Queue
              {/* Active depth only — done rows are history, not backlog. The
                  badge appears with the first active row (zero is the normal
                  state, not a number worth showing) and warns once anything
                  is failed or quarantined. */}
              {activeQueueCount > 0 && (
                <span className="sync-details-tab-count">
                  <Badge size="xs" variant={queueNeedsAttention ? "warning" : "neutral"}>
                    {activeQueueCount}
                  </Badge>
                </span>
              )}
            </Tabs.Tab>
            {/* Conditional: conflicts are rare, so the tab (and its count
                badge) only exists once the session has seen one — the tab
                appearing IS the alert. Safe against vanishing mid-view: the
                conflict log is append-only within a session. */}
            {conflicts.length > 0 && (
              <Tabs.Tab value="conflicts">
                Conflicts
                <span className="sync-details-tab-count">
                  <Badge size="xs" variant="warning">{conflicts.length}</Badge>
                </span>
              </Tabs.Tab>
            )}
          </Tabs.List>
          <Tabs.Panel value="queue">
            {queue.length === 0 ? (
              <EmptyState
                title="Queue is empty"
                description="Ops this device sends and receives show up here — pending, in flight, and done."
              />
            ) : (
              <ul className="sync-details-queue">
                {queue.map((item) => {
                  const title =
                    item.nodeId !== null
                      ? (titleOf(client, item.nodeId, { read: "fallback", empty: "untitled" }) ??
                        "Untitled")
                      : null;
                  return (
                    <li
                      key={item.id}
                      className={`sync-details-queue-item sync-details-queue-item--${item.state}`}
                    >
                      <span
                        className={`sync-details-queue-dir sync-details-queue-dir--${item.direction}`}
                        title={item.direction === "out" ? "Outgoing (this device → relay)" : "Incoming (relay → this device)"}
                      >
                        <Icon
                          path={item.direction === "out" ? "mdi-arrow-up" : "mdi-arrow-down"}
                          size={0.7}
                        />
                      </span>
                      <span className="sync-details-queue-body">
                        <span className="sync-details-queue-name">{title ?? item.verb}</span>
                        <span className="sync-details-queue-meta">
                          {[
                            title !== null ? item.verb : null,
                            formatAge(Date.now() - item.at),
                            item.attempts > 1 ? `${item.attempts} attempts` : null,
                          ]
                            .filter((part) => part !== null)
                            .join(" · ")}
                        </span>
                        {item.lastError !== null && (
                          <span className="sync-details-queue-error">{item.lastError}</span>
                        )}
                      </span>
                      <span className="sync-details-queue-state">
                        <Badge size="xs" variant={QUEUE_STATE_VARIANTS[item.state]}>
                          {queueStateLabel(item)}
                        </Badge>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </Tabs.Panel>
          {conflicts.length > 0 && (
            <Tabs.Panel value="conflicts">
              <ul className="sync-details-conflicts">
                {conflicts
                  .slice()
                  .reverse()
                  .map((conflict, index) => {
                    const losing = conflict.losingContent;
                    const losingKey = losing?.envelopeId ?? null;
                    return (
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
                        {losing !== undefined && losingKey !== null && (
                          <span className="sync-details-conflict-recovery">
                            <span className="sync-details-conflict-preview">
                              “{excerptOf(losing.contentAst).text || "empty block"}”
                            </span>
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={restoredConflicts.has(losingKey)}
                              onClick={() => {
                                // The losing version re-applies as a plain
                                // object.update with a fresh HLC — a normal
                                // write, no special recovery path.
                                void client.updateObject(conflict.nodeId, { contentAst: losing.contentAst });
                                setRestoredConflicts((prev) => new Set(prev).add(losingKey));
                              }}
                            >
                              {restoredConflicts.has(losingKey) ? "Restored" : "Restore this version"}
                            </Button>
                          </span>
                        )}
                      </li>
                    );
                  })}
              </ul>
            </Tabs.Panel>
          )}
        </Tabs>
      </div>
    </Modal>
  );
}
