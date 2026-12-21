/**
 * Separate durable outbox persistence for the writer worker.
 *
 * - OPFS-VFS mode (`persistent: true`) opens its OWN sqlite-wasm OPFS database
 *   (`<workspaceId>-outbox.db`) via SqliteOutboxPersistence — page-level
 *   durability through the VFS, never touched by projection restore/reset.
 * - sql.js fallback / test backends keep the outbox in an isolated SQLite DB
 *   (never the projection Store connection) and write-through its serialized
 *   bytes to a dedicated OPFS sidecar file (`<fileName>.outbox` in `notees/`).
 *   Writes chain strictly in order and serialize inside the chain task so a
 *   burst coalesces to one OPFS write of the latest state, never stale bytes.
 *   `flush()` drains the chain for close/`flush()` barriers.
 */

import {
  SqliteOutboxPersistence,
  type OutboxPersistence,
  type PersistedOutboxRow,
} from "@notees/sync";
import type { StoreBackend } from "@notees/store";

import type { OpfsStore } from "./opfs.js";

export interface OpfsPersistedOutbox {
  persistence: OutboxPersistence;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export async function createOpfsPersistedOutbox(
  backend: StoreBackend,
  storage: OpfsStore,
  fileName: string,
): Promise<OpfsPersistedOutbox> {
  const saved = await storage.loadFile(fileName);
  const db =
    saved !== null && saved.byteLength > 0 ? backend.restore(saved) : backend.openScratch();
  const inner = new SqliteOutboxPersistence(db);

  let dirty = false;
  let lastError: Error | null = null;
  let chain: Promise<void> = Promise.resolve();

  const scheduleFlush = (): void => {
    dirty = true;
    chain = chain.then(async () => {
      if (!dirty) return;
      dirty = false;
      try {
        const bytes = db.serialize!();
        await storage.saveFile(fileName, bytes);
        lastError = null;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        dirty = true;
      }
    });
  };

  const flushOutbox = async (): Promise<void> => {
    scheduleFlush();
    await chain;
    if (dirty) {
      scheduleFlush();
      await chain;
    }
    if (dirty) {
      throw lastError ?? new Error("outbox sidecar persistence failed after retry");
    }
  };

  return {
    persistence: {
      loadAll: (): PersistedOutboxRow[] => inner.loadAll(),
      save: (rows) => {
        inner.save(rows);
        scheduleFlush();
      },
      insertIgnore: (rows) => {
        inner.insertIgnore(rows);
        scheduleFlush();
      },
      delete: (ids) => {
        inner.delete(ids);
        scheduleFlush();
      },
      getMeta: (key) => inner.getMeta(key),
      setMeta: (key, value) => {
        inner.setMeta(key, value);
        scheduleFlush();
      },
      transaction: <T,>(fn: () => T): T => {
        const out = inner.transaction(fn);
        scheduleFlush();
        return out;
      },
    },
    flush: flushOutbox,
    async close(): Promise<void> {
      await flushOutbox();
      inner.close();
    },
  };
}
