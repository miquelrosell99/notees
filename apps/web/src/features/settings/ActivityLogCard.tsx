/**
 * ActivityLogCard — Settings → Sync → Activity log: the durable, per-client
 * sync history. Where the sync details modal's Queue tab is the live session
 * view (it resets on reload), this list is the journal that survives —
 * every completed transfer (pushed out, applied in) and every quarantined
 * op with its terminal error, per workspace, capped FIFO.
 */

import { useCallback, useEffect, useState } from "react";

import { Button } from "../../components/ui/kit/Button.js";
import { Card } from "../../components/ui/kit/Card.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import { titleOf } from "../../ui/dateDisplay.js";
import type { AnyClient } from "../../ui/app/clients.js";
import type { SyncActivityEntry } from "../../core/workspace-client/index.js";

import "./ActivityLogCard.css";

/** Render cap — the journal keeps thousands; the card shows the newest slice. */
const DISPLAY_CAP = 100;

const formatAge = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

const RESULT_META: Record<SyncActivityEntry["result"], { label: string; icon: string; tone: string }> = {
  pushed: { label: "Pushed", icon: "mdi-upload-outline", tone: "neutral" },
  applied: { label: "Applied", icon: "mdi-download-outline", tone: "neutral" },
  quarantined: { label: "Quarantined", icon: "mdi-alert-circle-outline", tone: "warning" },
};

function ActivityRow({ client, entry }: { client: AnyClient; entry: SyncActivityEntry }) {
  const meta = RESULT_META[entry.result];
  const title = entry.nodeId !== null
    ? titleOf(client, entry.nodeId, { read: "fallback", empty: "untitled", flatten: "chrome" })
    : null;
  return (
    <li className="activity-log__row">
      <Icon path={meta.icon} size={0.9} className={`activity-log__icon activity-log__icon--${meta.tone}`} />
      <span className="activity-log__body">
        <span className="activity-log__label">
          {entry.verb}
          {title !== null && <span className="activity-log__node"> · {title}</span>}
        </span>
        {entry.lastError !== null && (
          <span className="activity-log__error">{entry.lastError}</span>
        )}
      </span>
      <span className="activity-log__meta">
        <span className={`activity-log__result activity-log__result--${meta.tone}`}>{meta.label}</span>
        <span className="activity-log__age">{formatAge(Date.now() - entry.at)}</span>
      </span>
    </li>
  );
}

export function ActivityLogCard({ client }: { client: AnyClient }) {
  const [entries, setEntries] = useState<SyncActivityEntry[] | null>(null);
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(() => {
    client
      .syncActivity()
      .then(setEntries)
      .catch(() => setEntries([]));
  }, [client]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const clear = () => {
    if (clearing) return;
    setClearing(true);
    client
      .clearSyncActivity()
      .then(() => refresh())
      .catch(() => {})
      .finally(() => setClearing(false));
  };

  const total = entries?.length ?? 0;

  return (
    <div className="activity-log">
      <p className="settings-section__description">
        Every sync transfer this device has made, kept across restarts. The Sync
        panel&apos;s queue stays the live view; this is the full history.
      </p>
      {entries === null ? (
        <p className="settings-section__description">Loading…</p>
      ) : total === 0 ? (
        <p className="settings-section__description">No sync activity recorded yet.</p>
      ) : (
        <>
          <ul className="activity-log__list">
            {entries.slice(0, DISPLAY_CAP).map((entry) => (
              <ActivityRow key={`${entry.id}:${entry.at}`} client={client} entry={entry} />
            ))}
          </ul>
          {total > DISPLAY_CAP && (
            <p className="activity-log__more">
              Showing the newest {DISPLAY_CAP} of {total} entries.
            </p>
          )}
          <div className="activity-log__footer">
            <Button type="button" variant="ghost" size="sm" loading={clearing} disabled={clearing} onClick={clear}>
              Clear log
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
