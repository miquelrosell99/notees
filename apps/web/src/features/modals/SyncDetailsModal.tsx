/**
 * SyncDetailsModal — the sync indicator's click target. Leads with the
 * SyncStatusHero (a tonal icon + the plain-language answer to "is my work
 * on the server?"), surfaces the last error as an actionable panel that
 * points at the Resync footer action (the full local rebuild: park unsent
 * ops, wipe the derived store, replay the log from seq 0, requeue), and
 * closes with a tabbed
 * activity section: the Queue (default — one continuous newest-first list
 * of live outbox rows and completed transfers, each direction-flagged with
 * its state pill; a toolbar toggles hiding completed rows and clears the
 * session's completed feed; its tab carries a count badge for
 * the ACTIVE depth — done rows don't count — warning-variant once anything
 * is failed or quarantined, absent at zero) and Conflicts — a CONDITIONAL
 * tab that only exists once the session has seen a semantic conflict (the
 * tab appearing is the alert; the log is append-only in-session, so it
 * never vanishes mid-view). Composes the ui primitives; live-refreshes on worker notifications AND a
 * light interval while open (outbox state churn — acks, retries — notifies
 * no read-cache version). The status snapshot arrives from the App layer
 * (it already polls on a cadence and on every notification).
 *
 * The Queue tab's list is built for a burst: each row carries the per-op
 * detail line (which property / class / destination — queue-detail's read
 * over the envelope payload), identical active ops collapse into one row
 * with a count + an expand chevron, a repeated-failure counter turns
 * warning at the third attempt, an error shared by 2+ rows hoists into one
 * panel instead of repeating per row, a row's hover-reveal arrow opens
 * the node (the workspace-manager card idiom), and expanded members +
 * failed/quarantined rows carry a copy-op-id ghost action.
 */

import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";

import { Banner } from "../../components/ui/kit/Banner.js";

import type {
  ConflictHistoryEntry,
  SyncQueueItem,
  SyncStatusSnapshot,
} from "@/core/workspace-client/index.js";
import { excerptOf } from "@notees/domain";
import {
  readinessBannerSpec,
  readinessProgressValue,
  type ServerReadiness,
} from "@/core/server-readiness.js";
import { queueRowTitleFor } from "../../core/queue-detail.js";
import { Badge } from "../../components/ui/kit/Badge.js";
import { Button } from "../../components/ui/kit/Button.js";
import { Chip } from "../../components/ui/kit/Chip.js";
import { EmptyState } from "../../components/ui/kit/EmptyState.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import { Progress } from "../../components/ui/kit/Progress.js";
import { Spinner } from "../../components/ui/kit/Spinner.js";
import { Tabs } from "../../components/ui/kit/Tabs.js";
import { Tooltip } from "../../components/ui/kit/Tooltip.js";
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

/** Elapsed duration for a running server-index rebuild. */
const formatElapsed = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s elapsed`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s elapsed`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min elapsed`;
};

/** Live server-index rebuild bar: replay op counts, then the stats/search tail and drift audit. */
function ServerRebuildProgress({ readiness }: { readiness: ServerReadiness }) {
  const progress = readinessProgressValue(readiness);
  const label =
    readiness.phase === "indexing"
      ? "Rebuilding server index · Building search and stats index…"
      : readiness.phase === "verifying"
        ? progress !== null
          ? `Verifying server index · ${Math.round((progress.value / progress.max) * 100)}% · ${progress.value.toLocaleString()} of ${progress.max.toLocaleString()} ops`
          : "Verifying server index…"
        : progress !== null
          ? `Rebuilding server index · ${Math.round((progress.value / progress.max) * 100)}% · ${progress.value.toLocaleString()} of ${progress.max.toLocaleString()} ops`
          : "Rebuilding server index…";
  return (
    <div className="sync-details-rebuild">
      <Progress value={progress?.value ?? 1} max={progress?.max ?? 1} label={label} />
      {readiness.startedAt != null && (
        <span className="sync-details-rebuild__elapsed">
          {formatElapsed(Date.now() - readiness.startedAt)}
        </span>
      )}
    </div>
  );
}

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

/**
 * The attempt count turns warning at this floor — an op the server hasn't
 * accepted after repeated tries is a failing op, and it must not sit beside
 * a green "Pushing…" chip looking healthy.
 */
const ATTEMPTS_WARN_THRESHOLD = 3;

/**
 * Active rows with the same (node, op, detail, state) — an op storm (or a
 * retrying cluster) collapses to ONE row with a count + an expand chevron
 * instead of N indistinguishable rows. JSON-serialized key: detail text may
 * carry any character, so a joined-string key could collide.
 */
interface QueueGroup {
  key: string;
  items: SyncQueueItem[];
}

function groupQueueItems(items: SyncQueueItem[]): QueueGroup[] {
  const byKey = new Map<string, SyncQueueItem[]>();
  for (const item of items) {
    const key = JSON.stringify([item.nodeId, item.opType, item.detail, item.state, item.direction]);
    const bucket = byKey.get(key);
    if (bucket === undefined) byKey.set(key, [item]);
    else bucket.push(item);
  }
  return [...byKey].map(([key, bucket]) => ({ key, items: bucket }));
}

/** The header row of a group: first member, with the freshest age and the
 *  worst attempt count across the group (what the collapsed row must say). */
function groupHeaderItem(items: SyncQueueItem[]): SyncQueueItem {
  return {
    ...items[0]!,
    at: Math.max(...items.map((item) => item.at)),
    attempts: Math.max(...items.map((item) => item.attempts)),
    lastError: items.map((item) => item.lastError).find((error) => error !== null) ?? null,
  };
}

/** The meta line's attempt counter — warning-tinted past the retry floor. */
function AttemptsSegment({ attempts }: { attempts: number }) {
  const text = <span>{attempts} attempts</span>;
  if (attempts < ATTEMPTS_WARN_THRESHOLD) return text;
  return (
    <Tooltip content="The server hasn't accepted this op after repeated tries — it retries automatically. Resync rebuilds if it stays stuck.">
      <span className="sync-details-queue-attempts--warning">{attempts} attempts</span>
    </Tooltip>
  );
}

/** Support-diagnosis ghost action on expanded group members and failed/quarantined rows. */
function CopyOpIdButton({ opId }: { opId: string }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copyState === "idle") return;
    const timer = setTimeout(() => setCopyState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [copyState]);
  const label =
    copyState === "copied" ? "Op id copied" : copyState === "failed" ? "Copy failed" : "Copy op id";
  return (
    <Button
      size="xs"
      variant="ghost"
      icon={
        copyState === "copied"
          ? "mdi mdi-check"
          : copyState === "failed"
            ? "mdi mdi-alert-circle-outline"
            : "mdi mdi-content-copy"
      }
      aria-label={label}
      title={label}
      className="sync-details-queue-copy"
      onClick={() => {
        const clipboard = navigator.clipboard;
        if (clipboard === undefined) {
          setCopyState("failed");
          return;
        }
        clipboard.writeText(opId).then(
          () => setCopyState("copied"),
          () => setCopyState("failed"),
        );
      }}
    />
  );
}

interface QueueRowProps {
  item: SyncQueueItem;
  /** The resolved row headline — null when the op names no node / the row is gone. */
  title: string | null;
  /** True when the headline already names the gesture (class-schema ops), so the meta line skips the verb. */
  titleStatesAction?: boolean | undefined;
  /** Group header: member count (>1) + the expand chevron's state. */
  groupCount?: number | undefined;
  expanded?: boolean | undefined;
  onToggleGroup?: (() => void) | undefined;
  /** Member of an error shared by 2+ active rows — the row stays quiet, the
   *  shared panel above the list names the error + the count. */
  errorShared?: boolean | undefined;
  /** A child row of an expanded group: name/direction/state live on the header. */
  child?: boolean | undefined;
  onOpenNode?: ((nodeId: string) => void) | undefined;
  onClose?: (() => void) | undefined;
}

/** One queue row: direction disc | name + meta (+ error) | trailing cluster. */
function QueueRow({
  item,
  title,
  titleStatesAction = false,
  groupCount,
  expanded = false,
  onToggleGroup,
  errorShared = false,
  child = false,
  onOpenNode,
  onClose,
}: QueueRowProps) {
  const [detailExpanded, setDetailExpanded] = useState(false);
  const change = item.change ?? null;
  const detailSegment =
    change !== null
      ? change.unchanged
        ? `${change.label} → “${change.after}” (unchanged)`
        : change.before !== null && change.after !== null
          ? `${change.label}: “${change.before}” → “${change.after}”`
          : item.detail
      : item.detail;
  const segments: ReactNode[] = [];
  if (!child) {
    if (title !== null && !titleStatesAction) segments.push(item.verb);
    if (detailSegment !== null) segments.push(detailSegment);
  }
  segments.push(formatAge(Date.now() - item.at));
  if (item.attempts > 1) segments.push(<AttemptsSegment key="attempts" attempts={item.attempts} />);
  const openable = onOpenNode !== undefined && item.nodeId !== null && title !== null;
  return (
    <li
      className={[
        `sync-details-queue-item sync-details-queue-item--${item.state}`,
        child ? "sync-details-queue-item--child" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {!child && (
        <span
          className={`sync-details-queue-dir sync-details-queue-dir--${item.direction}`}
          title={item.direction === "out" ? "Outgoing (this device → relay)" : "Incoming (relay → this device)"}
        >
          <Icon
            path={item.direction === "out" ? "mdi-arrow-up" : "mdi-arrow-down"}
            size={0.7}
          />
        </span>
      )}
      <span className="sync-details-queue-body">
        {!child && (
          <span className="sync-details-queue-name">
            {title ?? item.verb}
            {groupCount !== undefined && groupCount > 1 && (
              <Badge
                size="xs"
                className="sync-details-queue-count"
                title={`${groupCount} identical ops — expand the chevron to see them individually`}
              >
                × {groupCount}
              </Badge>
            )}
          </span>
        )}
        <span className="sync-details-queue-meta">
          {segments.map((part, index) => (
            <Fragment key={index}>
              {index > 0 && <span aria-hidden="true"> · </span>}
              <span className="sync-details-queue-meta__part">{part}</span>
            </Fragment>
          ))}
        </span>
        {!errorShared && item.lastError !== null && (
          <span className="sync-details-queue-error">{item.lastError}</span>
        )}
        {detailExpanded && change !== null && (
          <span className="sync-details-queue-change">
            <span className="sync-details-queue-change__row">
              <span className="sync-details-queue-change__label">Previous</span>
              <span>{change.before ?? "(unset)"}</span>
            </span>
            <span className="sync-details-queue-change__row">
              <span className="sync-details-queue-change__label">New</span>
              <span>{change.after ?? "(cleared)"}</span>
            </span>
            <span className="sync-details-queue-change__meta">
              {new Date(item.at).toLocaleString()} · {item.opType}
            </span>
          </span>
        )}
      </span>
      <span className="sync-details-queue-trailing">
        {!child && change !== null && (
          <Button
            size="xs"
            variant="ghost"
            icon="mdi mdi-chevron-down"
            aria-expanded={detailExpanded}
            aria-label={detailExpanded ? "Hide change details" : "Show change details"}
            className={`sync-details-queue-chevron${detailExpanded ? " is-expanded" : ""}`}
            onClick={() => setDetailExpanded((open) => !open)}
          />
        )}
        {groupCount !== undefined && groupCount > 1 && (
          <Button
            size="xs"
            variant="ghost"
            icon="mdi mdi-chevron-down"
            aria-expanded={expanded}
            aria-label={expanded ? "Hide individual ops" : `Show ${groupCount} individual ops`}
            className={`sync-details-queue-chevron${expanded ? " is-expanded" : ""}`}
            onClick={onToggleGroup}
          />
        )}
        {!child && openable && (
          <Button
            size="xs"
            variant="ghost"
            icon="mdi mdi-arrow-right"
            aria-label={`Open ${title}`}
            title={`Open ${title}`}
            className="sync-details-queue-open"
            onClick={() => {
              onOpenNode!(item.nodeId!);
              onClose?.();
            }}
          />
        )}
        {(child || item.state === "failed" || item.state === "quarantined") && (
          <CopyOpIdButton opId={item.id} />
        )}
        {!child && (
          <span className="sync-details-queue-state">
            <Badge size="xs" variant={QUEUE_STATE_VARIANTS[item.state]}>
              {queueStateLabel(item)}
            </Badge>
          </span>
        )}
      </span>
    </li>
  );
}

export function SyncDetailsModal({
  client,
  snapshot,
  syncProgress = null,
  isOpen,
  onClose,
  serverReadiness = null,
  serverRebuild = null,
  onOpenNode,
}: {
  client: AnyClient;
  snapshot: SyncStatusSnapshot;
  /** Live pull progress — the Queue tab's "Receiving" header while a catch-up runs. */
  syncProgress?: { applied: number; total: number } | null;
  isOpen: boolean;
  onClose: () => void;
  /** Server projection readiness (the reindex-observability slice) — null = unknown. */
  serverReadiness?: ServerReadiness | null;
  /** The owner-initiated server rebuild action (absent = action hidden). */
  serverRebuild?: { rebuilding: boolean; run: () => Promise<void> } | null;
  /** Open a queue row's node in the app (the hover-reveal arrow); the modal closes. */
  onOpenNode?: ((nodeId: string) => void) | undefined;
}) {
  const [conflicts, setConflicts] = useState<ConflictHistoryEntry[]>([]);
  const [restoredConflicts, setRestoredConflicts] = useState<ReadonlySet<string>>(new Set());
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  // The worker's boot-time durability probe (null before it lands, and on
  // the in-process fallback client — that path has its own banner).
  const storageHealth =
    "storageHealth" in client && typeof client.storageHealth === "function"
      ? client.storageHealth()
      : null;
  const [queue, setQueue] = useState<SyncQueueItem[]>([]);
  const [queueLoaded, setQueueLoaded] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [hideCompleted, setHideCompleted] = useState(false);
  const [clearingCompleted, setClearingCompleted] = useState(false);
  const [clearCompletedError, setClearCompletedError] = useState<string | null>(null);
  const [tab, setTab] = useState<"queue" | "conflicts" | "quarantine">("queue");
  const [resyncing, setResyncing] = useState(false);
  const [resyncError, setResyncError] = useState<string | null>(null);
  const [rebuildingIndex, setRebuildingIndex] = useState(false);
  const [rebuildError, setRebuildError] = useState<string | null>(null);
  // Covers the POST round-trip + the first fast poll before the controller's
  // `rebuilding` flag lands; the controller clears it once /stats says ready.
  const rebuildInFlight = rebuildingIndex || (serverRebuild?.rebuilding ?? false);

  const rebuildServerIndex =
    serverRebuild !== null
      ? () => {
          setRebuildingIndex(true);
          setRebuildError(null);
          void serverRebuild
            .run()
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
      .then((items) => {
        setQueue(items);
        setQueueError(null);
      })
      .catch((error: unknown) => {
        setQueueError(error instanceof Error ? error.message : String(error));
        console.error("sync details: queue failed:", error);
      })
      .finally(() => {
        setQueueLoaded(true);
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
  // The Quarantine tab's model: terminal outbox rows (the retry schedule is
  // exhausted — 5s, 15s, 1m, 5m, 30m). They stay safe in the local outbox;
  // the tab names each op's error and offers the requeue gesture.
  const quarantinedItems = queue.filter((item) => item.state === "quarantined");
  const [retryingQuarantined, setRetryingQuarantined] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retryQuarantined = (): void => {
    if (retryingQuarantined) return;
    setRetryingQuarantined(true);
    setRetryError(null);
    void client
      .requeueQuarantined()
      .catch((error: unknown) => {
        setRetryError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        setRetryingQuarantined(false);
        refreshActivity();
      });
  };
  // The rebuild's own failure is fresher than the engine's last error.
  const errorText = resyncError ?? snapshot.error;

  // The Queue tab's list model: active rows grouped (op storms collapse),
  // the done feed kept row-per-row (history is not summarized away), merged
  // into one newest-first list, and errors shared by 2+ active rows hoisted
  // into one panel above the list.
  const renderRow = (
    item: SyncQueueItem,
    extra?: Partial<Pick<QueueRowProps, "groupCount" | "expanded" | "onToggleGroup" | "errorShared" | "child">>,
  ) => {
    const heading = queueRowTitleFor(
      item,
      // Chrome flatten resolves bare node links/mentions (a block whose only
      // content is a mention has no plain-text excerpt without it).
      (id) => titleOf(client, id, { read: "fallback", empty: "untitled", flatten: "chrome" }),
      (id) => client.getNode(id)?.isClass === true,
    );
    return (
      <QueueRow
        item={item}
        title={heading.text}
        titleStatesAction={heading.statesAction}
        onOpenNode={onOpenNode}
        onClose={onClose}
        {...extra}
      />
    );
  };
  const activeItems = queue.filter((item) => item.state !== "done");
  const doneItems = queue.filter((item) => item.state === "done");
  const clearCompleted = (): void => {
    if (clearingCompleted || doneItems.length === 0) return;
    setClearingCompleted(true);
    setClearCompletedError(null);
    Promise.resolve(client.clearCompletedSyncQueue())
      .then(() => refreshActivity())
      .catch((error: unknown) => {
        setClearCompletedError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        setClearingCompleted(false);
      });
  };
  const queueEntries = [
    ...groupQueueItems(activeItems).map((group) => ({
      key: group.items.length === 1 ? group.items[0]!.id : group.key,
      item: group.items.length === 1 ? group.items[0]! : groupHeaderItem(group.items),
      group: group.items.length > 1 ? group : null,
    })),
    ...doneItems.map((item) => ({ key: item.id, item, group: null })),
  ].sort((a, b) => b.item.at - a.item.at);
  const visibleEntries = hideCompleted
    ? queueEntries.filter((entry) => entry.item.state !== "done")
    : queueEntries;
  const sharedErrors: Array<{ error: string; count: number }> = [];
  const sharedErrorIds = new Set<string>();
  {
    const byError = new Map<string, SyncQueueItem[]>();
    for (const item of activeItems) {
      if (item.lastError === null) continue;
      const bucket = byError.get(item.lastError) ?? [];
      bucket.push(item);
      byError.set(item.lastError, bucket);
    }
    for (const [error, items] of byError) {
      if (items.length < 2) continue;
      sharedErrors.push({ error, count: items.length });
      for (const item of items) sharedErrorIds.add(item.id);
    }
  }
  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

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

        {(() => {
          const effectiveReadiness =
            rebuildInFlight && (serverReadiness?.ready ?? true)
              ? {
                  ready: false as const,
                  pending: serverReadiness?.pending ?? 0,
                  diverged: false,
                }
              : serverReadiness;
          return effectiveReadiness !== null && !effectiveReadiness.ready ? (
            <>
              {(() => {
                const spec = readinessBannerSpec(effectiveReadiness);
                return (
                  <Banner
                    tone={spec.tone}
                    icon={spec.icon}
                    progress={spec.progress}
                    progressValue={spec.progressValue}
                    className="sync-details__readiness-banner"
                  >
                    {spec.body}
                  </Banner>
                );
              })()}
              {!effectiveReadiness.diverged && (
                <ServerRebuildProgress readiness={effectiveReadiness} />
              )}
            </>
          ) : null;
        })()}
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
            {/* Always visible: quarantined ops persist across sessions (the
                terminal outbox state), so unlike conflicts the tab is a
                permanent surface — the badge only appears with rows, and warns. */}
            <Tabs.Tab value="quarantine">
              Quarantine
              {quarantinedItems.length > 0 && (
                <span className="sync-details-tab-count">
                  <Badge size="xs" variant="warning">{quarantinedItems.length}</Badge>
                </span>
              )}
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="queue">
            {queue.length === 0 ? (
              queueError !== null ? (
                <EmptyState
                  title="Queue couldn't load"
                  description={queueError}
                  actionLabel="Try again"
                  onAction={refreshActivity}
                />
              ) : !queueLoaded ? (
                <EmptyState
                  icon={<Spinner size="lg" />}
                  title="Loading queue…"
                  description="Reading pending and recent sync operations…"
                />
              ) : (
                <EmptyState
                  title="Queue is empty"
                  description="Ops this device sends and receives show up here — pending, in flight, and done."
                />
              )
            ) : (
              <div className="sync-details-queue-panel">
                <div className="sync-details-queue-toolbar">
                  <Chip
                    icon={hideCompleted ? "mdi-eye-off-outline" : "mdi-eye-outline"}
                    active={hideCompleted}
                    onClick={() => setHideCompleted((hidden) => !hidden)}
                  >
                    Hide completed
                  </Chip>
                  <Button
                    variant="ghost"
                    size="xs"
                    icon="mdi-delete-sweep-outline"
                    disabled={doneItems.length === 0 || clearingCompleted}
                    onClick={clearCompleted}
                  >
                    {clearingCompleted ? "Clearing…" : "Clear completed"}
                  </Button>
                </div>
                {clearCompletedError !== null && (
                  <p className="sync-details-queue-clear-error" role="alert">
                    {clearCompletedError}
                  </p>
                )}
                {/* One panel per error shared by 2+ active rows — a retry
                    storm names its error ONCE, with the count, instead of
                    repeating the line under every row. */}
                {sharedErrors.map(({ error, count }) => (
                  <div className="sync-queue-shared-error" role="alert" key={error}>
                    <Icon path="mdi-alert-circle-outline" size={0.9} className="sync-queue-shared-error__icon" />
                    <span className="sync-queue-shared-error__body">
                      {count} queued ops hit the same error: {error}
                    </span>
                  </div>
                ))}
                {visibleEntries.length === 0 ? (
                  <EmptyState
                    title="Completed ops are hidden"
                    description="Every op in this session's queue has completed."
                    actionLabel="Show completed"
                    onAction={() => setHideCompleted(false)}
                  />
                ) : (
                  <ul className="sync-details-queue">
                    {visibleEntries.map(({ key, item, group }) =>
                      group === null ? (
                        <Fragment key={key}>
                          {renderRow(item, {
                            errorShared:
                              item.state !== "done" && sharedErrorIds.has(item.id),
                          })}
                        </Fragment>
                      ) : (
                        <Fragment key={key}>
                          {renderRow(item, {
                            groupCount: group.items.length,
                            expanded: expandedGroups.has(group.key),
                            onToggleGroup: () => toggleGroup(group.key),
                            errorShared: group.items.some((member) => sharedErrorIds.has(member.id)),
                          })}
                          {expandedGroups.has(group.key) &&
                            group.items.map((member) => (
                              <Fragment key={member.id}>
                                {renderRow(member, {
                                  child: true,
                                  errorShared: sharedErrorIds.has(member.id),
                                })}
                              </Fragment>
                            ))}
                        </Fragment>
                      ),
                    )}
                  </ul>
                )}
              </div>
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
                          {titleOf(client, conflict.nodeId, { read: "fallback", empty: "untitled", flatten: "chrome" }) ?? "Untitled"}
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
          <Tabs.Panel value="quarantine">
            {quarantinedItems.length === 0 ? (
              <EmptyState
                title="Nothing quarantined"
                description="Writes that keep failing after every automatic retry land here — safe on this device, held until they can send."
              />
            ) : (
              <div className="sync-details-quarantine">
                <p className="sync-details-quarantine__guidance" role="status">
                  These writes exhausted the automatic retry schedule (5 s → 30 m). They stay
                  safe in this device's outbox — nothing is lost. When the cause is fixed
                  (server back, the reference repair landed), retry them:
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={retryQuarantined}
                  loading={retryingQuarantined}
                  disabled={retryingQuarantined}
                >
                  Retry all
                </Button>
                {retryError !== null && (
                  <p className="sync-details-quarantine__error" role="alert">{retryError}</p>
                )}
                <ul className="sync-details-queue">
                  {quarantinedItems.map((item) => (
                    <Fragment key={item.id}>{renderRow(item)}</Fragment>
                  ))}
                </ul>
              </div>
            )}
          </Tabs.Panel>
        </Tabs>
      </div>
    </Modal>
  );
}
