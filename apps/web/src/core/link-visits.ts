/**
 * link-visits — the device-local link-navigation overlay (SCHEMA.md "Link
 * analytics", decided 2026-12-02).
 *
 * Navigation analytics are DEVICE state, never semantic op-log state: this
 * overlay is the only authority for per-link click counts, last-navigation
 * stamps, and the append-only per-visit history. It is never synced, never
 * derived, and never reconstructed by replaying the log — wiping and
 * replaying semantic state neither invents nor destroys visits, and clearing
 * this overlay never alters links or backlinks.
 *
 * Storage: one localStorage entry per workspace,
 * `notees.linkVisits.v1.<workspaceId>`, shaped
 * `{ [linkId]: { count, lastAt, visits } }` where `visits` keeps the most
 * recent VISIT_CAP ISO timestamps (append-only within the cap; `count` keeps
 * counting past it). Payloads are timestamps only — never titles, prose,
 * IPs, or workspace content. Entries live until the user clears site data
 * or `clearLinkVisits` runs (workspace delete / sign-out paths); a linkId
 * whose mention token is deleted simply stops being read — the orphan entry
 * is inert and bounded.
 *
 * Only `linkId`-bearing mentions are recorded; anonymous mentions stay
 * anonymous (no synthetic keys).
 */

const KEY_PREFIX = "notees.linkVisits.v1.";

/** Per-link visit-history retention: the newest 50 timestamps. */
export const VISIT_CAP = 50;

export interface LinkVisitStats {
  count: number;
  lastAt: string;
  visits: readonly string[];
}

type OverlayData = Record<string, { count: number; lastAt: string; visits: string[] }>;

let activeWorkspaceId: string | null = null;
const listeners = new Set<() => void>();

function storageKey(workspaceId: string): string {
  return `${KEY_PREFIX}${workspaceId}`;
}

function readData(workspaceId: string): OverlayData {
  try {
    const raw = localStorage.getItem(storageKey(workspaceId));
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as OverlayData) : {};
  } catch {
    return {};
  }
}

function writeData(workspaceId: string, data: OverlayData): void {
  try {
    localStorage.setItem(storageKey(workspaceId), JSON.stringify(data));
  } catch {
    // Storage unavailable (private mode); analytics just won't persist.
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** Bind the overlay to the active workspace (null = signed out / no workspace). */
export function configureLinkVisits(workspaceId: string | null): void {
  activeWorkspaceId = workspaceId;
  notify();
}

/** Record one navigation on a `linkId`-bearing mention. No-op unconfigured. */
export function recordLinkVisit(linkId: string, at: Date = new Date()): void {
  if (activeWorkspaceId === null || linkId === "") return;
  const data = readData(activeWorkspaceId);
  const iso = at.toISOString();
  const entry = data[linkId] ?? { count: 0, lastAt: iso, visits: [] };
  entry.count += 1;
  entry.lastAt = iso;
  entry.visits = [...entry.visits, iso].slice(-VISIT_CAP);
  data[linkId] = entry;
  writeData(activeWorkspaceId, data);
  notify();
}

/** The local stats for a link, or null when never visited (the empty state). */
export function getLinkVisitStats(linkId: string): LinkVisitStats | null {
  if (activeWorkspaceId === null || linkId === "") return null;
  const entry = readData(activeWorkspaceId)[linkId];
  if (entry === undefined) return null;
  return { count: entry.count, lastAt: entry.lastAt, visits: entry.visits };
}

/** Drop every recorded visit for a workspace (default: the active one). */
export function clearLinkVisits(workspaceId: string | null = activeWorkspaceId): void {
  if (workspaceId === null) return;
  try {
    localStorage.removeItem(storageKey(workspaceId));
  } catch {
    // Storage unavailable; nothing persisted to clear.
  }
  notify();
}

/** React seam: re-render surfaces when the overlay changes. */
export function subscribeLinkVisits(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
