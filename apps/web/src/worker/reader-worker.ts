/**
 * reader-worker — the read-replica Web Worker entry. Wires self.onmessage to
 * the shared handleMessage protocol over a ReaderCore (see reader-core.ts
 * for the architecture and the consistency contract). The init message
 * carries { sqlWasmUrl }; the replication channel's MessagePort arrives in
 * the init event's ports array (transferred by the main thread, which hands
 * the other end to the writer worker). Spawnable via:
 *
 *   new Worker(new URL("./reader-worker.ts", import.meta.url), { type: "module" })
 *
 * The replica is sql.js in-memory by construction: it needs no OPFS (its
 * state is the writer's image + the forwarded envelope stream), so it runs
 * in every context the writer's sql.js fallback does — no COOP/COEP, no
 * SharedArrayBuffer, no VFS caveats.
 */

import initSqlJs from "sql.js";

import { ReaderCore } from "./reader-core.js";
import { handleMessage, type WorkerContext, type WorkerRequestMessage } from "./worker-core.js";

const workerScope = self as unknown as Worker;

const ctx: WorkerContext = {
  core: null,
  init: async ({ sqlWasmUrl, serverUrl, apiKey, workspaceId, workspaceKey, workspaceKeyring, offline }, port) => {
    if (port === undefined) {
      throw new Error("reader-worker: init requires the replication MessagePort");
    }
    if (workspaceKey === undefined) {
      throw new Error("reader-worker: init requires workspaceKey — E2EE is the only mode");
    }
    const SQL = await initSqlJs({ locateFile: () => sqlWasmUrl });
    ctx.core = await ReaderCore.create({
      SQL,
      port,
      serverUrl,
      apiKey,
      workspaceId,
      workspaceKey,
      ...(workspaceKeyring !== undefined ? { workspaceKeyring } : {}),
      ...(offline !== undefined ? { offline } : {}),
      onReady: () => workerScope.postMessage({ type: "readerReady" }),
      onNotReady: () => workerScope.postMessage({ type: "readerNotReady" }),
      onFailed: (reason) => workerScope.postMessage({ type: "readerFailed", reason }),
      onDeferred: (reason) => workerScope.postMessage({ type: "readerDeferred", reason }),
      onNeedWriterBootstrap: () => workerScope.postMessage({ type: "needWriterBootstrap" }),
    });
  },
};

workerScope.onmessage = (event: MessageEvent<WorkerRequestMessage>) => {
  // The replication port rides the init event's ports array (transferred),
  // not the message data — stitch it into the init call.
  const port = event.ports[0] as MessagePort | undefined;
  void handleMessage(ctx, event.data, port).then(
    (response) => workerScope.postMessage(response),
    (error: unknown) => {
      console.error(
        "reader-worker: message handler failed without a response:",
        error instanceof Error ? (error.stack ?? error.message).slice(0, 4096) : String(error).slice(0, 4096),
      );
      const id = (event.data as { id?: unknown }).id;
      if (typeof id === "number") {
        workerScope.postMessage({
          id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );
};
