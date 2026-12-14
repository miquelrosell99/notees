/**
 * ReaderCore — the read-replica worker's core. Runs its OWN in-memory sql.js
 * store, kept converged by the writer's replication feed (every
 * freshly-applied envelope batch, plus reset/restore control messages, over
 * a MessageChannel).
 *
 * Why a replica and not a second connection to the same file: the OPFS
 * VFSes have no WAL (the opfs-wl spike, — a reader blocks for the
 * writer's whole transaction), so a shared-file reader would serialize
 * behind every write transaction. A replica has its own database: reads
 * NEVER wait for the writer — the sync engine's applies, the persist
 * export, and the snapshot seal all run on the writer thread while this
 * worker keeps answering searches.
 *
 * Bootstrap (the relay-snapshot path): the replica fetches the relay's
 * snapshot directly — the writer is never asked to serialize its store —
 * honoring the SAME restore contract as the engine (WIRE.md): a keyed
 * workspace restores ONLY a sealed image (a plaintext server image is
 * content-empty while claiming the log tip — restoring it would blank the
 * workspace), a keyless client skips sealed blobs (the magic-header check),
 * and the fetch pins the meta's snapshotId so the image and its watermark
 * are the same snapshot. The snapshot is upstream trust, exactly as the
 * writer's own restore treats it. After the restore the replica catches up
 * from the snapshot's watermark through the relay's catch-up endpoint to
 * the live edge, THEN starts consuming the forwarded feed — channel
 * messages arriving during the bootstrap are buffered and drained in order
 * (idempotent overlap makes the handoff harmless). When the relay is
 * unreachable (offline) or has no usable snapshot, the replica falls back
 * to the writer's read-idle-gated export (main brokers the request; the
 * bytes ride the channel, never the main thread) and catches up from the
 * restored image's persisted cursor. A bootstrap that cannot complete at
 * all reports failed — main flips reads back to the writer, loud.
 *
 * Consistency contract (the FIFO edge): once streaming, the writer forwards
 * envelopes over the channel BEFORE it acks/notifies the main thread, and
 * posted-message tasks are FIFO across sources, so a main-thread read
 * drained in response to a write ack finds this store already converged.
 * Reads outside that edge (a fresh cache seed) may lag the writer by the
 * forwarding window — the same stale-tolerant contract the main-thread read
 * cache already has.
 *
 * The replica is disposable by construction: the writer's store is the
 * authority, this store is a rebuildable projection of the same log. A
 * reader failure flips the main thread back to writer-served reads.
 */

import type { SqlJsStatic } from "sql.js";

import { importWorkspaceKey, isEncryptedPayload, type Envelope } from "@notees/protocol";
import { Store } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";
import {
  hasSqliteMagic,
  HttpTransport,
  keyringCryptoProvider,
  type EnvelopeCrypto,
  type Transport,
  type WorkspaceKeyring,
} from "@notees/sync";

import { WorkspaceClient, type WorkspaceEpochKeyList } from "../core/workspace-client/index.js";

import { dispatchRead, isReadMethod, ReadServer } from "./read-dispatch.js";
import { NullTransport } from "./worker-core.js";

/** Control + data messages the writer posts over the replication channel. */
export type ReaderChannelMessage =
  | { type: "bootstrap"; bytes: Uint8Array }
  | { type: "restore"; bytes: Uint8Array }
  | { type: "reset" }
  | { type: "envelopes"; envelopes: Envelope[]; appliedSeq: number; forwardedBytes: number }
  | { type: "rebootstrap" };

/** How the replica's bootstrap is progressing (the recovery state machine's base). */
export type ReaderBootstrapState = "bootstrapping" | "streaming" | "rebootstrapping" | "failed";

export interface ReaderCoreOptions {
  SQL: SqlJsStatic;
  /** The replication channel (the main thread transfers the other end to the writer). */
  port: MessagePort;
  /** Fired once the bootstrap completes and the feed is live — main flips read routing on it. */
  onReady?: () => void;
  /** The replica cannot bootstrap at all — main flips reads back to the writer (loud). */
  onFailed?: (reason: string) => void;
  /**
   * The relay coordinates (absent → the replica bootstraps from the writer's
   * export only — the offline path).
   */
  serverUrl?: string;
  apiKey?: string;
  workspaceId?: string;
  /** Raw 32-byte workspace key (E2EE); absent → the keyless restore contract. */
  workspaceKey?: Uint8Array;
  workspaceKeys?: WorkspaceEpochKeyList;
  /** Offline-first mode: no relay calls at all — bootstrap from the writer's export. */
  offline?: boolean;
  /**
   * The relay bootstrap fell through (offline, no snapshot, relay failure):
   * main is asked to broker the writer's export (the writer posts the bytes
   * over the channel as a "bootstrap" message).
   */
  onNeedWriterBootstrap?: () => void;
  /** Test seam: inject a transport instead of building an HttpTransport. */
  transport?: Transport;
  /** Test seam: skip the async bootstrap kickoff (drive it by hand). */
  manualBootstrap?: boolean;
}

/** The relay epoch moved under the bootstrap — restart from a fresh meta. */
class EpochRestart extends Error {}

const MAX_BOOTSTRAP_RESTARTS = 3;

export class ReaderCore {
  private readonly client: WorkspaceClient;
  private readonly readServer: ReadServer;
  private readonly port: MessagePort;
  private readonly options: ReaderCoreOptions;
  private readonly crypto: EnvelopeCrypto | null;
  private readonly keyring: (WorkspaceKeyring & { keys: Map<number, CryptoKey> }) | null;
  private state: ReaderBootstrapState = "bootstrapping";
  /** Channel messages buffered while bootstrapping (drained in order at the live edge). */
  private pendingChannel: ReaderChannelMessage[] = [];
  /** Set when the writer-export fallback was requested (the "bootstrap" message is its payload). */
  private writerBootstrapRequested = false;

  private constructor(
    options: ReaderCoreOptions,
    client: WorkspaceClient,
    crypto: EnvelopeCrypto | null,
    keyring: (WorkspaceKeyring & { keys: Map<number, CryptoKey> }) | null,
  ) {
    this.client = client;
    this.readServer = new ReadServer(client);
    this.port = options.port;
    this.options = options;
    this.crypto = crypto;
    this.keyring = keyring;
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
    // state arrives as the relay snapshot + catch-up, the writer's export,
    // and the forwarded envelope stream. The NullTransport engine is never
    // started.
    const client = WorkspaceClient.wrap(store, { transport: new NullTransport() });
    const initial = options.workspaceKeys ?? (options.workspaceKey !== undefined
      ? { currentEpoch: 0, keys: [{ keyEpoch: 0, key: options.workspaceKey }] }
      : null);
    const keys = new Map<number, CryptoKey>();
    if (initial !== null) {
      for (const entry of initial.keys) keys.set(entry.keyEpoch, await importWorkspaceKey(entry.key));
      if (!keys.has(initial.currentEpoch)) throw new Error(`Missing current workspace key epoch ${initial.currentEpoch}`);
    }
    const keyring = initial === null ? null : { currentEpoch: initial.currentEpoch, keys };
    const crypto = keyring === null ? null : keyringCryptoProvider(keyring);
    const core = new ReaderCore(options, client, crypto, keyring);
    if (options.manualBootstrap !== true) void core.bootstrap();
    return core;
  }

  get bootstrapState(): ReaderBootstrapState {
    return this.state;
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

  // --- bootstrap ---------------------------------------------------------------

  /**
   * The bootstrap state machine: relay snapshot + catch-up first (the writer
   * is never asked to serialize), the writer's export as the fallback, loud
   * failure when neither completes. Channel messages buffer throughout and
   * drain in order at the live edge.
   */
  async bootstrap(): Promise<void> {
    for (let attempt = 0; attempt < MAX_BOOTSTRAP_RESTARTS; attempt++) {
      try {
        await this.relayBootstrap();
        await this.finishBootstrap();
        return;
      } catch (error) {
        if (error instanceof EpochRestart) continue; // the relay moved; retry from a fresh meta
        console.warn(
          "reader-core: relay bootstrap unavailable, falling back to the writer export:",
          error instanceof Error ? error.message : String(error),
        );
        break;
      }
    }
    // The fallback: the writer's export (main brokers it; the bytes arrive
    // as a "bootstrap" channel message — handleWriterBootstrap completes the
    // bootstrap from there).
    if (this.options.onNeedWriterBootstrap === undefined) {
      this.fail("relay bootstrap unavailable and no writer-bootstrap broker configured");
      return;
    }
    this.writerBootstrapRequested = true;
    this.options.onNeedWriterBootstrap();
  }

  /** The relay path: snapshot (pinned, contract-honoring) + catch-up to the live edge. */
  private async relayBootstrap(): Promise<void> {
    if (this.options.offline === true) throw new Error("offline mode");
    const transport = this.transport();
    const meta = await transport.getSnapshotMeta();
    let afterSeq = 0;
    if (meta.hasSnapshot) {
      if (this.crypto !== null && meta.sealed !== true) {
        // The empty-store trap (WIRE.md): a plaintext server image is
        // content-empty for a keyed workspace while claiming the log tip —
        // skip it and replay the log from seq 0.
        console.warn(
          "reader-core: skipping the plaintext snapshot for a keyed workspace; replaying the log",
        );
      } else {
        const data = await transport.getSnapshotData(meta.snapshotId);
        if (this.crypto === null && !hasSqliteMagic(data)) {
          // Keyless client, sealed blob: nothing to open it with — replay.
          console.warn("reader-core: skipping a sealed snapshot without a workspace key; replaying the log");
        } else {
          const bytes = this.crypto !== null && meta.sealed === true
            ? await this.crypto.decryptSnapshot(data)
            : data;
          await this.client.store.restoreAsync(bytes);
          afterSeq = meta.upToSeq ?? 0;
        }
      }
    }
    // Catch up to the live edge. ONLINE applies (no bulk window): the
    // replica's maintenance path stays identical to the writer's, so the
    // two stores agree even in the documented row-identity residues.
    for (;;) {
      const page = await transport.catchUp(afterSeq, 1000);
      if (page.restoreEpoch !== meta.restoreEpoch) throw new EpochRestart();
      if (page.envelopes.length > 0) {
        this.client.store.applyMany(await this.openEnvelopes(page.envelopes as Envelope[]), {
          quarantinePoisonOps: true,
              deferNotFoundOps: true,
        });
      }
      if (!page.hasMore || page.nextAfterSeq === null) break;
      afterSeq = page.nextAfterSeq;
    }
  }

  /**
   * Open a catch-up page: decrypt under E2EE; keyless, sealed envelopes
   * skip with a counted warning (the engine's locked semantic — a keyless
   * replica of a keyed workspace converges on the plaintext subset instead
   * of dying on the $e slot).
   */
  private async openEnvelopes(envelopes: Envelope[]): Promise<Envelope[]> {
    if (this.crypto !== null) {
      return Promise.all(envelopes.map((envelope) => this.crypto!.decryptEnvelope(envelope)));
    }
    const plain = envelopes.filter((envelope) => !isEncryptedPayload(envelope.payload));
    const skipped = envelopes.length - plain.length;
    if (skipped > 0) {
      console.warn(`reader-core: workspace key unavailable: skipped ${skipped} encrypted envelope(s)`);
    }
    return plain;
  }

  /**
   * The writer-export fallback's payload (a "bootstrap" channel message).
   * The export IS the writer's live image — strictly newer than anything
   * the relay could offer (it includes the writer's unpushed outbox ops) —
   * so no relay catch-up follows it; envelopes the writer applies after the
   * export ride the channel behind it (FIFO) and drain at the live edge.
   */
  private async handleWriterBootstrap(bytes: Uint8Array): Promise<void> {
    this.writerBootstrapRequested = false;
    await this.client.store.restoreAsync(bytes);
    await this.finishBootstrap();
  }

  /** The live edge: drain the buffered channel messages IN ORDER, then stream. */
  private async finishBootstrap(): Promise<void> {
    const buffered = this.pendingChannel;
    this.pendingChannel = [];
    for (const message of buffered) {
      try {
        await this.applyChannelMessage(message);
      } catch (error) {
        console.error(
          "reader-core: buffered replication message failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    this.state = "streaming";
    this.options.onReady?.();
  }

  private fail(reason: string): void {
    this.state = "failed";
    console.error(`reader-core: bootstrap failed: ${reason}`);
    this.options.onFailed?.(reason);
  }

  private transport(): Transport {
    const transport = this.transportOrNull();
    if (transport === null) throw new Error("no relay transport configured");
    return transport;
  }

  private transportOrNull(): Transport | null {
    if (this.options.transport !== undefined) return this.options.transport;
    if (this.options.serverUrl === undefined || this.options.apiKey === undefined || this.options.workspaceId === undefined) {
      return null;
    }
    return new HttpTransport({
      baseUrl: this.options.serverUrl,
      apiKey: this.options.apiKey,
      workspaceId: this.options.workspaceId,
    });
  }

  // --- the replication channel ---------------------------------------------------

  private async handleChannelMessage(message: ReaderChannelMessage): Promise<void> {
    // The writer-export fallback's payload is never buffered — it IS the
    // bootstrap. Everything else buffers until the live edge.
    if (message.type === "bootstrap") {
      if (this.state === "failed") return;
      await this.handleWriterBootstrap(message.bytes);
      return;
    }
    if (message.type === "rebootstrap") {
      await this.rebootReplication();
      return;
    }
    if (this.state === "bootstrapping" || this.state === "rebootstrapping") {
      this.pendingChannel.push(message);
      return;
    }
    if (this.state === "failed") return;
    await this.applyChannelMessage(message);
  }

  /**
   * The flow-control recovery (the writer's lag bound tripped): drop the
   * current state and re-bootstrap from the relay — a dropped queue must
   * never mean "accepting envelopes against a half-restored state", so the
   * recovery is a full re-bootstrap, never a resume. Channel messages
   * arriving during the recovery buffer and drain at the live edge
   * (idempotent overlap); the drain's acks re-baseline the writer's
   * unacked counters.
   */
  private async rebootReplication(): Promise<void> {
    if (this.state !== "streaming") return; // a recovery is already in flight
    console.warn("reader-core: replication lag bound tripped — re-bootstrapping from the relay");
    this.state = "rebootstrapping";
    this.client.store.reset();
    await this.bootstrap();
  }

  private async applyChannelMessage(message: ReaderChannelMessage): Promise<void> {
    switch (message.type) {
      case "restore":
        await this.client.store.restoreAsync(message.bytes);
        break;
      case "reset":
        this.client.store.reset();
        break;
      case "envelopes":
        // The writer forwards only freshly-applied envelopes; poison ops it
        // quarantined ride along and quarantine here identically (the same
        // derived projection of the same log). PREVALIDATED: the writer
        // validated (normalized) these envelopes in its forwarding wrapper —
        // the replica is a projection of the writer's apply decisions, so
        // re-validating buys nothing (the relay catch-up path keeps full
        // validation — that IS a trust boundary).
        this.client.store.applyMany(message.envelopes, {
          quarantinePoisonOps: true,
              deferNotFoundOps: true,
          prevalidated: true,
        });
        // The flow-control ack: the replica's own watermark + the writer's
        // cumulative byte counter at this batch — the writer's unacked gap
        // is the replica's backlog.
        this.port.postMessage({
          type: "applied",
          appliedSeq: this.client.store.appliedWatermark(),
          appliedBytes: message.forwardedBytes,
        });
        break;
      case "bootstrap":
      case "rebootstrap":
        break; // handled by handleChannelMessage
    }
  }

  /** Main's signal that the brokered writer export failed — the bootstrap cannot complete. */
  writerBootstrapFailed(reason: string): void {
    if (this.state === "bootstrapping" && this.writerBootstrapRequested) {
      this.fail(`writer bootstrap failed: ${reason}`);
    }
  }

  private async updateWorkspaceKeys(list: WorkspaceEpochKeyList): Promise<void> {
    if (this.keyring === null) throw new Error("reader-core: cannot update keyless custody");
    const keys = new Map<number, CryptoKey>();
    for (const entry of list.keys) keys.set(entry.keyEpoch, await importWorkspaceKey(entry.key));
    if (!keys.has(list.currentEpoch)) throw new Error(`Missing current workspace key epoch ${list.currentEpoch}`);
    this.keyring.currentEpoch = list.currentEpoch;
    this.keyring.keys.clear();
    for (const [epoch, key] of keys) this.keyring.keys.set(epoch, key);
  }

  /** Dispatch one read RPC (the shared handleMessage protocol). */
  async invoke(method: string, args: unknown[]): Promise<unknown> {
    if (method === "multiRead") return this.readServer.multiRead(args[0] as string[]);
    if (method === "updateWorkspaceKeys") return this.updateWorkspaceKeys(args[0] as WorkspaceEpochKeyList);
    if (method === "writerBootstrapFailed") {
      this.writerBootstrapFailed(args[0] as string);
      return null;
    }
    if (isReadMethod(method)) return dispatchRead(this.client, method, args);
    throw new Error(`reader-core: "${method}" is not served by the read replica`);
  }

  /** Detach the replication channel and close the replica store. */
  close(): void {
    this.port.onmessage = null;
    this.client.store.close();
  }
}
