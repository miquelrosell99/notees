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
 * honoring the SAME restore contract as the engine (WIRE.md): only a sealed
 * image (`sealed = 1`) opens under the workspace key, and the fetch pins the
 * meta's snapshotId so the image and its watermark are the same snapshot.
 * The snapshot is upstream trust, exactly as the writer's own restore treats
 * it. After the restore the replica catches up
 * from the snapshot's watermark through the relay's catch-up endpoint to
 * the live edge, THEN starts consuming the forwarded feed — channel
 * messages arriving during the bootstrap are buffered and drained in order
 * (idempotent overlap makes the handoff harmless). When the relay is
 * unreachable (offline) or has no usable snapshot, the replica falls back
 * to the writer's read-idle-gated export (main brokers the request; the
 * bytes ride the channel, never the main thread) and catches up from the
 * restored image's persisted cursor. A bootstrap that cannot complete at
 * all reports failed — main flips reads back to the writer, loud. A cold
 * tail above the bounded replay budget defers immediately through the same
 * writer path instead of duplicating an oversized log into sql.js memory.
 *
 * Consistency contract (the causal barrier edge): the replication MessagePort
 * is FIFO among its own messages, NOT against main's RPC port — two different
 * task sources can interleave on this worker. Every channel message therefore
 * carries a writer-assigned channelSeq that the replica stamps into its acks,
 * and `multiRead` accepts a minChannelSeq it awaits before reading. Main
 * passes the channelSeq from the write ack / changed notification that
 * triggered its refresh, so a read cannot observe a pre-apply replica and
 * leave main's cache stale forever. The replica also refuses reads while not
 * streaming (bootstrapping/rebootstrapping) and emits onNotReady/onReady so
 * main routes around the rebuild window and re-refreshes once it ends.
 *
 * The replica is disposable by construction: the writer's store is the
 * authority, this store is a rebuildable projection of the same log. A
 * reader failure flips the main thread back to writer-served reads.
 */

import type { SqlJsStatic } from "sql.js";

import { importWorkspaceKey, type Envelope, type WireEnvelope } from "@notees/protocol";
import { Store } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";
import {
  deserializeWorkspaceKeyring,
  HttpTransport,
  keyringCryptoProvider,
  summarizeAppliedChanges,
  type EnvelopeCrypto,
  type SerializedWorkspaceKeyring,
  type Transport,
} from "@notees/sync";

import { WorkspaceClient } from "../core/workspace-client/index.js";

import { dispatchRead, isReadMethod, ReadServer } from "./read-dispatch.js";
import { NullTransport } from "./worker-core.js";

/** Control + data messages the writer posts over the replication channel. */
export type ReaderChannelMessage =
  | { type: "bootstrap"; bytes: Uint8Array; channelSeq?: number }
  | { type: "restore"; bytes: Uint8Array; canonical?: boolean; channelSeq?: number }
  | { type: "reset"; channelSeq?: number }
  | {
      type: "envelopes";
      envelopes: Envelope[];
      channelSeq?: number;
      forwardedCount?: number;
      forwardedBytes?: number;
    }
  | { type: "retryQuarantined"; channelSeq?: number }
  | { type: "rebootstrap"; channelSeq?: number };

/** How the replica's bootstrap is progressing (the recovery state machine's base). */
export type ReaderBootstrapState = "bootstrapping" | "streaming" | "rebootstrapping" | "failed";

export interface ReaderCoreOptions {
  SQL: SqlJsStatic;
  /** The replication channel (the main thread transfers the other end to the writer). */
  port: MessagePort;
  /** Fired once the bootstrap completes and the feed is live — main flips read routing on it. */
  onReady?: () => void;
  /** Fired when a live replica starts re-bootstrapping — main routes reads back to the writer until the next onReady. */
  onNotReady?: () => void;
  /** The replica cannot bootstrap at all — main flips reads back to the writer (loud). */
  onFailed?: (reason: string) => void;
  /** Expected scale fallback: the cold sql.js replay exceeds its bounded budget. */
  onDeferred?: (reason: string) => void;
  /** Maximum cold catch-up tail to materialize in the in-memory replica. */
  maxColdReplayEnvelopes?: number;
  /**
   * The relay coordinates (absent → the replica bootstraps from the writer's
   * export only — the offline path).
   */
  serverUrl?: string;
  apiKey?: string;
  /** Workspace id this replica projects — every workspace-scoped SQL read filters on it. */
  workspaceId: string;
  /** Raw 32-byte workspace key (required — E2EE is the only mode). */
  workspaceKey: Uint8Array;
  workspaceKeyring?: SerializedWorkspaceKeyring;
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
class ColdReplayLimit extends Error {}

const MAX_BOOTSTRAP_RESTARTS = 3;
const DEFAULT_MAX_COLD_REPLAY_ENVELOPES = 100_000;
const REPLICA_CATCHUP_TIMEOUT_MS = 3_000;
const REPLICA_WAIT_POLL_MS = 25;

export class ReaderCore {
  private readonly client: WorkspaceClient;
  private readonly readServer: ReadServer;
  private readonly port: MessagePort;
  private readonly options: ReaderCoreOptions;
  private readonly crypto: EnvelopeCrypto;
  private state: ReaderBootstrapState = "bootstrapping";
  /** Channel messages buffered while bootstrapping (drained in order at the live edge). */
  private pendingChannel: ReaderChannelMessage[] = [];
  /** Set when the writer-export fallback was requested (the "bootstrap" message is its payload). */
  private writerBootstrapRequested = false;
  /** Serialized channel-message chain: async control handlers never interleave or reorder applies. */
  private channelChain: Promise<void> = Promise.resolve();
  /** Highest channelSeq applied on this replica (monotonic: channel messages apply in arrival order). */
  private appliedChannelSeq = 0;
  private lastForwardedCount = 0;
  private lastForwardedBytes = 0;
  private readonly convergenceWaiters = new Set<() => void>();
  private closed = false;

  private constructor(options: ReaderCoreOptions, client: WorkspaceClient, crypto: EnvelopeCrypto) {
    this.client = client;
    this.readServer = new ReadServer(client);
    this.port = options.port;
    this.options = options;
    this.crypto = crypto;
    this.port.onmessage = (event: MessageEvent<ReaderChannelMessage>) => {
      const message = event.data;
      this.channelChain = this.channelChain
        .then(() => this.handleChannelMessage(message))
        .catch((error: unknown) => {
          // A replication failure must be loud: the main thread's fallback is
          // writer-served reads, and a silently diverging replica is how stale
          // search results would hide.
          console.error(
            "reader-core: replication message failed:",
            error instanceof Error ? error.message : String(error),
          );
        });
    };
    this.port.postMessage({ type: "replicaState", state: "rebuilding" });
  }

  static async create(options: ReaderCoreOptions): Promise<ReaderCore> {
    const store = Store.open(sqljsBackend(options.SQL));
    // No bootstrapWorkspace: the replica never seeds and never syncs — its
    // state arrives as the relay snapshot + catch-up, the writer's export,
    // and the forwarded envelope stream. The NullTransport engine is never
    // started.
    const client = WorkspaceClient.wrap(store, {
      transport: new NullTransport(),
      workspaceId: options.workspaceId,
      workspaceKey: options.workspaceKey,
      ...(options.workspaceKeyring !== undefined ? { workspaceKeyring: options.workspaceKeyring } : {}),
    });
    const crypto = keyringCryptoProvider(
      options.workspaceKeyring !== undefined
        ? await deserializeWorkspaceKeyring(options.workspaceKeyring)
        : { activeEpoch: 0, epochKeys: new Map([[0, await importWorkspaceKey(options.workspaceKey)]]) },
    );
    const core = new ReaderCore(options, client, crypto);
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
        if (error instanceof ColdReplayLimit) {
          this.state = "failed";
          if (this.options.onDeferred === undefined) this.fail(error.message);
          else this.options.onDeferred(error.message);
          return;
        }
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
    const coldTail = Math.max(0, (meta.latestSeq ?? 0) - (meta.hasSnapshot ? (meta.upToSeq ?? 0) : 0));
    const replayLimit = this.options.maxColdReplayEnvelopes ?? DEFAULT_MAX_COLD_REPLAY_ENVELOPES;
    if (coldTail > replayLimit) {
      throw new ColdReplayLimit(
        `read replica cold replay (${coldTail} envelopes) exceeds the ${replayLimit}-envelope budget`,
      );
    }
    let afterSeq = 0;
    if (meta.hasSnapshot) {
      if (meta.sealed !== true) {
        throw new Error("reader-core: relay served a plaintext (sealed=false) snapshot on an E2EE workspace — refusing to restore or skip");
      }
      const data = await transport.getSnapshotData(meta.snapshotId);
      const bytes = await this.crypto.decryptSnapshot(data, meta.keyEpoch);
      await this.client.store.restoreAsync(bytes);
      afterSeq = meta.upToSeq ?? 0;
    }
    // Catch up to the live edge. ONLINE applies (no bulk window): the
    // replica's maintenance path stays identical to the writer's, so the
    // two stores agree even in the documented row-identity residues.
    for (;;) {
      const page = await transport.catchUp(afterSeq, 1000);
      if (page.restoreEpoch !== meta.restoreEpoch) throw new EpochRestart();
      if (page.envelopes.length > 0) {
        const opened = await this.openEnvelopes(page.envelopes);
        const seqs: Record<string, number> = {};
        opened.forEach((env, i) => {
          seqs[env.id] = page.seqs?.[env.id] ?? afterSeq + 1 + i;
        });
        this.client.store.applyRemoteDeterministic(opened, { seqs });
      }
      if (!page.hasMore || page.nextAfterSeq === null) break;
      afterSeq = page.nextAfterSeq;
    }
    this.client.store.finalizeRemoteGeneration();
  }

  /** Open a catch-up page: every v4 wire envelope is sealed under the workspace key. */
  private async openEnvelopes(envelopes: WireEnvelope[]): Promise<Envelope[]> {
    return Promise.all(envelopes.map((envelope) => this.crypto.decryptEnvelope(envelope)));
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

  /** The live edge: drain buffered channel messages IN ORDER until none remain, then stream. */
  private async finishBootstrap(): Promise<void> {
    // Re-read pendingChannel.length each pass: while an async apply awaits,
    // messages arriving during the drain still land in pendingChannel (state
    // stays bootstrapping/rebootstrapping) and must never be stranded.
    while (this.pendingChannel.length > 0) {
      const message = this.pendingChannel.shift()!;
      try {
        await this.applyAndAck(message);
      } catch (error) {
        console.error(
          "reader-core: buffered replication message failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    this.client.notifyFromInfo(undefined);
    this.state = "streaming";
    this.port.postMessage({ type: "replicaState", state: "streaming" });
    this.options.onReady?.();
    this.notifyConvergenceWaiters();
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
    if (this.closed) return;
    // The writer-export fallback's payload is never buffered — it IS the
    // bootstrap. Everything else buffers until the live edge.
    if (message.type === "bootstrap") {
      if (this.state === "failed") return;
      await this.applyAndAck(message);
      return;
    }
    if (message.type === "rebootstrap") {
      if (this.state === "streaming") {
        await this.rebootReplication();
        this.markChannelSeq(message.channelSeq);
        this.postAck();
      }
      // Already rebuilding: ignore the redundant request. Its acks come from
      // the buffered later messages drained by the rebuild itself.
      return;
    }
    if (this.state === "bootstrapping" || this.state === "rebootstrapping") {
      this.pendingChannel.push(message);
      return;
    }
    if (this.state === "failed") return;
    await this.applyAndAck(message);
  }

  private async applyAndAck(message: ReaderChannelMessage): Promise<void> {
    await this.applyChannelMessage(message);
    this.markChannelSeq(message.channelSeq);
    this.postAck();
    this.notifyConvergenceWaiters();
  }

  private markChannelSeq(channelSeq: number | undefined): void {
    if (channelSeq !== undefined) {
      this.appliedChannelSeq = Math.max(this.appliedChannelSeq, channelSeq);
    }
  }

  private postAck(): void {
    this.port.postMessage({
      type: "applied",
      channelSeq: this.appliedChannelSeq,
      appliedCount: this.lastForwardedCount,
      appliedBytes: this.lastForwardedBytes,
    });
  }

  private notifyConvergenceWaiters(): void {
    for (const wake of [...this.convergenceWaiters]) wake();
  }

  private async waitForChannelSeq(target: number): Promise<void> {
    const deadline = Date.now() + REPLICA_CATCHUP_TIMEOUT_MS;
    while (this.appliedChannelSeq < target) {
      if (this.closed || this.state !== "streaming") {
        throw new Error("reader-core: replica is not streaming (not ready)");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `reader-core: replica did not reach channelSeq ${target} in time (${this.appliedChannelSeq})`,
        );
      }
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        const done = () => {
          clearTimeout(timer);
          this.convergenceWaiters.delete(done);
          resolve();
        };
        timer = setTimeout(done, Math.min(REPLICA_WAIT_POLL_MS, remaining));
        this.convergenceWaiters.add(done);
      });
    }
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
    this.port.postMessage({ type: "replicaState", state: "rebuilding" });
    this.options.onNotReady?.();
    this.notifyConvergenceWaiters();
    this.client.store.reset();
    await this.bootstrap();
  }

  private async applyChannelMessage(message: ReaderChannelMessage): Promise<void> {
    if (message.type === "envelopes") {
      if (message.forwardedCount !== undefined) {
        this.lastForwardedCount = Math.max(this.lastForwardedCount, message.forwardedCount);
      }
      if (message.forwardedBytes !== undefined) {
        this.lastForwardedBytes = Math.max(this.lastForwardedBytes, message.forwardedBytes);
      }
    }
    switch (message.type) {
      case "restore":
        if (message.canonical) await this.client.store.restoreCanonicalAsync(message.bytes);
        else await this.client.store.restoreAsync(message.bytes);
        break;
      case "reset":
        this.client.store.reset();
        break;
      case "retryQuarantined": {
        // Legacy channel compatibility handler: the current writer's
        // deterministic drain runs inside store transactions and forwards clean
        // applies, so no new `retryQuarantined` control messages are emitted.
        const recovered = this.client.store.retryQuarantinedEnvelopes();
        if (recovered > 0) this.client.notifyFromInfo(undefined);
        break;
      }
      case "envelopes": {
        // PREVALIDATED: the writer validated (normalized) these envelopes in
        // its forwarding wrapper — the replica is a projection of the writer's
        // apply decisions, so re-validating buys nothing (the relay catch-up
        // path keeps full validation — that IS a trust boundary).
        const summaries = this.client.store.applyMany(message.envelopes, {
          prevalidated: true,
        });
        // summaries are positionally aligned 1:1 with message.envelopes;
        // summarizeAppliedChanges matches the writer's engine info so
        // replica revision stamps move for the exact same change set.
        const info = summarizeAppliedChanges(
          message.envelopes.map((envelope, index) => ({
            envelope,
            summary: summaries[index] ?? { affectedNodeIds: [], ignored: true },
          })),
        );
        if (info.affectedNodeIds.length > 0 || info.structural) {
          this.client.notifyFromInfo(info);
        }
        break;
      }
      case "bootstrap":
        this.writerBootstrapRequested = false;
        await this.handleWriterBootstrap(message.bytes);
        break;
      case "rebootstrap":
        break;
    }
    if (message.type === "restore" || message.type === "reset") {
      this.client.notifyFromInfo(undefined);
    }
  }

  /** Main's signal that the brokered writer export failed — the bootstrap cannot complete. */
  writerBootstrapFailed(reason: string): void {
    if (this.state === "bootstrapping" && this.writerBootstrapRequested) {
      this.fail(`writer bootstrap failed: ${reason}`);
    }
  }

  /** Dispatch one read RPC (the shared handleMessage protocol). */
  async invoke(method: string, args: unknown[]): Promise<unknown> {
    if (method === "writerBootstrapFailed") {
      this.writerBootstrapFailed(args[0] as string);
      return null;
    }
    if (method === "multiRead") {
      if (this.state !== "streaming" || this.closed) {
        throw new Error("reader-core: replica is not streaming (not ready)");
      }
      const minChannelSeq = typeof args[1] === "number" ? args[1] : 0;
      if (minChannelSeq > this.appliedChannelSeq) {
        await this.waitForChannelSeq(minChannelSeq);
      }
      if (this.state !== "streaming" || this.closed) {
        throw new Error("reader-core: replica is not streaming (not ready)");
      }
      return this.readServer.multiRead(args[0] as string[]);
    }
    if (isReadMethod(method)) {
      if (this.state !== "streaming" || this.closed) {
        throw new Error("reader-core: replica is not streaming (not ready)");
      }
      return dispatchRead(this.client, method, args);
    }
    throw new Error(`reader-core: "${method}" is not served by the read replica`);
  }

  /** Detach the replication channel and close the replica store. */
  close(): void {
    this.closed = true;
    this.state = "failed";
    this.notifyConvergenceWaiters();
    this.port.onmessage = null;
    this.client.store.close();
  }
}
