/**
 * ReaderCore — the read-replica worker's core. Runs its OWN in-memory sql.js
 * store, bootstrapped from a one-time export of the writer's image and kept
 * converged by the envelope stream the writer forwards over a MessageChannel
 * (every freshly-applied envelope, plus reset/restore control messages).
 *
 * Why a replica and not a second connection to the same file: the OPFS
 * VFSes have no WAL (the opfs-wl spike, 2026-12-04 — a reader blocks for the
 * writer's whole transaction), so a shared-file reader would serialize
 * behind every write transaction. A replica has its own database: reads
 * NEVER wait for the writer — the sync engine's applies, the persist
 * export, and the snapshot seal all run on the writer thread while this
 * worker keeps answering searches.
 *
 * Consistency contract (the FIFO edge): the writer forwards envelopes over
 * the channel BEFORE it acks/notifies the main thread, and posted-message
 * tasks are FIFO across sources, so a main-thread read drained in response
 * to a write ack finds this store already converged. Reads outside that
 * edge (a fresh cache seed) may lag the writer by the forwarding window —
 * the same stale-tolerant contract the main-thread read cache already has
 * (values converge on the next notify-driven drain).
 *
 * The replica is disposable by construction: the writer's store is the
 * authority, this store is a rebuildable projection of the same log. A
 * reader failure flips the main thread back to writer-served reads.
 */

import type { SqlJsStatic } from "sql.js";

import type { Envelope } from "@notees/protocol";
import { Store } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";

import { WorkspaceClient } from "../core/workspace-client/index.js";

import { dispatchRead, isReadMethod, ReadServer } from "./read-dispatch.js";
import { NullTransport } from "./worker-core.js";

/** Control + data messages the writer posts over the replication channel. */
export type ReaderChannelMessage =
  | { type: "bootstrap"; bytes: Uint8Array }
  | { type: "restore"; bytes: Uint8Array }
  | { type: "reset" }
  | { type: "envelopes"; envelopes: Envelope[] };

export interface ReaderCoreOptions {
  SQL: SqlJsStatic;
  /** The replication channel (the main thread transfers the other end to the writer). */
  port: MessagePort;
  /** Fired once the bootstrap image is restored — the main thread flips read routing on it. */
  onReady?: () => void;
}

export class ReaderCore {
  private readonly client: WorkspaceClient;
  private readonly readServer: ReadServer;
  private readonly port: MessagePort;
  private readonly onReady: (() => void) | undefined;
  private ready = false;

  private constructor(options: ReaderCoreOptions, client: WorkspaceClient) {
    this.client = client;
    this.readServer = new ReadServer(client);
    this.port = options.port;
    this.onReady = options.onReady;
    this.port.onmessage = (event: MessageEvent<ReaderChannelMessage>) => {
      void this.handleChannelMessage(event.data).catch((error: unknown) => {
        // A replication failure must be loud: the main thread's fallback is
        // writer-served reads, and a silently diverging replica is how stale
        // search results would hide.
        console.error(
          "reader-core: replication message failed:",
          error instanceof Error ? error.message : String(error),
        );
      });
    };
  }

  static async create(options: ReaderCoreOptions): Promise<ReaderCore> {
    const store = Store.open(sqljsBackend(options.SQL));
    // No bootstrapWorkspace: the replica never seeds and never syncs — its
    // state arrives as the writer's image + envelope stream. The
    // NullTransport engine is never started.
    const client = WorkspaceClient.wrap(store, { transport: new NullTransport() });
    return new ReaderCore(options, client);
  }

  /**
   * handleMessage compatibility: the replica never notifies the main thread
   * (the writer's notifications drive every refresh), so the revision is a
   * constant and no write ack ever qualifies.
   */
  get notifyRevision(): number {
    return 0;
  }

  takeWriteAck(): Promise<null> {
    return Promise.resolve(null);
  }

  private async handleChannelMessage(message: ReaderChannelMessage): Promise<void> {
    switch (message.type) {
      case "bootstrap":
        await this.client.store.restoreAsync(message.bytes);
        if (!this.ready) {
          this.ready = true;
          this.onReady?.();
        }
        break;
      case "restore":
        await this.client.store.restoreAsync(message.bytes);
        break;
      case "reset":
        this.client.store.reset();
        break;
      case "envelopes":
        // The writer forwards only freshly-applied envelopes; poison ops it
        // quarantined ride along and quarantine here identically (the same
        // derived projection of the same log).
        this.client.store.applyMany(message.envelopes, { quarantinePoisonOps: true });
        break;
    }
  }

  /** Dispatch one read RPC (the shared handleMessage protocol). */
  async invoke(method: string, args: unknown[]): Promise<unknown> {
    if (method === "multiRead") return this.readServer.multiRead(args[0] as string[]);
    if (isReadMethod(method)) return dispatchRead(this.client, method, args);
    throw new Error(`reader-core: "${method}" is not served by the read replica`);
  }

  /** Detach the replication channel and close the replica store. */
  close(): void {
    this.port.onmessage = null;
    this.client.store.close();
  }
}
