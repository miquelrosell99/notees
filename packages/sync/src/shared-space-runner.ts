import {
  createSharedSpaceMirrorState,
  planSharedSpaceMirror,
  SharedSpaceMirrorError,
  type SharedSpaceMirrorConfig,
  type SharedSpaceMirrorDirection,
  type SharedSpacePropertyValueType,
  type SharedSpaceMirrorState,
  type SharedSpaceMirrorSupportIds,
} from "./shared-space-mirror.js";
import type { Envelope } from "@notees/protocol";

import {
  planSharedSpaceBootstrap,
  type SharedSpaceMirrorBootstrapEnvelopeInput,
  type SharedSpaceMirrorBootstrapProjection,
} from "./shared-space-bootstrap.js";

export type SharedSpaceMirrorCursor = string | number | null;
export type SharedSpaceMirrorMode = "read" | "read-write";

export interface SharedSpaceMirrorCatchUp {
  envelopes: readonly Envelope[];
  nextCursor: SharedSpaceMirrorCursor;
}

/**
 * A keyed local-first session. All envelopes crossing this interface are plaintext;
 * the session owns encryption, durable local submission, transport retries, and keys.
 * catchUp must be repeatable from the supplied cursor until the runner persists the next one.
 */
export interface SharedSpaceMirrorSession {
  catchUp(afterCursor: SharedSpaceMirrorCursor): Promise<SharedSpaceMirrorCatchUp>;
  /** Resolve when the converted envelope is durably accepted by the target's local outbox. */
  submit(envelope: Envelope): Promise<void>;
  /** Flush the session's own local outbox and wait for its remote-apply path to become idle. */
  flush(): Promise<void>;
  subscribe?(onChange: () => void): () => void;
}

export interface SharedSpaceMirrorScope {
  sharedNodeIds: readonly string[];
  supportIds: SharedSpaceMirrorSupportIds;
  assetIds?: Readonly<Record<string, string>>;
  assetMetadata?: SharedSpaceMirrorConfig["assetMetadata"];
  propertyValueTypes?: Readonly<Record<string, SharedSpacePropertyValueType>>;
}

export interface SharedSpaceMirrorScopeResolverInput {
  direction: SharedSpaceMirrorDirection;
  envelope: Envelope;
  scope: SharedSpaceMirrorScope;
}

export interface SharedSpaceMirrorQueuedInput {
  sequence: number;
  direction: SharedSpaceMirrorDirection;
  envelope: Envelope;
}

export interface SharedSpaceMirrorPendingSubmission {
  sequence: number;
  direction: SharedSpaceMirrorDirection;
  inputId: string;
  envelope: Envelope;
}

export interface SharedSpaceMirrorRejectedInput {
  sequence: number;
  direction: SharedSpaceMirrorDirection;
  envelope: Envelope;
  code: string;
  message: string;
}

export interface SharedSpaceMirrorPersistedState {
  version: 1;
  mirror: SharedSpaceMirrorState;
  scope: SharedSpaceMirrorScope;
  cursors: {
    source: SharedSpaceMirrorCursor;
    shared: SharedSpaceMirrorCursor;
  };
  incoming: SharedSpaceMirrorQueuedInput[];
  outgoing: SharedSpaceMirrorPendingSubmission[];
  rejected: Record<string, SharedSpaceMirrorRejectedInput>;
  nextSequence: number;
  bootstrapped: boolean;
  mode?: SharedSpaceMirrorMode;
}

/** save replaces the complete snapshot in one durable atomic commit. */
export interface SharedSpaceMirrorDurableStore {
  load(): SharedSpaceMirrorPersistedState | null | Promise<SharedSpaceMirrorPersistedState | null>;
  save(state: SharedSpaceMirrorPersistedState): void | Promise<void>;
}

export interface SharedSpaceMirrorRunnerOptions {
  sourceSession: SharedSpaceMirrorSession;
  sharedSession: SharedSpaceMirrorSession;
  config: SharedSpaceMirrorConfig;
  store: SharedSpaceMirrorDurableStore;
  mode?: SharedSpaceMirrorMode;
  resolveScope?: (
    input: SharedSpaceMirrorScopeResolverInput,
  ) => SharedSpaceMirrorScope | void | Promise<SharedSpaceMirrorScope | void>;
  onError?: (error: Error) => void;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function opposite(direction: SharedSpaceMirrorDirection): SharedSpaceMirrorDirection {
  return direction === "source-to-shared" ? "shared-to-source" : "source-to-shared";
}

function initialScope(config: SharedSpaceMirrorConfig): SharedSpaceMirrorScope {
  return clone({
    sharedNodeIds: config.sharedNodeIds,
    supportIds: config.supportIds,
    ...(config.assetIds !== undefined ? { assetIds: config.assetIds } : {}),
    ...(config.assetMetadata !== undefined ? { assetMetadata: config.assetMetadata } : {}),
    ...(config.propertyValueTypes !== undefined ? { propertyValueTypes: config.propertyValueTypes } : {}),
  });
}

function initialState(config: SharedSpaceMirrorConfig, mode: SharedSpaceMirrorMode): SharedSpaceMirrorPersistedState {
  return {
    version: 1,
    mirror: createSharedSpaceMirrorState(),
    scope: initialScope(config),
    cursors: { source: null, shared: null },
    incoming: [],
    outgoing: [],
    rejected: {},
    nextSequence: 0,
    bootstrapped: false,
    mode,
  };
}

export class SharedSpaceMirrorRunner {
  private state: SharedSpaceMirrorPersistedState;
  private readonly mode: SharedSpaceMirrorMode;
  private changeCounter = 0;
  private tail: Promise<void> = Promise.resolve();
  private started = false;
  private flushAgain = false;
  private automaticFlush: Promise<void> | null = null;
  private unsubscribe: Array<() => void> = [];

  static async open(options: SharedSpaceMirrorRunnerOptions): Promise<SharedSpaceMirrorRunner> {
    const persisted = await options.store.load();
    if (persisted !== null && persisted.version !== 1) {
      throw new Error(`unsupported shared-space mirror runner state version ${String(persisted.version)}`);
    }
    const state = persisted ?? initialState(options.config, options.mode ?? "read-write");
    if (persisted === null) await options.store.save(clone(state));
    return new SharedSpaceMirrorRunner(options, state);
  }

  private constructor(
    private readonly options: SharedSpaceMirrorRunnerOptions,
    persisted: SharedSpaceMirrorPersistedState,
  ) {
    this.state = clone(persisted);
    this.mode = options.mode ?? persisted.mode ?? "read";
  }

  getState(): SharedSpaceMirrorPersistedState {
    return clone(this.state);
  }

  getRejectedInputs(): SharedSpaceMirrorRejectedInput[] {
    return Object.values(this.state.rejected)
      .sort((a, b) => a.sequence - b.sequence)
      .map(clone);
  }

  enqueueSource(envelope: Envelope): Promise<void> {
    return this.enqueue("source-to-shared", envelope);
  }

  enqueueShared(envelope: Envelope): Promise<void> {
    return this.enqueue("shared-to-source", envelope);
  }

  enqueue(direction: SharedSpaceMirrorDirection, envelope: Envelope): Promise<void> {
    return this.exclusive(async () => {
      await this.enqueueInternal(direction, envelope);
    });
  }

  async bootstrap(
    projection: SharedSpaceMirrorBootstrapProjection,
    createEnvelope: (input: SharedSpaceMirrorBootstrapEnvelopeInput) => Envelope,
  ): Promise<void> {
    return this.exclusive(async () => {
      if (!this.state.bootstrapped) {
        if (
          this.state.incoming.length > 0 ||
          this.state.outgoing.length > 0 ||
          Object.keys(this.state.mirror.operations).length > 0
        ) {
          throw new Error("shared-space bootstrap must run before live mirroring");
        }
        const plan = planSharedSpaceBootstrap(projection, this.effectiveConfig(), createEnvelope, this.state.mirror);
        await this.commit((draft) => {
          draft.mirror = plan.state;
          draft.outgoing = plan.operations.map((operation) => ({
            sequence: draft.nextSequence++,
            direction: "source-to-shared",
            inputId: operation.inputId,
            envelope: clone(operation.envelope),
          }));
          draft.bootstrapped = true;
        });
      }
      await this.flushInternal();
    });
  }

  flush(): Promise<void> {
    return this.exclusive(() => this.flushInternal());
  }

  refreshScope(scope: SharedSpaceMirrorScope): Promise<void> {
    return this.exclusive(async () => {
      await this.commit((draft) => {
        draft.scope = clone(scope);
      });
    });
  }

  /** Persist incremental resolver progress while this runner already owns the flush queue. */
  checkpointScope(scope: SharedSpaceMirrorScope): Promise<void> {
    return this.commit((draft) => {
      draft.scope = clone(scope);
    });
  }

  retryRejected(): Promise<void> {
    return this.exclusive(async () => {
      const rejected = Object.values(this.state.rejected).sort((a, b) => a.sequence - b.sequence);
      if (rejected.length === 0) return;
      await this.commit((draft) => {
        for (const item of rejected) {
          draft.incoming.push({
            sequence: item.sequence,
            direction: item.direction,
            envelope: clone(item.envelope),
          });
          delete draft.rejected[item.envelope.id];
        }
        draft.incoming.sort((a, b) => a.sequence - b.sequence);
      });
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const session of [this.options.sourceSession, this.options.sharedSession]) {
      if (session.subscribe !== undefined) {
        this.unsubscribe.push(session.subscribe(() => this.requestAutomaticFlush()));
      }
    }
    this.requestAutomaticFlush();
  }

  stop(): void {
    this.started = false;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
  }

  whenIdle(): Promise<void> {
    return this.flush();
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run, run);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private effectiveConfig(): SharedSpaceMirrorConfig {
    return {
      ...this.options.config,
      sharedNodeIds: this.state.scope.sharedNodeIds,
      supportIds: this.state.scope.supportIds,
      ...(this.state.scope.assetIds !== undefined ? { assetIds: this.state.scope.assetIds } : {}),
      ...(this.state.scope.assetMetadata !== undefined ? { assetMetadata: this.state.scope.assetMetadata } : {}),
      ...(this.state.scope.propertyValueTypes !== undefined
        ? { propertyValueTypes: this.state.scope.propertyValueTypes }
        : {}),
    };
  }

  private async commit(update: (draft: SharedSpaceMirrorPersistedState) => void): Promise<void> {
    const draft = clone(this.state);
    update(draft);
    await this.options.store.save(clone(draft));
    this.state = draft;
    this.changeCounter += 1;
  }

  private isKnown(direction: SharedSpaceMirrorDirection, inputId: string): boolean {
    if (this.state.incoming.some((item) => item.direction === direction && item.envelope.id === inputId)) {
      return true;
    }
    if (this.state.rejected[inputId]?.direction === direction) return true;
    if (this.state.mirror.operations[inputId]?.direction === direction) return true;
    return this.state.mirror.origins[inputId]?.direction === opposite(direction);
  }

  private async enqueueInternal(direction: SharedSpaceMirrorDirection, envelope: Envelope): Promise<void> {
    if (direction === "shared-to-source" && this.mode === "read") return;
    if (this.isKnown(direction, envelope.id)) return;
    await this.commit((draft) => {
      draft.incoming.push({
        sequence: draft.nextSequence++,
        direction,
        envelope: clone(envelope),
      });
    });
  }

  private async pull(direction: SharedSpaceMirrorDirection): Promise<void> {
    const source = direction === "source-to-shared";
    const session = source ? this.options.sourceSession : this.options.sharedSession;
    const cursor = source ? this.state.cursors.source : this.state.cursors.shared;
    const page = await session.catchUp(cursor);
    if (page.envelopes.length > 0 && page.nextCursor === cursor) {
      throw new Error(`${source ? "source" : "shared"} session returned new envelopes without advancing its cursor`);
    }
    const additions = page.envelopes.filter(
      (envelope) =>
        !(direction === "shared-to-source" && this.mode === "read") && !this.isKnown(direction, envelope.id),
    );
    if (additions.length === 0 && page.nextCursor === cursor) return;
    await this.commit((draft) => {
      for (const envelope of additions) {
        draft.incoming.push({
          sequence: draft.nextSequence++,
          direction,
          envelope: clone(envelope),
        });
      }
      if (source) draft.cursors.source = page.nextCursor;
      else draft.cursors.shared = page.nextCursor;
    });
  }

  private async processIncoming(): Promise<void> {
    while (this.state.incoming.length > 0) {
      const item = this.state.incoming[0]!;
      if (item.direction === "shared-to-source" && this.mode === "read") {
        await this.commit((draft) => {
          draft.incoming.shift();
        });
        continue;
      }

      const resolved = await this.options.resolveScope?.({
        direction: item.direction,
        envelope: clone(item.envelope),
        scope: clone(this.state.scope),
      });
      if (resolved !== undefined) {
        await this.commit((draft) => {
          draft.scope = clone(resolved);
        });
      }

      let plan;
      try {
        plan = planSharedSpaceMirror(item.direction, item.envelope, this.effectiveConfig(), this.state.mirror);
      } catch (error) {
        if (!(error instanceof SharedSpaceMirrorError)) throw error;
        await this.commit((draft) => {
          draft.incoming.shift();
          draft.rejected[item.envelope.id] = {
            sequence: item.sequence,
            direction: item.direction,
            envelope: clone(item.envelope),
            code: error.code,
            message: error.message,
          };
        });
        this.options.onError?.(error);
        continue;
      }

      await this.commit((draft) => {
        draft.incoming.shift();
        if (plan.kind === "converted") {
          draft.mirror = plan.state;
          draft.outgoing.push({
            sequence: draft.nextSequence++,
            direction: item.direction,
            inputId: item.envelope.id,
            envelope: clone(plan.envelope),
          });
        }
      });
    }
  }

  private async submitOutgoing(): Promise<void> {
    while (this.state.outgoing.length > 0) {
      const item = this.state.outgoing[0]!;
      const session =
        item.direction === "source-to-shared" ? this.options.sharedSession : this.options.sourceSession;
      await session.submit(clone(item.envelope));
      await this.commit((draft) => {
        draft.outgoing.shift();
      });
    }
  }

  private async flushInternal(): Promise<void> {
    try {
      for (;;) {
        const startingChange = this.changeCounter;
        await this.processIncoming();
        await this.submitOutgoing();
        await this.pull("source-to-shared");
        await this.pull("shared-to-source");
        await this.processIncoming();
        await this.submitOutgoing();
        await this.options.sourceSession.flush();
        await this.options.sharedSession.flush();
        await this.pull("source-to-shared");
        await this.pull("shared-to-source");
        await this.processIncoming();
        await this.submitOutgoing();
        if (this.changeCounter === startingChange) return;
      }
    } catch (error) {
      const failure = asError(error);
      this.options.onError?.(failure);
      throw failure;
    }
  }

  private requestAutomaticFlush(): void {
    if (!this.started) return;
    if (this.automaticFlush !== null) {
      this.flushAgain = true;
      return;
    }
    this.automaticFlush = this.flush()
      .catch((error: unknown) => {
        this.options.onError?.(asError(error));
      })
      .finally(() => {
        this.automaticFlush = null;
        if (this.flushAgain) {
          this.flushAgain = false;
          this.requestAutomaticFlush();
        }
      });
  }
}

export function createSharedSpaceMirrorRunner(
  options: SharedSpaceMirrorRunnerOptions,
): Promise<SharedSpaceMirrorRunner> {
  return SharedSpaceMirrorRunner.open(options);
}
