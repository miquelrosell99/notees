/**
 * Server projection readiness (the reindex-observability slice): polls the
 * relay's /stats readiness signal so the UI can warn while the server's
 * derived projection rehydrates (mid-rebuild reads silently miss rows —
 * searches look empty when nothing is lost). Polls only while NOT ready
 * (every 30 s, the window is minutes); goes quiet once ready. The poll is
 * advisory and never blocks anything: fetch failures keep the last state.
 */

export interface ServerReadiness {
  ready: boolean;
  pending: number;
  diverged: boolean;
  /** The seed-parity probe (GET /stats seedsConverged): false = the log lacks
   *  seed envelopes; null = unknown (an old server, or the handle has not
   *  hydrated yet). */
  seedsConverged: boolean | null;
}

const POLL_MS = 30_000;

/**
 * Watch the workspace's projection readiness. `onChange` fires on every
 * transition (and with the first settled answer). Returns a stop function.
 */
export function watchServerReadiness(
  serverUrl: string,
  credential: string,
  workspaceId: string,
  onChange: (readiness: ServerReadiness) => void,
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
        seedsConverged?: boolean | null;
      };
      if (typeof body.projectionReady !== "boolean") return; // old server — no signal
      onChange({
        ready: body.projectionReady,
        pending: body.projectionPending ?? 0,
        diverged: body.projectionDiverged === true,
        seedsConverged: typeof body.seedsConverged === "boolean" ? body.seedsConverged : null,
      });
      if (body.projectionReady || stopped) return;
    } catch {
      // Server unreachable — the sync layer surfaces that; readiness stays last-known.
    }
    timer = setTimeout(() => void probe(), POLL_MS);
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

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const ServerReadinessContext = createContext<ServerReadiness | null>(null);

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
  useEffect(() => {
    if (serverUrl.trim() === "" || credential === "" || workspaceId === "") return;
    return watchServerReadiness(serverUrl, credential, workspaceId, setReadiness);
  }, [serverUrl, credential, workspaceId]);
  return (
    <ServerReadinessContext.Provider value={readiness}>{children}</ServerReadinessContext.Provider>
  );
}

/** The current server readiness (null = unknown or an old server without the signal). */
export function useServerReadiness(): ServerReadiness | null {
  return useContext(ServerReadinessContext);
}

/**
 * The readiness notice as a kit Banner spec — ONE derivation for every
 * surface (the app strip + the Sync details panel), so the copy a user reads
 * never disagrees with itself. Three honest states: a plain REBUILD (the
 * projection rehydrates — transient, progress line), a DIVERGED index (the
 * derived store failed the audit — the rebuild is the remedy), and SEED-
 * INCOMPLETE (the log itself lacks seed envelopes — no rebuild can heal it;
 * the heal is the seed sweep / a keyed client opening the workspace).
 */
export function readinessBannerSpec(readiness: ServerReadiness): {
  tone: "info" | "warning";
  icon: string;
  progress: boolean;
  body: string;
} {
  if (readiness.diverged && readiness.seedsConverged === false) {
    return {
      tone: "warning",
      icon: "mdi-database-sync-outline",
      progress: false,
      body:
        "The server's index is missing seed data — a rebuild cannot heal it. " +
        "It heals when a client holding the workspace key opens it (the seed sweep re-authors the missing envelopes).",
    };
  }
  if (readiness.diverged) {
    return {
      tone: "warning",
      icon: "mdi-alert-outline",
      progress: false,
      body:
        "The server's index diverged from the log — reads may be incomplete. " +
        "Rebuild server index (Sync details) is the remedy; nothing is lost — the log is the authority.",
    };
  }
  return {
    tone: "info",
    icon: "mdi-sync",
    progress: true,
    body:
      "The server is rebuilding its search index — results may be incomplete until it finishes" +
      (readiness.pending > 0 ? ` (${readiness.pending} operations pending)` : "") +
      ".",
  };
}
