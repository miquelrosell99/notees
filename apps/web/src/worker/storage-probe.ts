/**
 * OPFS durability probe — capability is not function. detectStoreMode
 * (ui/app/storeMode.ts) proves the OPFS API EXISTS and routes to the
 * in-process banner when it does not; this probe proves a write through
 * the worker's own OpfsStore actually READS BACK. Private-browsing modes
 * and quota-restricted webviews hand out storage that silently evaporates,
 * and the sql.js fallback's save path fails soft (logged, never surfaced)
 * — both look healthy until a restart loses the workspace. Runs once at
 * worker init; the result rides the {type:"storageHealth"} push to the
 * sync details modal.
 */

import type { OpfsStore } from "./opfs.js";

export type StorageBackend = "sqlite-wasm-opfs" | "sqljs-opfs";

export interface StorageHealth {
  backend: StorageBackend;
  durable: boolean;
  detail?: string;
}

const PROBE_FILE = "storage-probe.bin";

export async function probeOpfsDurability(
  opfs: OpfsStore,
  backend: StorageBackend,
): Promise<StorageHealth> {
  const written = new Uint8Array(64);
  crypto.getRandomValues(written);
  try {
    await opfs.saveFile(PROBE_FILE, written);
    const readBack = await opfs.loadFile(PROBE_FILE);
    if (readBack === null) {
      return { backend, durable: false, detail: "the probe write read back missing" };
    }
    if (
      readBack.byteLength !== written.byteLength ||
      !readBack.every((byte, index) => byte === written[index])
    ) {
      return { backend, durable: false, detail: "the probe write read back corrupted" };
    }
    return { backend, durable: true };
  } catch (error) {
    return {
      backend,
      durable: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
