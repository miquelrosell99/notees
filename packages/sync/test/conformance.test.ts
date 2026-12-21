import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { Clock, importWorkspaceKey, type Envelope, type WireEnvelope } from "@notees/protocol";
import {
  EnvelopeValidationError,
  Store,
  computeProjectionSemanticDigest,
} from "@notees/store";

import {
  SyncEngine,
  keyCryptoProvider,
  type CatchUpResponse,
  type SendBatchResult,
  type SnapshotMeta,
  type Transport,
} from "../src/index.js";

const corpusDir = join(dirname(fileURLToPath(import.meta.url)), "../../protocol/conformance/sync");

interface DispositionExpected {
  id: string;
  kind: string;
  errorClass: string;
}

interface VectorExpected {
  cursorSeq: number;
  restoreEpoch: number;
  projectionHealth: string;
  projectionHealthAtRelayEnd: string;
  semanticDigest: string;
  dispositions: DispositionExpected[];
  pendingDependencyIds: string[];
  outbox: Array<{ id: string; stateClass: string }>;
  relay: {
    savedEnvelopeIdsInSeqOrder: string[];
    prunedEnvelopeCount: number;
    latestSeqAtEnd: number;
  };
  error: { code: string } | null;
}

interface SyncVector {
  vectorVersion: number;
  id: string;
  title: string;
  siblingGroup?: string;
  workspaceId: string;
  actorId: string;
  keyB64u: string;
  clientConfig: { catchUpLimit: number; applySubBatchSize: number; useSnapshotOnPull: boolean };
  snapshot: { upToSeq: number; canonicalB64: string } | null;
  initialEnvelopes: Envelope[];
  midPullAppend: { afterSeqServedAtLeast: number; envelopes: Envelope[] } | null;
  tamperEnvelopeIds: string[];
  crashBeforeServingBeyondSeq: number | null;
  followUpPull: boolean;
  expected: VectorExpected;
  expectedUpload: { snapshotUploadCount: number; snapshotUploadsAllowed: boolean };
  expectedAfterFirstPull?: { cursorSeq: number; projectionHealth: string; projectionHealthAtRelayEnd: string };
  expectedOnReopenBeforePull?: { cursorSeq: number; pendingDependencyCount: number };
}

function readCorpus(): { manifest: { count: number; vectors: Array<{ id: string; file: string; sha256: string }> }; vectors: SyncVector[] } {
  const manifest = JSON.parse(readFileSync(join(corpusDir, "manifest.json"), "utf8")) as {
    count: number;
    vectors: Array<{ id: string; file: string; sha256: string }>;
  };
  const diskJson = readdirSync(corpusDir).filter((f) => f.endsWith(".json") && f !== "manifest.json");
  expect(manifest.count).toBe(manifest.vectors.length);
  expect(diskJson.length).toBe(manifest.count);

  const vectors: SyncVector[] = [];
  const ids = new Set<string>();
  for (const entry of manifest.vectors) {
    expect(ids.has(entry.id)).toBe(false);
    ids.add(entry.id);
    const bytes = readFileSync(join(corpusDir, entry.file));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(entry.sha256);
    const vec = JSON.parse(bytes.toString("utf8")) as SyncVector;
    expect(vec.vectorVersion).toBe(1);
    expect(vec.id).toBe(entry.id);
    vectors.push(vec);
  }
  expect(ids.size).toBe(vectors.length);
  return { manifest, vectors };
}

function tamperWire(wire: WireEnvelope): WireEnvelope {
  const slot = wire.payload.$e;
  const first = slot.ct.startsWith("A") ? "B" : "A";
  return { ...wire, payload: { $e: { ...slot, ct: `${first}${slot.ct.slice(1)}` } } };
}

interface FakeRelayState {
  rows: Array<{ seq: number; wire: WireEnvelope }>;
  nextSeq: number;
  snapshotBlob: Uint8Array | null;
  snapshotUpToSeq: number | null;
  snapshotStoreSchemaVersion: number | null;
  snapshotKeyEpoch: number;
  snapshotIdSeq: number;
  uploadsCount: number;
  parts: Map<string, Map<number, Uint8Array>>;
}

async function initRelayState(vec: SyncVector, seal: (env: Envelope) => Promise<WireEnvelope>, sealSnap: (b: Uint8Array) => Promise<Uint8Array>): Promise<FakeRelayState> {
  const rows: Array<{ seq: number; wire: WireEnvelope }> = [];
  for (let i = 0; i < vec.initialEnvelopes.length; i++) {
    rows.push({ seq: i + 1, wire: await seal(vec.initialEnvelopes[i]!) });
  }
  const hasSnap = vec.snapshot !== null;
  return {
    rows,
    nextSeq: rows.length,
    snapshotBlob: hasSnap ? await sealSnap(new Uint8Array(Buffer.from(vec.snapshot!.canonicalB64, "base64"))) : null,
    snapshotUpToSeq: hasSnap ? vec.snapshot!.upToSeq : null,
    snapshotStoreSchemaVersion: hasSnap ? 1 : null,
    snapshotKeyEpoch: 0,
    snapshotIdSeq: 1,
    uploadsCount: 0,
    parts: new Map(),
  };
}

function buildTransport(vec: SyncVector, state: FakeRelayState, crypto: ReturnType<typeof keyCryptoProvider>, crashEnabled: boolean): Transport {
  const tamperSet = new Set(vec.tamperEnvelopeIds);
  const relayLatestSeq = (): number => (state.rows.length === 0 ? 0 : Math.max(...state.rows.map((r) => r.seq)));

  const transport: Transport = {
    async sendBatch(envelopes: WireEnvelope[]): Promise<SendBatchResult> {
      const savedIds: string[] = [];
      for (const w of envelopes) {
        savedIds.push(w.id);
        if (!state.rows.some((r) => r.wire.id === w.id)) {
          state.nextSeq += 1;
          state.rows.push({ seq: state.nextSeq, wire: w });
        }
      }
      return { savedCount: savedIds.length, savedIds } as SendBatchResult;
    },
    async getSnapshotMeta(): Promise<SnapshotMeta> {
      return {
        snapshotId: state.snapshotBlob !== null ? `snap-${state.snapshotIdSeq}` : "",
        hasSnapshot: state.snapshotBlob !== null,
        restoreEpoch: 0,
        upToSeq: state.snapshotUpToSeq,
        keyEpoch: state.snapshotKeyEpoch,
        sealed: state.snapshotBlob !== null,
        storeSchemaVersion: state.snapshotStoreSchemaVersion,
        prunedEnvelopeCount: 0,
        oldestSeq: state.rows.length > 0 ? 1 : null,
        legacyEnvelopeCount: 0,
        legacyMaxSeq: 0,
        latestSeq: relayLatestSeq(),
      };
    },
    async getSnapshotData(): Promise<Uint8Array> {
      if (state.snapshotBlob === null) throw new Error("no snapshot on fake relay");
      return state.snapshotBlob.slice();
    },
    async catchUp(afterSeq = 0, limit = 1000): Promise<CatchUpResponse> {
      if (
        crashEnabled &&
        vec.crashBeforeServingBeyondSeq !== null &&
        afterSeq >= vec.crashBeforeServingBeyondSeq
      ) {
        throw Object.assign(new Error("simulated process crash before serving page"), { name: "SimulatedCrashError" });
      }
      const remaining = state.rows.filter((r) => r.seq > afterSeq).sort((a, b) => a.seq - b.seq);
      const pageRows = remaining.slice(0, limit);
      const nextAfterSeq = pageRows.length > 0 ? pageRows[pageRows.length - 1]!.seq : null;
      const seqs: Record<string, number> = {};
      const envelopes: WireEnvelope[] = [];
      for (const row of pageRows) {
        seqs[row.wire.id] = row.seq;
        envelopes.push(tamperSet.has(row.wire.id) ? tamperWire(row.wire) : row.wire);
      }
      const resp: CatchUpResponse = {
        envelopes,
        nextAfterSeq,
        hasMore: remaining.length > pageRows.length,
        totalRemaining: remaining.length,
        restoreEpoch: 0,
        seqs,
      };
      if (
        vec.midPullAppend !== null &&
        nextAfterSeq !== null &&
        nextAfterSeq >= vec.midPullAppend.afterSeqServedAtLeast &&
        !midPullAppendedFlags.has(state)
      ) {
        midPullAppendedFlags.add(state);
        for (const env of vec.midPullAppend.envelopes) {
          state.nextSeq += 1;
          state.rows.push({ seq: state.nextSeq, wire: await crypto.encryptEnvelope(env) });
        }
      }
      return resp;
    },
    async uploadSnapshot(bytes: Uint8Array, upToSeq: number, keyEpoch = 0, storeSchemaVersion?: number): Promise<void> {
      state.uploadsCount += 1;
      state.snapshotBlob = bytes.slice();
      state.snapshotUpToSeq = upToSeq;
      state.snapshotStoreSchemaVersion = storeSchemaVersion ?? null;
      state.snapshotKeyEpoch = keyEpoch;
      state.snapshotIdSeq += 1;
    },
    async uploadSnapshotPart(bytes: Uint8Array, uploadId: string, index: number): Promise<void> {
      let m = state.parts.get(uploadId);
      if (!m) {
        m = new Map();
        state.parts.set(uploadId, m);
      }
      m.set(index, bytes.slice());
    },
    async commitSnapshot(uploadId: string, parts: number, upToSeq: number, keyEpoch = 0, storeSchemaVersion?: number): Promise<void> {
      const m = state.parts.get(uploadId) ?? new Map<number, Uint8Array>();
      const chunks: Buffer[] = [];
      for (let i = 0; i < parts; i++) chunks.push(Buffer.from(m.get(i) ?? new Uint8Array()));
      state.uploadsCount += 1;
      state.snapshotBlob = new Uint8Array(Buffer.concat(chunks));
      state.snapshotUpToSeq = upToSeq;
      state.snapshotStoreSchemaVersion = storeSchemaVersion ?? null;
      state.snapshotKeyEpoch = keyEpoch;
      state.snapshotIdSeq += 1;
      state.parts.delete(uploadId);
    },
  };
  return transport;
}

const midPullAppendedFlags = new WeakSet<FakeRelayState>();

function errorCodeOf(err: unknown): string {
  if (err instanceof EnvelopeValidationError) return "envelope_validation";
  if (typeof err === "object" && err !== null && (err as { name?: string }).name === "ZodError") {
    return "envelope_validation";
  }
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && (code === "decrypt_failed" || code.startsWith("checkpoint_"))) return code;
  return "unexpected_error";
}

function outboxStateClass(state: string): string {
  if (state === "failed") return "retry_scheduled";
  if (state === "quarantined") return "quarantined";
  return "pending";
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runVector(vec: SyncVector): Promise<void> {
  const key = await importWorkspaceKey(new Uint8Array(Buffer.from(vec.keyB64u, "base64url")));
  const crypto = keyCryptoProvider(key);
  const state = await initRelayState(vec, (e) => crypto.encryptEnvelope(e), (b) => crypto.encryptSnapshot(b));

  const dir = mkdtempSync(join(tmpdir(), "notees-sync-conf-"));
  tempDirs.push(dir);
  const storePath = join(dir, "projection.db");

  let crashEnabled = vec.crashBeforeServingBeyondSeq !== null;
  const openSession = () => {
    const store = Store.openFile(storePath);
    const transport = buildTransport(vec, state, crypto, crashEnabled);
    const engine = new SyncEngine(store, transport, new Clock(vec.workspaceId), {
      crypto,
      workspaceId: vec.workspaceId,
      catchUpLimit: vec.clientConfig.catchUpLimit,
      applySubBatchSize: vec.clientConfig.applySubBatchSize,
      snapshotUploadMinIntervalMs: 0,
    });
    return { store, engine };
  };

  let session = openSession();
  let pullError: unknown = null;
  let lastPullCompleted = false;
  const pullOpts = { ignoreSnapshot: !vec.clientConfig.useSnapshotOnPull };

  try {
    try {
      await session.engine.pull(pullOpts);
      lastPullCompleted = true;
    } catch (err) {
      if ((err as { name?: string })?.name === "SimulatedCrashError") {
        // Reopen on same durable projection file and shared relay state.
        session.store.close();
        crashEnabled = false;
        session = openSession();
        if (vec.expectedOnReopenBeforePull !== undefined) {
          expect(session.engine.getCursorSeq()).toBe(vec.expectedOnReopenBeforePull.cursorSeq);
          expect(session.engine.getPendingDependencyCount()).toBe(vec.expectedOnReopenBeforePull.pendingDependencyCount);
        }
        try {
          await session.engine.pull(pullOpts);
          lastPullCompleted = true;
        } catch (err2) {
          pullError = err2;
        }
      } else {
        pullError = err;
      }
    }

    if (vec.expectedOnReopenBeforePull !== undefined && vec.crashBeforeServingBeyondSeq === null) {
      throw new Error("expectedOnReopenBeforePull declared without crashBeforeServingBeyondSeq");
    }
    if (vec.crashBeforeServingBeyondSeq !== null && crashEnabled) {
      throw new Error("crash vector did not trigger simulated crash before completion");
    }

    if (vec.expectedAfterFirstPull !== undefined) {
      expect(pullError).toBeNull();
      expect(session.engine.getCursorSeq()).toBe(vec.expectedAfterFirstPull.cursorSeq);
      expect(session.engine.getProjectionHealth()).toBe(vec.expectedAfterFirstPull.projectionHealth);
      expect(session.engine.getProjectionHealth(vec.expected.relay.latestSeqAtEnd)).toBe(
        vec.expectedAfterFirstPull.projectionHealthAtRelayEnd,
      );
    }

    if (vec.followUpPull) {
      expect(pullError).toBeNull();
      try {
        await session.engine.pull(pullOpts);
        lastPullCompleted = true;
      } catch (err) {
        pullError = err;
        lastPullCompleted = false;
      }
    }

    const e = vec.expected;
    expect(pullError === null ? null : { code: errorCodeOf(pullError) }).toEqual(e.error);
    expect(session.engine.getCursorSeq()).toBe(e.cursorSeq);
    expect(session.engine.getRestoreEpoch()).toBe(e.restoreEpoch);
    expect(session.engine.getProjectionHealth()).toBe(e.projectionHealth);
    expect(session.engine.getProjectionHealth(e.relay.latestSeqAtEnd)).toBe(e.projectionHealthAtRelayEnd);

    const digest = computeProjectionSemanticDigest(session.store.database, session.store.canonicalManifest());
    expect(digest).toBe(e.semanticDigest);

    const rows = session.store.remoteDispositions();
    for (const r of rows) {
      expect(r.envelopeJson).not.toBeNull();
      expect(r.legacyPartial).toBe(0);
      expect(r.dispositionKind).toBeTruthy();
      expect(r.errorClass).toBe(r.dispositionKind);
      const full = JSON.parse(r.envelopeJson!) as Envelope;
      expect(full.id).toBe(r.id);
      expect(full.protocolVersion).toBe(4);
      expect(typeof full.deviceId).toBe("string");
      expect(full.timestamp).toBe(r.quarantinedAt);
      expect(r.relaySeq).not.toBeNull();
    }
    const dispositions = rows
      .map((r) => ({ id: r.id, kind: r.dispositionKind!, errorClass: r.errorClass! }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(dispositions).toEqual(e.dispositions);
    expect(session.store.pendingDependencies().map((p) => p.envelopeId).sort()).toEqual(e.pendingDependencyIds);

    const outbox = session.engine
      .getOutboxEntries()
      .map((entry) => ({ id: entry.envelope.id, stateClass: outboxStateClass(entry.state) }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(outbox).toEqual(e.outbox);

    expect([...state.rows].sort((a, b) => a.seq - b.seq).map((r) => r.wire.id)).toEqual(e.relay.savedEnvelopeIdsInSeqOrder);
    expect(state.rows.length).toBeGreaterThan(0);
    const latestSeqAtEnd = Math.max(...state.rows.map((r) => r.seq));
    expect(latestSeqAtEnd).toBe(e.relay.latestSeqAtEnd);
    expect(0).toBe(e.relay.prunedEnvelopeCount);

    expect(state.uploadsCount).toBe(vec.expectedUpload.snapshotUploadCount);
    const unackedOutbox = session.engine.getOutboxEntries().length + session.engine.getParkedCount();
    const allowed =
      lastPullCompleted &&
      session.engine.getProjectionHealth() === "fresh" &&
      session.engine.getVerifiedSeq() >= session.engine.getCursorSeq() &&
      unackedOutbox === 0;
    expect(allowed).toBe(vec.expectedUpload.snapshotUploadsAllowed);
  } finally {
    session.store.close();
  }
}

const { vectors } = readCorpus();

describe("sync & projection conformance corpus (TS reference)", () => {
  it("sibling groups share byte-identical expected blocks", () => {
    const groups = new Map<string, string>();
    for (const v of vectors) {
      if (!v.siblingGroup) continue;
      const enc = JSON.stringify(v.expected);
      const prior = groups.get(v.siblingGroup);
      if (prior !== undefined) expect(enc).toBe(prior);
      groups.set(v.siblingGroup, enc);
    }
  });

  for (const vec of vectors) {
    it(`${vec.id}: ${vec.title}`, async () => {
      await runVector(vec);
    });
  }
});
