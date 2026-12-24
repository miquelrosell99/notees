/**
 * SyncStatusHero — the sync modal's headline: a tonal status icon plus a
 * plain-language answer to "is my work on the server?" derived from the
 * engine snapshot. One hero, five states — rebuilding (the modal's own
 * resync running), error, syncing, backlog, up to date — so the diagnosis
 * never requires reading the diagnostics table.
 */

import type { SyncStatusSnapshot } from "@/core/workspace-client/index.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';

import "./SyncStatusHero.css";

interface HeroState {
  icon: string;
  /** Tonal container family for the icon disc. */
  tone: "primary" | "warning" | "error";
  headline: string;
  sub: string;
  spinning: boolean;
}

function heroStateOf(
  snapshot: SyncStatusSnapshot,
  syncProgress: { applied: number; total: number } | null,
  resyncing: boolean,
): HeroState {
  const live = snapshot.realtime ? "live updates on" : "live updates off";
  if (resyncing) {
    return {
      icon: "mdi-update",
      tone: "primary",
      headline: "Rebuilding this device's copy…",
      sub: "Unsent changes are parked — they re-send when the rebuild lands.",
      spinning: true,
    };
  }
  if (snapshot.status === "error") {
    return {
      icon: "mdi-cloud-alert",
      tone: "error",
      headline: "Sync needs attention",
      sub: "Your work is safe on this device — it sends once sync recovers.",
      spinning: false,
    };
  }
  if (snapshot.status === "syncing") {
    return {
      icon: "mdi-sync",
      tone: "primary",
      headline: "Syncing…",
      sub:
        syncProgress !== null && syncProgress.total > 0
          ? `Receiving ${syncProgress.applied.toLocaleString()} of ${syncProgress.total.toLocaleString()} ops`
          : "Talking to the relay…",
      spinning: true,
    };
  }
  if (snapshot.projectionHealth === "quarantined") {
    return {
      icon: "mdi-cloud-alert",
      tone: "warning",
      headline: "Some remote changes could not be applied",
      sub: [
        `${snapshot.remoteQuarantined.toLocaleString()} remote operation(s) set aside — local edits on other items still work`,
        live,
      ].join(" · "),
      spinning: false,
    };
  }
  if (snapshot.projectionHealth === "restoring" || snapshot.projectionHealth === "behind") {
    return {
      icon: "mdi-sync",
      tone: "primary",
      headline: snapshot.projectionHealth === "restoring" ? "Restoring local copy…" : "Catching up local copy…",
      sub:
        snapshot.remotePendingDependencies > 0
          ? `${snapshot.remotePendingDependencies} remote operation(s) waiting on earlier data`
          : "Local copy is still catching up to the relay head",
      spinning: true,
    };
  }
  const held =
    snapshot.quarantined > 0 || snapshot.parked > 0
      ? `${[
          snapshot.quarantined > 0 ? `${snapshot.quarantined} quarantined` : null,
          snapshot.parked > 0 ? `${snapshot.parked} parked` : null,
        ]
          .filter((part) => part !== null)
          .join(" · ")} — held for review`
      : null;
  if (snapshot.pending > 0 || snapshot.failed > 0) {
    return {
      icon: "mdi-cloud-upload",
      tone: snapshot.failed > 0 ? "warning" : "primary",
      headline: `${snapshot.pending + snapshot.failed} ${
        snapshot.pending + snapshot.failed === 1 ? "change" : "changes"
      } waiting to send`,
      sub:
        [
          snapshot.failed > 0 ? `${snapshot.failed} failed — retrying automatically` : "Sends automatically in the background",
          held,
        ]
          .filter((part) => part !== null)
          .join(" · "),
      spinning: false,
    };
  }
  return {
    icon: "mdi-cloud-check",
    tone: "primary",
    headline: "Up to date",
    sub: ["Everything on this device is on the server", live, held]
      .filter((part) => part !== null)
      .join(" · "),
    spinning: false,
  };
}

export function SyncStatusHero({
  snapshot,
  syncProgress,
  resyncing,
}: {
  snapshot: SyncStatusSnapshot;
  syncProgress: { applied: number; total: number } | null;
  resyncing: boolean;
}) {
  const state = heroStateOf(snapshot, syncProgress, resyncing);
  return (
    <div className={`sync-hero sync-hero--${state.tone}`}>
      <span className="sync-hero__disc" aria-hidden="true">
        <Icon
          path={state.icon}
          size={1.1}
          className={state.spinning ? "sync-hero__icon sync-hero__icon--spinning" : "sync-hero__icon"}
        />
      </span>
      <span className="sync-hero__text">
        <span className="sync-hero__headline">{state.headline}</span>
        <span className="sync-hero__sub">{state.sub}</span>
      </span>
    </div>
  );
}
