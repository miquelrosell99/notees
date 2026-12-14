/**
 * Server projection readiness (the reindex-observability slice): polls the
 * relay's /stats readiness signal so the UI can warn while the server's
 * derived projection rehydrates (mid-rebuild reads silently miss rows —
 * searches look empty when nothing is lost). Polls every 30 s while the
 * server reports not-ready and goes quiet once ready; an owner-initiated
 * rebuild (`rebuild`) restarts the watcher at a 2 s cadence until the
 * server confirms ready again. The poll is advisory and never blocks
 * anything: fetch failures keep the last state.
 */

export type ServerRebuildPhase = "replaying" | "indexing" | "verifying";

export interface ServerReadiness {
  ready: boolean;
  pending: number;
  diverged: boolean;
  phase?: ServerRebuildPhase | null;
  appliedSeq?: number;
  targetSeq?: number;
  startedAt?: number | null;
}

export interface ReadinessProgressValue {
  value: number;
  max: number;
}

const POLL_MS = 30_000;
const REBUILD_POLL_MS = 2_000;

/**
 * Watch the workspace's projection readiness. `onChange` fires on every
 * transition (and with the first settled answer). Returns a stop function.
 */
export function watchServerReadiness(
  serverUrl: string,
  credential: string,
  workspaceId: string,
  onChange: (readiness: ServerReadiness) => void,
  options?: { fast?: boolean },
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const probe = async (): Promise<void> => {
    if (stopped) return;
    try {
      const response = await fetch(
        `${serverUrl.replace(/\/$/, "")}/api/relay/v2/stats?workspaceId=${encodeURIComponent(workspaceId)}`,
        { headers: { "x-api-key": credential } },
      );
      if (!response.ok) return;
      const body = (await response.json()) as {
        projectionReady?: boolean;
        projectionPending?: number;
        projectionDiverged?: boolean;
        projectionPhase?: ServerRebuildPhase | null;
        projectionAppliedSeq?: number;
        projectionTargetSeq?: number;
        projectionStartedAt?: number | null;
      };
      if (typeof body.projectionReady !== "boolean") return; // old server — no signal
      onChange({
        ready: body.projectionReady,
        pending: body.projectionPending ?? 0,
        diverged: body.projectionDiverged === true,
        phase: body.projectionPhase ?? null,
        appliedSeq: body.projectionAppliedSeq ?? 0,
        targetSeq: body.projectionTargetSeq ?? 0,
        startedAt: body.projectionStartedAt ?? null,
      });
      if (body.projectionReady || stopped) return;
    } catch {
      // Server unreachable — the sync layer surfaces that; readiness stays last-known.
    }
    timer = setTimeout(() => void probe(), options?.fast === true ? REBUILD_POLL_MS : POLL_MS);
  };
  void probe();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  };
}

/** The owner-initiated server projection rebuild (POST /workspaces/:id/projection/rebuild). */
export async function rebuildServerProjection(
  serverUrl: string,
  credential: string,
  workspaceId: string,
): Promise<void> {
  const response = await fetch(
    `${serverUrl.replace(/\/$/, "")}/api/workspaces/${encodeURIComponent(workspaceId)}/projection/rebuild`,
    { method: "POST", headers: { authorization: `Bearer ${credential}` } },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Error(body?.error?.message ?? `rebuild refused (HTTP ${response.status})`);
  }
}

// --- React surface -----------------------------------------------------------

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export interface ServerReadinessController {
  readiness: ServerReadiness | null;
  /** True from the rebuild POST until the server confirms ready again. */
  rebuilding: boolean;
  rebuild: () => Promise<void>;
}

const ServerReadinessContext = createContext<ServerReadinessController | null>(null);

/** Watches the workspace's server projection readiness for the subtree (null = unknown/old server). */
export function ServerReadinessProvider({
  serverUrl,
  credential,
  workspaceId,
  children,
}: {
  serverUrl: string;
  credential: string;
  workspaceId: string;
  children: ReactNode;
}) {
  const [readiness, setReadiness] = useState<ServerReadiness | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const rebuildingRef = useRef(false);
  const [cycle, setCycle] = useState(0);
  useEffect(() => {
    if (serverUrl.trim() === "" || credential === "" || workspaceId === "") return;
    return watchServerReadiness(
      serverUrl,
      credential,
      workspaceId,
      (next) => {
        setReadiness(next);
        if (next.ready) {
          rebuildingRef.current = false;
          setRebuilding(false);
        }
      },
      { get fast() { return rebuildingRef.current; } },
    );
  }, [serverUrl, credential, workspaceId, cycle]);

  const rebuild = useCallback(async () => {
    await rebuildServerProjection(serverUrl, credential, workspaceId);
    // The POST drops the projection and returns before the rehydrate starts;
    // restarting the watcher at the 2 s cadence probes immediately instead
    // of waiting out the steady-state interval.
    rebuildingRef.current = true;
    setRebuilding(true);
    setCycle((n) => n + 1);
  }, [serverUrl, credential, workspaceId]);

  return (
    <ServerReadinessContext.Provider value={{ readiness, rebuilding, rebuild }}>
      {children}
    </ServerReadinessContext.Provider>
  );
}

/** The readiness controller (null when no provider is mounted). */
export function useServerReadinessController(): ServerReadinessController | null {
  return useContext(ServerReadinessContext);
}

/** The current server readiness (null = unknown or an old server without the signal). */
export function useServerReadiness(): ServerReadiness | null {
  return useContext(ServerReadinessContext)?.readiness ?? null;
}

/** The determinate fill for the rebuild bar/banner edge (null when the phase has no op count). */
export function readinessProgressValue(readiness: ServerReadiness): ReadinessProgressValue | null {
  const target = readiness.targetSeq ?? 0;
  if (target <= 0) return null;
  const applied = Math.min(Math.max(readiness.appliedSeq ?? 0, 0), target);
  return { value: applied, max: target };
}

function formatPercent(progress: ReadinessProgressValue): number {
  return Math.min(100, Math.round((progress.value / progress.max) * 100));
}

/**
 * The readiness notice as a kit Banner spec — ONE derivation for every
 * surface (the app strip + the Sync details panel), so the copy a user reads
 * never disagrees with itself. Two honest states: a plain REBUILD (the
 * projection rehydrates — transient, live progress) and a DIVERGED index
 * (the derived store failed the audit — the rebuild is the remedy). Seed
 * convergence has no server-side probe (sealed logs are opaque); the client
 * reconcile owns it.
 */
export function readinessBannerSpec(readiness: ServerReadiness): {
  tone: "info" | "warning";
  icon: string;
  progress: boolean;
  progressValue?: ReadinessProgressValue | undefined;
  body: string;
} {
  if (readiness.diverged) {
    return {
      tone: "warning",
      icon: "mdi-alert-outline",
      progress: false,
      body: "Server index needs rebuilding — reads may be incomplete. Rebuild it in Sync details; your log is safe.",
    };
  }
  const progress = readinessProgressValue(readiness);
  const progressValue = progress ?? undefined;
  if (readiness.phase === "indexing") {
    return {
      tone: "info",
      icon: "mdi-sync",
      progress: true,
      progressValue,
      body: "Rebuilding server index · Building search and stats index… — reads may be incomplete.",
    };
  }
  if (readiness.phase === "verifying") {
    return {
      tone: "info",
      icon: "mdi-sync",
      progress: true,
      progressValue,
      body:
        "Rebuilding server index · Verifying index integrity" +
        (progress !== null ? ` · ${formatPercent(progress)}%` : "") +
        " — reads may be incomplete.",
    };
  }
  if (progress !== null) {
    return {
      tone: "info",
      icon: "mdi-sync",
      progress: true,
      progressValue,
      body:
        `Rebuilding server index · ${formatPercent(progress)}% ` +
        `(${progress.value.toLocaleString()} of ${progress.max.toLocaleString()} ops) — reads may be incomplete.`,
    };
  }
  return {
    tone: "info",
    icon: "mdi-sync",
    progress: true,
    body:
      "Server index is rebuilding — reads may be incomplete" +
      (readiness.pending > 0 ? ` (${readiness.pending} operations pending)` : "") +
      ".",
  };
}
