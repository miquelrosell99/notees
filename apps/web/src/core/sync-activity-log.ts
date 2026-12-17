/**
 * sync-activity-log — the durable, per-client, per-workspace sync journal.
 *
 * The sync details modal's Queue tab is a SESSION view (the engine's outbox
 * is memory-only and its done feed resets on reload). This journal is the
 * history that survives: every completed transfer (outgoing pushes,
 * incoming applies) and every quarantined op, newest-first, capped FIFO.
 *
 * Persistence rides a sidecar JSON file next to the workspace's store
 * image through the same OpfsStore seam — deliberately OUTSIDE the derived
 * SQLite store so a rebuild-from-server or snapshot restore never touches
 * it (it is client diagnostics, not a projection of the log). Appends are
 * fire-and-forget but serialized through a promise chain so concurrent
 * writes never interleave; the in-memory copy serves list() between saves.
 */

import type { SyncActivityEntry, SyncActivityLog } from "./workspace-client/types.js";

/** Default retention: the oldest entries drop off the tail past this many. */
export const SYNC_ACTIVITY_CAP = 2000;

/** The storage seam — structurally identical to the worker's OpfsStore. */
export interface ActivityLogStorage {
  loadFile(name: string): Promise<Uint8Array | null>;
  saveFile(name: string, bytes: Uint8Array): Promise<void>;
}

export function createSyncActivityLog(
  storage: ActivityLogStorage,
  fileName: string,
  cap: number = SYNC_ACTIVITY_CAP,
): SyncActivityLog {
  /** Newest-last working copy; null until the first load resolves. */
  let entries: SyncActivityEntry[] | null = null;
  let loading: Promise<void> | null = null;
  let saving: Promise<void> = Promise.resolve();

  const load = (): Promise<void> => {
    loading ??= storage
      .loadFile(fileName)
      .then((bytes) => {
        if (bytes === null) {
          entries = [];
          return;
        }
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
          entries = Array.isArray(parsed)
            ? (parsed as SyncActivityEntry[]).filter(
                (entry) => typeof entry === "object" && entry !== null && "id" in entry,
              )
            : [];
        } catch {
          // A corrupt sidecar reads as empty — diagnostics never block sync.
          entries = [];
        }
      })
      .catch(() => {
        entries = [];
      });
    return loading;
  };

  const persist = (): void => {
    saving = saving.then(async () => {
      if (entries === null) return;
      const bytes = new TextEncoder().encode(JSON.stringify(entries));
      await storage.saveFile(fileName, bytes);
    });
  };

  return {
    append(entry) {
      void load().then(() => {
        entries!.push(entry);
        if (entries!.length > cap) entries!.splice(0, entries!.length - cap);
        persist();
      });
    },
    async list() {
      await load();
      // Newest first — the same presentation order as the modal's queue.
      return entries!.slice().reverse();
    },
    async clear() {
      await load();
      entries! = [];
      persist();
    },
  };
}
