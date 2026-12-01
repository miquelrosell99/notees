/**
 * Engine watermark persistence in the store's app_meta table.
 *
 * The server seq cursor, received-HLC watermark, and server restoreEpoch live
 * here — NOT in sync_state.cursor_seq, which store.applyMany repurposes as the
 * local apply watermark (MAX+1 per applied envelope). app_meta is device-local
 * bookkeeping; snapshot restores may carry a foreign copy, which the engine
 * overwrites on the next persist (a crash before that only re-fetches overlap
 * the id dedupe already handles).
 */

import type { Hlc } from "@notees/protocol";
import type { Store } from "@notees/store";

export interface PersistedSyncState {
  cursorSeq: number;
  receivedHlc: Hlc;
  restoreEpoch: number;
  /**
   * The lowest server seq skipped while locked (a realtime `$e` frame with no
   * crypto provider). Non-null ⇒ the durable cursor was advanced past sealed
   * frames this session could not read; installing a key rewinds the cursor
   * to re-fetch them. Null/absent = nothing skipped.
   */
  firstSkippedSeq?: number | null;
  /**
   * The receivedHlc watermark at the last snapshot this device uploaded to
   * the relay. Persisted so a short-lived client (CLI-style — a fresh engine
   * every invocation) does not re-upload the whole projection after every
   * restart whenever the relay's checkpoint carries a lower hlc than this
   * device's watermark (a lagging device's compaction/upload, a backup
   * restore): within one session uploadedSnapshotHlc already gates the
   * re-upload, and restarts must not weaken that. Null/absent = nothing
   * uploaded yet this epoch (an epoch bump resets it).
   */
  uploadedSnapshotHlc?: Hlc | null;
  /**
   * Wall-clock ms (engine clock) of the last successful snapshot upload — the
   * durable anchor of the min-interval upload throttle. Null/absent = nothing
   * uploaded yet this epoch (an epoch bump resets it, same as
   * uploadedSnapshotHlc: the wiped relay needs the re-upload promptly).
   */
  lastSnapshotUploadAt?: number | null;
  /**
   * The server seq up to which the store's CONTENT is verified by local apply.
   * Advanced by the seq catch-up as pages apply; reset to 0 by an epoch wipe
   * and by every snapshot restore (a restored image is upstream trust — its
   * bytes may lag the watermark it claims). The snapshot-upload gate:
   * uploading requires verifiedSeq >= cursorSeq, so a device that restored a
   * lagging checkpoint can never re-upload the stale bytes under a fresh id
   * (the 2026-11-24 poisoned-checkpoint lineage). Absent = unverified.
   */
  verifiedSeq?: number;
  /**
   * A verified rebuild (the self-heal full replay) is in progress: the store
   * was reset and is re-verifying by replaying the log from seq 0. While set,
   * pulls must IGNORE the server snapshot — restoring it would discard the
   * partial replay and re-pin verifiedSeq at 0, so a crash mid-heal would
   * never complete. Cleared when verifiedSeq catches cursorSeq (the heal is
   * done and the upload gate is open) or on an epoch change (that replay is
   * itself contiguous from 0). Absent = no rebuild in flight.
   */
  rebuildPending?: boolean;
}

export class SyncMeta {
  constructor(
    private readonly store: Store,
    private readonly key: string,
  ) {}

  load(): PersistedSyncState | null {
    const row = this.store.database
      .prepare("SELECT value FROM app_meta WHERE key = ?")
      .get(this.key) as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as PersistedSyncState;
    } catch {
      return null;
    }
  }

  save(state: PersistedSyncState): void {
    this.store.database
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)")
      .run(this.key, JSON.stringify(state));
  }
}
