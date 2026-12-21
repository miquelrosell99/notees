/**
 * Construction/review generator for `packages/protocol/conformance/sync/*.json`.
 *
 * NOT run by tests or CI. Expected outcomes come from hand-authored contract
 * expectations cross-checked against a pure spec scheduler written from the
 * corpus README rules (never `SyncEngine.pull` / `applyMany` flags /
 * `applyRemoteDeterministic`). `semanticDigest` materializes only the oracle's
 * clean-applied sequence via primitive single-envelope `store.apply` and
 * cross-checks against primitive `applyEnvelope` application on a scratch store.
 *
 * Usage from repo root (after `pnpm --filter @notees/store build`):
 *   node scripts/generate-sync-conformance-vectors.mts
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { newEnvelope, payloadSchemaFor, type Envelope } from "../packages/protocol/dist/index.js";
import {
  EnvelopeValidationError,
  NotFoundError,
  Store,
  StoreError,
  applyEnvelope,
  canonicalSemanticDigest,
  computeProjectionSemanticDigest,
  dispositionErrorClass,
  validateEnvelope,
} from "../packages/store/dist/index.js";
import { betterSqlite3Backend } from "../packages/store/dist/adapters/better-sqlite3.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "packages/protocol/conformance/sync");

const WS = "0192e000-0000-7000-8000-000000000001";
const ACTOR = "0192e000-0000-7000-8000-0000000000a1";
const DEV = "conf-device";
const T0 = 1_735_000_000_000;
const KEY_BYTES = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const KEY_B64U = Buffer.from(KEY_BYTES).toString("base64url");

function uid(n: number): string {
  return `0192e000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
}
function eid(seq: number): string {
  return uid(0x5000 + seq);
}
function txt(s: string): Array<{ type: "text"; text: string }> {
  return [{ type: "text", text: s }];
}

function makeEnv(input: {
  id: string;
  opType: string;
  payload: Record<string, unknown>;
  offset: number;
  hlcLogical?: number;
  affectedNodeIds?: string[];
  deviceId?: string;
  normalize?: boolean;
}): Envelope {
  const raw = {
    ...newEnvelope({
      workspaceId: WS,
      actorId: ACTOR,
      deviceId: input.deviceId ?? DEV,
      client: "web",
      hlc: { physical: T0 + input.offset, logical: input.hlcLogical ?? 0 },
      opType: input.opType,
      payload: input.payload,
      affectedNodeIds: input.affectedNodeIds ?? [],
      timestamp: new Date(T0 + input.offset).toISOString(),
      keyEpoch: 0,
    }),
    id: input.id,
  };
  return input.normalize === false ? (raw as Envelope) : validateEnvelope(raw);
}

function createNode(id: string, title: string, offset: number, opts: { parentId?: string | null; isEmbedded?: boolean } = {}): Envelope {
  return makeEnv({
    id,
    opType: "object.create",
    payload: {
      objectId: id,
      contentAst: txt(title),
      isEmbedded: opts.isEmbedded ?? false,
      ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}),
    },
    offset,
    affectedNodeIds: [id],
  });
}

interface ExpectedBlock {
  cursorSeq: number;
  restoreEpoch: number;
  projectionHealth: string;
  projectionHealthAtRelayEnd: string;
  semanticDigest: string;
  dispositions: Array<{ id: string; kind: string; errorClass: string }>;
  pendingDependencyIds: string[];
  outbox: Array<{ id: string; stateClass: string }>;
  relay: {
    savedEnvelopeIdsInSeqOrder: string[];
    prunedEnvelopeCount: number;
    latestSeqAtEnd: number;
  };
  error: { code: string } | null;
}

interface VectorDef {
  id: string;
  title: string;
  invariantRefs: number[];
  siblingGroup?: string;
  workspaceId: string;
  actorId: string;
  keyB64u: string;
  clientConfig: {
    catchUpLimit: number;
    applySubBatchSize: number;
    useSnapshotOnPull: boolean;
  };
  snapshot: { upToSeq: number; canonicalB64: string } | null;
  initialEnvelopes: Envelope[];
  midPullAppend: { afterSeqServedAtLeast: number; envelopes: Envelope[] } | null;
  tamperEnvelopeIds: string[];
  crashBeforeServingBeyondSeq: number | null;
  followUpPull: boolean;
  expected: ExpectedBlock;
  expectedUpload: { snapshotUploadCount: number; snapshotUploadsAllowed: boolean };
  expectedAfterFirstPull?: {
    cursorSeq: number;
    projectionHealth: string;
    projectionHealthAtRelayEnd: string;
  };
  expectedOnReopenBeforePull?: { cursorSeq: number; pendingDependencyCount: number };
  // Hand-authored check fields omitted from JSON (cross-checked against oracle):
  handCheck: Omit<ExpectedBlock, "semanticDigest"> & {
    snapshotUploadCount: number;
    snapshotUploadsAllowed: boolean;
    afterFirst?: { cursorSeq: number; projectionHealth: string; projectionHealthAtRelayEnd: string };
    onReopen?: { cursorSeq: number; pendingDependencyCount: number };
  };
}

// --- pure spec scheduler over primitive appliers (independent of engine code) ---

let savepointSeq = 0;

function oracleApplyOne(db: Store["database"], env: Envelope): { ok: true } | { ok: false; error: unknown } {
  const sp = `oracle_sp_${++savepointSeq}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    applyEnvelope(db, env);
    db.exec(`RELEASE ${sp}`);
    return { ok: true };
  } catch (error) {
    db.exec(`ROLLBACK TO ${sp}`);
    db.exec(`RELEASE ${sp}`);
    return { ok: false, error };
  }
}

function isNotFoundErr(e: unknown): e is NotFoundError {
  return e instanceof NotFoundError;
}
function isValidationHalt(e: unknown): boolean {
  return e instanceof EnvelopeValidationError || (typeof e === "object" && e !== null && (e as { name?: unknown }).name === "ZodError");
}

function runSpecOracle(v: VectorDef): {
  finalExpected: ExpectedBlock;
  finalUpload: { snapshotUploadCount: number; snapshotUploadsAllowed: boolean };
  afterFirst?: { cursorSeq: number; projectionHealth: string; projectionHealthAtRelayEnd: string };
  onReopen?: { cursorSeq: number; pendingDependencyCount: number };
} {
  const snapBytes = v.snapshot ? Buffer.from(v.snapshot.canonicalB64, "base64") : null;
  const os = Store.open(betterSqlite3Backend());
  const cleanOrderForDigest: Envelope[] = [];
  let cleanOrderForFreshApply: Envelope[] = [];
  let processedIds = new Set<string>();
  let pending = new Map<string, { env: Envelope; seq: number; lastError: string }>();
  let dispositionsMap = new Map<string, { id: string; kind: string; errorClass: string }>();
  let relayRows: Array<{ seq: number; env: Envelope }> = v.initialEnvelopes.map((env, i) => ({ seq: i + 1, env }));
  let nextSeq = relayRows.length;
  let cursorSeq = 0;
  let verifiedSeq = 0;
  let uploadedSnapshotSeq: number | null = null;
  let relayHasSnapshot = v.snapshot !== null;
  let relaySnapshotUpToSeq: number | null = v.snapshot ? v.snapshot.upToSeq : null;
  let snapshotUploadCount = 0;
  let lastObservedHeadSeq: number | null = null; // per engine instance memory
  let lastObservedRestoreEpoch: number | null = null;
  let appended = false;
  let crashed = false;
  const tamperSet = new Set(v.tamperEnvelopeIds);

  const relayLatestSeq = (): number => (relayRows.length === 0 ? 0 : Math.max(...relayRows.map((r) => r.seq)));

  const drainFixpoint = (): void => {
    for (;;) {
      const rows = [...pending.values()].sort((a, b) => a.seq - b.seq || (a.env.id < b.env.id ? -1 : a.env.id > b.env.id ? 1 : 0));
      if (rows.length === 0) return;
      let progress = false;
      for (const row of rows) {
        if (processedIds.has(row.env.id)) {
          pending.delete(row.env.id);
          progress = true;
          continue;
        }
        const r = oracleApplyOne(os.database, row.env);
        if (r.ok) {
          processedIds.add(row.env.id);
          pending.delete(row.env.id);
          cleanOrderForDigest.push(row.env);
          cleanOrderForFreshApply.push(row.env);
          progress = true;
        } else if (isValidationHalt(r.error)) {
          throw new Error(`vector ${v.id}: unexpected validation halt during dependency drain`);
        } else if (isNotFoundErr(r.error)) {
          row.lastError = r.error.message;
          continue;
        } else if (r.error instanceof StoreError) {
          const cls = dispositionErrorClass(r.error);
          dispositionsMap.set(row.env.id, { id: row.env.id, kind: cls, errorClass: cls });
          pending.delete(row.env.id);
          processedIds.add(row.env.id);
          progress = true;
        } else {
          throw r.error;
        }
      }
      if (!progress) return;
    }
  };

  const healthAt = (target: number | null): string => {
    if (pending.size > 0) return "behind";
    if (target === null || cursorSeq < target) return "behind";
    if (dispositionsMap.size > 0) return "quarantined";
    return "fresh";
  };

  const fetchPage = (afterSeq: number, limit: number) => {
    const remaining = relayRows.filter((r) => r.seq > afterSeq).sort((a, b) => a.seq - b.seq);
    const slice = remaining.slice(0, limit);
    const nextAfterSeq = slice.length > 0 ? slice[slice.length - 1]!.seq : null;
    const resp = {
      envelopes: slice.map((r) => r.env),
      nextAfterSeq,
      hasMore: remaining.length > slice.length,
      totalRemaining: remaining.length,
      seqs: Object.fromEntries(slice.map((r) => [r.env.id, r.seq])) as Record<string, number>,
      restoreEpoch: 0,
    };
    if (v.midPullAppend && !appended && nextAfterSeq !== null && nextAfterSeq >= v.midPullAppend.afterSeqServedAtLeast) {
      appended = true;
      for (const env of v.midPullAppend.envelopes) {
        nextSeq += 1;
        relayRows.push({ seq: nextSeq, env });
      }
    }
    return resp;
  };

  const simulateOnePull = (): { haltedError: { code: string } | null; crashedOut: boolean } => {
    const metaLatestSeq = relayLatestSeq();
    lastObservedRestoreEpoch = 0;
    lastObservedHeadSeq = lastObservedHeadSeq === null ? metaLatestSeq : Math.max(lastObservedHeadSeq, metaLatestSeq);

    const snapshotIsNewer =
      v.clientConfig.useSnapshotOnPull &&
      snapBytes !== null &&
      relayHasSnapshot &&
      (relaySnapshotUpToSeq ?? 0) > cursorSeq;
    if (snapshotIsNewer) {
      os.restoreCanonical(snapBytes!);
      cursorSeq = relaySnapshotUpToSeq ?? 0;
      verifiedSeq = 0;
      processedIds = new Set(
        (os.database.prepare("SELECT id FROM applied_envelope").all() as Array<{ id: string }>).map((r) => r.id),
      );
      pending = new Map();
      dispositionsMap = new Map();
      cleanOrderForFreshApply = [];
      if (lastObservedHeadSeq === null || cursorSeq > lastObservedHeadSeq) lastObservedHeadSeq = cursorSeq;
    }

    const catchUpStartCursor = cursorSeq;
    const catchUpStartVerified = verifiedSeq;

    for (;;) {
      if (v.crashBeforeServingBeyondSeq !== null && !crashed && cursorSeq >= v.crashBeforeServingBeyondSeq) {
        crashed = true;
        return { haltedError: null, crashedOut: true };
      }
      const page = fetchPage(cursorSeq, v.clientConfig.catchUpLimit);
      lastObservedRestoreEpoch = page.restoreEpoch;
      const pageStart = cursorSeq;

      if (page.envelopes.length > 0) {
        // Whole-page preflight: decrypt (tamper ids) then envelope/payload schema.
        let preflightErrorCode: string | null = null;
        for (const env of page.envelopes) {
          if (tamperSet.has(env.id)) {
            preflightErrorCode = "decrypt_failed";
            break;
          }
        }
        if (preflightErrorCode === null) {
          for (const env of page.envelopes) {
            try {
              validateEnvelope(env);
            } catch (e) {
              if (e instanceof EnvelopeValidationError || isValidationHalt(e)) {
                preflightErrorCode = "envelope_validation";
                break;
              }
              throw e;
            }
          }
        }
        if (preflightErrorCode !== null) {
          // Cursor unchanged at pageStart; zero page envelopes applied; health against observed head.
          void lastObservedRestoreEpoch;
          return { haltedError: { code: preflightErrorCode }, crashedOut: false };
        }

        const sorted = [...page.envelopes].sort((a, b) => {
          const sa = page.seqs[a.id] ?? pageStart + 1;
          const sb = page.seqs[b.id] ?? pageStart + 1;
          return sa - sb || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        });
        for (const env of sorted) {
          if (processedIds.has(env.id)) continue;
          const seq = page.seqs[env.id] ?? pageStart + 1;
          const r = oracleApplyOne(os.database, env);
          if (r.ok) {
            processedIds.add(env.id);
            cleanOrderForDigest.push(env);
            cleanOrderForFreshApply.push(env);
            drainFixpoint();
          } else if (isNotFoundErr(r.error)) {
            pending.set(env.id, { env, seq, lastError: r.error.message });
          } else if (isValidationHalt(r.error)) {
            throw new Error(`vector ${v.id}: validation halt escaped preflight`);
          } else if (r.error instanceof StoreError) {
            const cls = dispositionErrorClass(r.error);
            dispositionsMap.set(env.id, { id: env.id, kind: cls, errorClass: cls });
            processedIds.add(env.id);
          } else {
            throw r.error;
          }
        }
      }

      const next = page.nextAfterSeq;
      if (next !== null && next > cursorSeq) {
        cursorSeq = next;
        const pendingUpToCursor = [...pending.values()].filter((p) => p.seq <= cursorSeq).length;
        if (verifiedSeq >= pageStart && dispositionsMap.size === 0 && pendingUpToCursor === 0) {
          verifiedSeq = cursorSeq;
        }
        if (lastObservedHeadSeq === null || cursorSeq > lastObservedHeadSeq) lastObservedHeadSeq = cursorSeq;
      }
      if (!page.hasMore || next === null) break;
    }

    drainFixpoint();
    const remaining = [...pending.values()].sort((a, b) => a.seq - b.seq || a.env.id.localeCompare(b.env.id));
    for (const row of remaining) {
      if (!processedIds.has(row.env.id)) {
        dispositionsMap.set(row.env.id, { id: row.env.id, kind: "not_found_unresolved", errorClass: "not_found_unresolved" });
        processedIds.add(row.env.id);
      }
      pending.delete(row.env.id);
    }
    if (
      catchUpStartVerified >= catchUpStartCursor &&
      verifiedSeq < cursorSeq &&
      dispositionsMap.size === 0 &&
      pending.size === 0
    ) {
      verifiedSeq = cursorSeq;
    }

    // Upload gate (unacked outbox is 0 in this corpus).
    const obsHealth = healthAt(lastObservedHeadSeq);
    const gateOpen = obsHealth === "fresh" && verifiedSeq >= cursorSeq;
    const newerThanServer = !relayHasSnapshot || cursorSeq > (relaySnapshotUpToSeq ?? 0);
    const newerThanUploaded = uploadedSnapshotSeq === null || cursorSeq > uploadedSnapshotSeq;
    if (gateOpen && newerThanServer && newerThanUploaded) {
      snapshotUploadCount += 1;
      uploadedSnapshotSeq = cursorSeq;
      relayHasSnapshot = true;
      relaySnapshotUpToSeq = cursorSeq;
    }
    return { haltedError: null, crashedOut: false };
  };

  let lastPullCompleted = false;
  let lastPullError: { code: string } | null = null;
  let afterFirst: VectorDef["expectedAfterFirstPull"];
  let onReopen: VectorDef["expectedOnReopenBeforePull"];

  const totalPulls = v.followUpPull ? 2 : 1;
  let pullIndex = 0;
  let reopened = false;
  while (pullIndex < totalPulls) {
    const r = simulateOnePull();
    if (r.crashedOut) {
      if (reopened) throw new Error(`vector ${v.id}: simulated crash fired more than once`);
      reopened = true;
      // Fresh engine instance memory on reopen; committed projection + outbox persist.
      lastObservedHeadSeq = null;
      lastObservedRestoreEpoch = null;
      onReopen = { cursorSeq, pendingDependencyCount: pending.size };
      continue;
    }
    pullIndex += 1;
    lastPullCompleted = r.haltedError === null;
    lastPullError = r.haltedError;
    if (pullIndex === 1 && totalPulls > 1) {
      const targetEnd = relayLatestSeq();
      afterFirst = {
        cursorSeq,
        projectionHealth: healthAt(lastObservedHeadSeq),
        projectionHealthAtRelayEnd: healthAt(targetEnd),
      };
    }
  }

  // Materialize oracle clean sequence on a fresh store via primitive store.apply for cross-check.
  const verify = Store.open(betterSqlite3Backend());
  if (v.snapshot && v.clientConfig.useSnapshotOnPull && v.snapshot.upToSeq > 0) {
    // Only restore when oracle restored it (cursor at snapshot restore time < upToSeq — always from initial 0).
    verify.restoreCanonical(Buffer.from(v.snapshot.canonicalB64, "base64"));
  }
  for (const env of cleanOrderForFreshApply) {
    verify.apply(env);
  }
  const manifest = os.canonicalManifest();
  const digestA = computeProjectionSemanticDigest(os.database, manifest);
  const digestB = computeProjectionSemanticDigest(verify.database, manifest);
  verify.close();
  if (digestA !== digestB) {
    throw new Error(`vector ${v.id}: oracle scheduling store digest (${digestA}) != fresh materialization digest (${digestB})`);
  }

  const finalRelayMaxSeq = relayLatestSeq();
  const dispositions = [...dispositionsMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const pendingDependencyIds = [...pending.keys()].sort();
  const savedEnvelopeIdsInSeqOrder = [...relayRows].sort((a, b) => a.seq - b.seq).map((r) => r.env.id);

  const finalExpected: ExpectedBlock = {
    cursorSeq,
    restoreEpoch: 0,
    projectionHealth: healthAt(lastObservedHeadSeq),
    projectionHealthAtRelayEnd: healthAt(finalRelayMaxSeq),
    semanticDigest: digestA,
    dispositions,
    pendingDependencyIds,
    outbox: [],
    relay: {
      savedEnvelopeIdsInSeqOrder,
      prunedEnvelopeCount: 0,
      latestSeqAtEnd: finalRelayMaxSeq,
    },
    error: lastPullError,
  };
  const finalUpload = {
    snapshotUploadCount,
    snapshotUploadsAllowed: lastPullCompleted && finalExpected.projectionHealth === "fresh" && verifiedSeq >= cursorSeq,
  };
  void canonicalSemanticDigest;
  void payloadSchemaFor;

  return { finalExpected, finalUpload, afterFirst, onReopen };
}

// --- Vector definitions with hand-authored expected fields cross-checked below ---

function baseDef(partial: Omit<VectorDef, "workspaceId" | "actorId" | "keyB64u">): VectorDef {
  return { ...partial, workspaceId: WS, actorId: ACTOR, keyB64u: KEY_B64U };
}

const defs: VectorDef[] = [];
const add = (v: Omit<VectorDef, "workspaceId" | "actorId" | "keyB64u">): void => {
  defs.push(baseDef(v));
};

// Group 1: cross-page park -> event-driven drain to fixpoint; sibling chunk invariance + snapshot path + crash reopen.
{
  const C = uid(0x201);
  const S = uid(0x501);
  const A = uid(0x101);
  const log = [
    makeEnv({ id: eid(1), opType: "class.create", payload: { classId: C, contentAst: txt("Thing") }, offset: 100, affectedNodeIds: [C] }),
    makeEnv({
      id: eid(2),
      opType: "propertySchema.create",
      payload: { propertySchemaId: S, name: "weight", type: "number", multi: false },
      offset: 200,
      affectedNodeIds: [S],
    }),
    makeEnv({ id: eid(3), opType: "object.update", payload: { objectId: A, contentAst: txt("interim") }, offset: 300, affectedNodeIds: [A] }),
    makeEnv({ id: eid(4), opType: "object.update", payload: { objectId: A, contentAst: txt("final title") }, offset: 400, affectedNodeIds: [A] }),
    createNode(A, "created title", 50),
  ];
  // Snapshot image built from clean prefix seq 1..2 via primitive store.apply.
  const ps = Store.open(betterSqlite3Backend());
  ps.apply(log[0]!);
  ps.apply(log[1]!);
  const snapB64 = Buffer.from(ps.canonicalSnapshot()).toString("base64");
  ps.close();

  const relayIds = log.map((e) => e.id);
  const mkHand = (over: Partial<VectorDef["handCheck"]> = {}): VectorDef["handCheck"] => ({
    cursorSeq: 5,
    restoreEpoch: 0,
    projectionHealth: "fresh",
    projectionHealthAtRelayEnd: "fresh",
    dispositions: [],
    pendingDependencyIds: [],
    outbox: [],
    relay: { savedEnvelopeIdsInSeqOrder: relayIds, prunedEnvelopeCount: 0, latestSeqAtEnd: 5 },
    error: null,
    snapshotUploadCount: 1,
    snapshotUploadsAllowed: true,
    ...over,
  });
  const group = "cross-page-park-drain-invariance";
  const common = {
    siblingGroup: group,
    invariantRefs: [2, 3, 5, 8],
    initialEnvelopes: log,
    snapshot: { upToSeq: 2, canonicalB64: snapB64 },
    midPullAppend: null,
    tamperEnvelopeIds: [],
    followUpPull: false,
  };

  add({
    ...common,
    id: "cross-page-drain-from0-wide-pages",
    title: "From-0 replay across cross-page inverted create/update heals via event-driven drain and publishes a pure checkpoint",
    clientConfig: { catchUpLimit: 10, applySubBatchSize: 50, useSnapshotOnPull: false },
    crashBeforeServingBeyondSeq: null,
    handCheck: mkHand(),
  });
  add({
    ...common,
    id: "cross-page-drain-from0-page-size-one",
    title: "Identical relay prefix with page size 1 and sub-batch 1 converges to byte-identical semantic digest",
    clientConfig: { catchUpLimit: 1, applySubBatchSize: 1, useSnapshotOnPull: false },
    crashBeforeServingBeyondSeq: null,
    handCheck: mkHand(),
  });
  add({
    ...common,
    id: "cross-page-drain-crash-reopen-same-result",
    title: "Simulated crash after committed page 1 (cursor 2) reopens and converges to identical semantic digest and dispositions",
    clientConfig: { catchUpLimit: 2, applySubBatchSize: 1, useSnapshotOnPull: false },
    crashBeforeServingBeyondSeq: 2,
    expectedOnReopenBeforePull: { cursorSeq: 2, pendingDependencyCount: 0 },
    handCheck: mkHand({ onReopen: { cursorSeq: 2, pendingDependencyCount: 0 } }),
  });
  add({
    ...common,
    id: "cross-page-drain-snapshot-shortcut-same-result",
    title: "Snapshot restore at seq 2 plus tail converges to same semantic digest and health; verifiedSeq stays 0 so no re-upload",
    clientConfig: { catchUpLimit: 2, applySubBatchSize: 2, useSnapshotOnPull: true },
    crashBeforeServingBeyondSeq: null,
    handCheck: mkHand({ snapshotUploadCount: 0, snapshotUploadsAllowed: false }),
  });
}

// Group 2: unresolved missing target at head -> not_found_unresolved, quarantined health, no upload; crash/reopen parks durable.
{
  const C = uid(0x201);
  const M = uid(0x199);
  const O = uid(0x102);
  const log = [
    makeEnv({ id: eid(1), opType: "class.create", payload: { classId: C, contentAst: txt("Thing") }, offset: 100, affectedNodeIds: [C] }),
    makeEnv({ id: eid(2), opType: "object.update", payload: { objectId: M, contentAst: txt("never arrives") }, offset: 200, affectedNodeIds: [M] }),
    createNode(O, "present node", 300),
  ];
  const hand: VectorDef["handCheck"] = {
    cursorSeq: 3,
    restoreEpoch: 0,
    projectionHealth: "quarantined",
    projectionHealthAtRelayEnd: "quarantined",
    dispositions: [{ id: eid(2), kind: "not_found_unresolved", errorClass: "not_found_unresolved" }],
    pendingDependencyIds: [],
    outbox: [],
    relay: { savedEnvelopeIdsInSeqOrder: log.map((e) => e.id), prunedEnvelopeCount: 0, latestSeqAtEnd: 3 },
    error: null,
    snapshotUploadCount: 0,
    snapshotUploadsAllowed: false,
  };
  const common = {
    siblingGroup: "unresolved-head-disposition-invariance",
    invariantRefs: [3, 5, 6],
    initialEnvelopes: log,
    snapshot: null,
    midPullAppend: null,
    tamperEnvelopeIds: [],
    followUpPull: false,
    handCheck: hand,
  };
  add({
    ...common,
    id: "unresolved-at-head-limit1",
    title: "Cursor reaches relay head 3 with unresolved NotFound target -> not_found_unresolved disposition, health quarantined, no upload",
    clientConfig: { catchUpLimit: 1, applySubBatchSize: 1, useSnapshotOnPull: false },
    crashBeforeServingBeyondSeq: null,
  });
  add({
    ...common,
    id: "unresolved-at-head-limit3-subbatch2",
    title: "Unresolved NotFound disposition outcome invariant to page size 3 and sub-batch size 2",
    clientConfig: { catchUpLimit: 3, applySubBatchSize: 2, useSnapshotOnPull: false },
    crashBeforeServingBeyondSeq: null,
  });
  add({
    ...common,
    id: "unresolved-park-survives-crash-reopen",
    title: "Parked pending_dependency row survives process crash with full envelope and terminalizes deterministically after reopen",
    clientConfig: { catchUpLimit: 2, applySubBatchSize: 1, useSnapshotOnPull: false },
    crashBeforeServingBeyondSeq: 2,
    expectedOnReopenBeforePull: { cursorSeq: 2, pendingDependencyCount: 1 },
    handCheck: { ...hand, onReopen: { cursorSeq: 2, pendingDependencyCount: 1 } },
  });
}

// Group 3: non-NotFound StoreError dispositions (property_value_shape, move_guard) never halt and never block unrelated ops.
{
  const A = uid(0x101);
  const C = uid(0x102);
  const S = uid(0x501);
  const B = uid(0x103);
  const log = [
    createNode(A, "parent page", 100),
    createNode(C, "child block", 200, { parentId: A, isEmbedded: true }),
    makeEnv({
      id: eid(3),
      opType: "propertySchema.create",
      payload: { propertySchemaId: S, name: "count", type: "number", multi: false },
      offset: 300,
      affectedNodeIds: [S],
    }),
    makeEnv({
      id: eid(4),
      opType: "property.set",
      payload: { objectId: A, propertySchemaId: S, value: "not-a-number" },
      offset: 400,
      affectedNodeIds: [A],
    }),
    makeEnv({
      id: eid(5),
      opType: "object.move",
      payload: { objectId: A, parentId: C },
      offset: 500,
      affectedNodeIds: [A, C],
    }),
    createNode(B, "sibling after dispositions", 600),
  ];
  const disps = [
    { id: eid(4), kind: "property_value_shape", errorClass: "property_value_shape" },
    { id: eid(5), kind: "move_guard", errorClass: "move_guard" },
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  const hand: VectorDef["handCheck"] = {
    cursorSeq: 6,
    restoreEpoch: 0,
    projectionHealth: "quarantined",
    projectionHealthAtRelayEnd: "quarantined",
    dispositions: disps,
    pendingDependencyIds: [],
    outbox: [],
    relay: { savedEnvelopeIdsInSeqOrder: log.map((e) => e.id), prunedEnvelopeCount: 0, latestSeqAtEnd: 6 },
    error: null,
    snapshotUploadCount: 0,
    snapshotUploadsAllowed: false,
  };
  for (const [suffix, limit, sub] of [
    ["page1-sub1", 1, 1],
    ["page2-sub2", 2, 2],
    ["page10-sub4", 10, 4],
  ] as const) {
    add({
      id: `semantic-storeerror-dispositions-${suffix}`,
      title: `Non-NotFound StoreError dispositions (property_value_shape, move_guard) with later good ops still applying (${suffix})`,
      invariantRefs: [3, 5, 6],
      siblingGroup: "semantic-storeerror-dispositions-invariance",
      clientConfig: { catchUpLimit: limit, applySubBatchSize: sub, useSnapshotOnPull: false },
      snapshot: null,
      initialEnvelopes: log,
      midPullAppend: null,
      tamperEnvelopeIds: [],
      crashBeforeServingBeyondSeq: null,
      followUpPull: false,
      handCheck: hand,
    });
  }
}

// Group 4 (pair): missing node-ref value parks via NotFoundError/NodeNotFoundError (property.set value ref existence parity).
{
  const A = uid(0x101);
  const T = uid(0x105);
  const S = uid(0x502);
  const log = [
    makeEnv({
      id: eid(1),
      opType: "propertySchema.create",
      payload: { propertySchemaId: S, name: "owner", type: "object", multi: false },
      offset: 100,
      affectedNodeIds: [S],
    }),
    createNode(A, "carrier", 200),
    makeEnv({
      id: eid(3),
      opType: "property.set",
      payload: { objectId: A, propertySchemaId: S, value: { nodeId: T } },
      offset: 300,
      affectedNodeIds: [A],
    }),
    createNode(T, "referenced target arrives later", 50),
  ];
  const hand: VectorDef["handCheck"] = {
    cursorSeq: 4,
    restoreEpoch: 0,
    projectionHealth: "fresh",
    projectionHealthAtRelayEnd: "fresh",
    dispositions: [],
    pendingDependencyIds: [],
    outbox: [],
    relay: { savedEnvelopeIdsInSeqOrder: log.map((e) => e.id), prunedEnvelopeCount: 0, latestSeqAtEnd: 4 },
    error: null,
    snapshotUploadCount: 1,
    snapshotUploadsAllowed: true,
  };
  for (const [suffix, limit] of [
    ["limit1", 1],
    ["limit4", 4],
  ] as const) {
    add({
      id: `property-ref-park-heal-${suffix}`,
      title: `Missing node-ref property value parks (not shape-quarantined) and drains once target create lands (${suffix})`,
      invariantRefs: [3, 5],
      siblingGroup: "property-ref-park-heal-invariance",
      clientConfig: { catchUpLimit: limit, applySubBatchSize: 1, useSnapshotOnPull: false },
      snapshot: null,
      initialEnvelopes: log,
      midPullAppend: null,
      tamperEnvelopeIds: [],
      crashBeforeServingBeyondSeq: null,
      followUpPull: false,
      handCheck: hand,
    });
  }
}

// Halt on unknown opType after page 1 (cursor stays at page boundary 1, zero dispositions).
{
  const A = uid(0x101);
  const B = uid(0x102);
  const log = [
    createNode(A, "page one node", 100),
    makeEnv({ id: eid(2), opType: "future.unknownOp", payload: {}, offset: 200, normalize: false }),
    createNode(B, "never reached", 300),
  ];
  add({
    id: "halt-unknown-optype-cursor-stays-page-start",
    title: "Unknown opType halts pull fail-loud with envelope_validation at page boundary, zero dispositions, no upload",
    invariantRefs: [1, 3, 5],
    clientConfig: { catchUpLimit: 1, applySubBatchSize: 1, useSnapshotOnPull: false },
    snapshot: null,
    initialEnvelopes: log,
    midPullAppend: null,
    tamperEnvelopeIds: [],
    crashBeforeServingBeyondSeq: null,
    followUpPull: false,
    handCheck: {
      cursorSeq: 1,
      restoreEpoch: 0,
      projectionHealth: "behind",
      projectionHealthAtRelayEnd: "behind",
      dispositions: [],
      pendingDependencyIds: [],
      outbox: [],
      relay: { savedEnvelopeIdsInSeqOrder: log.map((e) => e.id), prunedEnvelopeCount: 0, latestSeqAtEnd: 3 },
      error: { code: "envelope_validation" },
      snapshotUploadCount: 0,
      snapshotUploadsAllowed: false,
    },
  });
}

// Halt on strict payload schema error inside page 1 (limit 2, failure on second envelope -> ZERO page 1 applied).
{
  const A = uid(0x101);
  const log = [
    createNode(A, "would apply if no page preflight", 100),
    makeEnv({
      id: eid(2),
      opType: "object.move",
      payload: { objectId: A, parentId: null, retiredKey: true },
      offset: 200,
      affectedNodeIds: [A],
      normalize: false,
    }),
  ];
  add({
    id: "halt-invalid-payload-preflight-atomic-page",
    title: "Strict payload schema failure in second envelope of page halts before ANY envelope of page applies (cursor 0)",
    invariantRefs: [1, 3, 5],
    clientConfig: { catchUpLimit: 2, applySubBatchSize: 1, useSnapshotOnPull: false },
    snapshot: null,
    initialEnvelopes: log,
    midPullAppend: null,
    tamperEnvelopeIds: [],
    crashBeforeServingBeyondSeq: null,
    followUpPull: false,
    handCheck: {
      cursorSeq: 0,
      restoreEpoch: 0,
      projectionHealth: "behind",
      projectionHealthAtRelayEnd: "behind",
      dispositions: [],
      pendingDependencyIds: [],
      outbox: [],
      relay: { savedEnvelopeIdsInSeqOrder: log.map((e) => e.id), prunedEnvelopeCount: 0, latestSeqAtEnd: 2 },
      error: { code: "envelope_validation" },
      snapshotUploadCount: 0,
      snapshotUploadsAllowed: false,
    },
  });
}

// Halt on decrypt/auth failure (tampered $e.ct) mid-page and at page boundary.
{
  const A = uid(0x101);
  const B = uid(0x102);
  const log = [
    createNode(A, "good base", 100),
    makeEnv({ id: eid(2), opType: "object.update", payload: { objectId: A, contentAst: txt("tampered") }, offset: 200, affectedNodeIds: [A] }),
    createNode(B, "never reached", 300),
  ];
  add({
    id: "halt-decrypt-page2-cursor-at-page-boundary",
    title: "Tampered ciphertext at seq 2 with limit 1 halts decrypt_failed after page 1, cursor 1, zero dispositions",
    invariantRefs: [1, 3],
    clientConfig: { catchUpLimit: 1, applySubBatchSize: 1, useSnapshotOnPull: false },
    snapshot: null,
    initialEnvelopes: log,
    midPullAppend: null,
    tamperEnvelopeIds: [eid(2)],
    crashBeforeServingBeyondSeq: null,
    followUpPull: false,
    handCheck: {
      cursorSeq: 1,
      restoreEpoch: 0,
      projectionHealth: "behind",
      projectionHealthAtRelayEnd: "behind",
      dispositions: [],
      pendingDependencyIds: [],
      outbox: [],
      relay: { savedEnvelopeIdsInSeqOrder: log.map((e) => e.id), prunedEnvelopeCount: 0, latestSeqAtEnd: 3 },
      error: { code: "decrypt_failed" },
      snapshotUploadCount: 0,
      snapshotUploadsAllowed: false,
    },
  });
  add({
    id: "halt-decrypt-second-envelope-preflight-rolls-back-page",
    title: "Tampered ciphertext at seq 2 inside one page of 2 halts decrypt_failed at cursor 0 with zero page-1 writes",
    invariantRefs: [1, 3],
    clientConfig: { catchUpLimit: 2, applySubBatchSize: 1, useSnapshotOnPull: false },
    snapshot: null,
    initialEnvelopes: log,
    midPullAppend: null,
    tamperEnvelopeIds: [eid(2)],
    crashBeforeServingBeyondSeq: null,
    followUpPull: false,
    handCheck: {
      cursorSeq: 0,
      restoreEpoch: 0,
      projectionHealth: "behind",
      projectionHealthAtRelayEnd: "behind",
      dispositions: [],
      pendingDependencyIds: [],
      outbox: [],
      relay: { savedEnvelopeIdsInSeqOrder: log.map((e) => e.id), prunedEnvelopeCount: 0, latestSeqAtEnd: 3 },
      error: { code: "decrypt_failed" },
      snapshotUploadCount: 0,
      snapshotUploadsAllowed: false,
    },
  });
}

// Group: relay advances mid-pull (clean full catch-up when hasMore true) with varied page sizes.
{
  const A = uid(0x101);
  const B = uid(0x102);
  const C = uid(0x103);
  const D = uid(0x104);
  const log = [createNode(A, "A", 100), createNode(B, "B", 200), createNode(C, "C", 300)];
  const appended = [
    createNode(D, "D mid-pull", 400),
    makeEnv({ id: uid(0x6005), opType: "object.update", payload: { objectId: A, contentAst: txt("A edited mid-pull") }, offset: 500, affectedNodeIds: [A] }),
  ];
  const finalIds = [...log.map((e) => e.id), appended[0]!.id, appended[1]!.id];
  const hand: VectorDef["handCheck"] = {
    cursorSeq: 5,
    restoreEpoch: 0,
    projectionHealth: "fresh",
    projectionHealthAtRelayEnd: "fresh",
    dispositions: [],
    pendingDependencyIds: [],
    outbox: [],
    relay: { savedEnvelopeIdsInSeqOrder: finalIds, prunedEnvelopeCount: 0, latestSeqAtEnd: 5 },
    error: null,
    snapshotUploadCount: 1,
    snapshotUploadsAllowed: true,
  };
  for (const limit of [1, 2]) {
    add({
      id: `midpull-head-advance-limit${limit}`,
      title: `Relay appends seq 4..5 mid-pull after serving seq 2; client continues pages to achieved head 5 (limit ${limit})`,
      invariantRefs: [1, 3, 8],
      siblingGroup: "midpull-head-advance-continues",
      clientConfig: { catchUpLimit: limit, applySubBatchSize: 1, useSnapshotOnPull: false },
      snapshot: null,
      initialEnvelopes: log,
      midPullAppend: { afterSeqServedAtLeast: 2, envelopes: appended },
      tamperEnvelopeIds: [],
      crashBeforeServingBeyondSeq: null,
      followUpPull: false,
      handCheck: hand,
    });
  }
  // Variant where append lands after a hasMore:false response snapshot: pull 1 stops at achieved cursor 3 honestly; followUpPull reaches 5.
  add({
    id: "midpull-append-after-last-page-followup-pull",
    title: "Relay advances right after last page snapshot: first pull honestly reports achieved cursor below relay head; second pull reaches head",
    invariantRefs: [1, 3, 8],
    clientConfig: { catchUpLimit: 10, applySubBatchSize: 10, useSnapshotOnPull: false },
    snapshot: null,
    initialEnvelopes: log,
    midPullAppend: { afterSeqServedAtLeast: 2, envelopes: appended },
    tamperEnvelopeIds: [],
    crashBeforeServingBeyondSeq: null,
    followUpPull: true,
    expectedAfterFirstPull: { cursorSeq: 3, projectionHealth: "fresh", projectionHealthAtRelayEnd: "behind" },
    handCheck: {
      ...hand,
      snapshotUploadCount: 2,
      afterFirst: { cursorSeq: 3, projectionHealth: "fresh", projectionHealthAtRelayEnd: "behind" },
    },
  });
}

// --- Execute oracle + cross-check hand-authored expectations, write files ---

mkdirSync(outDir, { recursive: true });
for (const file of readdirSync(outDir)) {
  if (file.endsWith(".json")) rmSync(join(outDir, file));
}

const outFiles: Array<{ id: string; file: string; sha256: string }> = [];
const byGroup = new Map<string, ExpectedBlock>();

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

for (const def of defs) {
  const oracle = runSpecOracle(def);
  const handNoDigest: Omit<ExpectedBlock, "semanticDigest"> = {
    cursorSeq: def.handCheck.cursorSeq,
    restoreEpoch: def.handCheck.restoreEpoch,
    projectionHealth: def.handCheck.projectionHealth,
    projectionHealthAtRelayEnd: def.handCheck.projectionHealthAtRelayEnd,
    dispositions: def.handCheck.dispositions,
    pendingDependencyIds: def.handCheck.pendingDependencyIds,
    outbox: def.handCheck.outbox,
    relay: def.handCheck.relay,
    error: def.handCheck.error,
  };
  const oracleNoDigest: Omit<ExpectedBlock, "semanticDigest"> = (({ semanticDigest: _sd, ...rest }) => rest)(oracle.finalExpected);
  if (!deepEqual(handNoDigest, oracleNoDigest)) {
    console.error(`Vector ${def.id} hand-authored expectations disagree with spec scheduler!`);
    console.error("hand:", JSON.stringify(handNoDigest, null, 2));
    console.error("oracle:", JSON.stringify(oracleNoDigest, null, 2));
    process.exit(1);
  }
  const handUpload = {
    snapshotUploadCount: def.handCheck.snapshotUploadCount,
    snapshotUploadsAllowed: def.handCheck.snapshotUploadsAllowed,
  };
  if (!deepEqual(handUpload, oracle.finalUpload)) {
    console.error(`Vector ${def.id} hand upload expectation mismatch: hand=${JSON.stringify(handUpload)} oracle=${JSON.stringify(oracle.finalUpload)}`);
    process.exit(1);
  }
  if (def.handCheck.afterFirst !== undefined && !deepEqual(def.handCheck.afterFirst, oracle.afterFirst)) {
    console.error(`Vector ${def.id} afterFirst mismatch: hand=${JSON.stringify(def.handCheck.afterFirst)} oracle=${JSON.stringify(oracle.afterFirst)}`);
    process.exit(1);
  }
  if (def.handCheck.onReopen !== undefined && !deepEqual(def.handCheck.onReopen, oracle.onReopen)) {
    console.error(`Vector ${def.id} onReopen mismatch: hand=${JSON.stringify(def.handCheck.onReopen)} oracle=${JSON.stringify(oracle.onReopen)}`);
    process.exit(1);
  }

  if (def.siblingGroup !== undefined) {
    const prior = byGroup.get(def.siblingGroup);
    if (prior !== undefined && !deepEqual(prior, oracle.finalExpected)) {
      console.error(`Vector ${def.id} sibling expected block differs from group ${def.siblingGroup}!`);
      console.error("prior:", JSON.stringify(prior, null, 2));
      console.error("this:", JSON.stringify(oracle.finalExpected, null, 2));
      process.exit(1);
    }
    byGroup.set(def.siblingGroup, oracle.finalExpected);
  }

  const json: Record<string, unknown> = {
    vectorVersion: 1,
    id: def.id,
    title: def.title,
    invariantRefs: def.invariantRefs,
    ...(def.siblingGroup !== undefined ? { siblingGroup: def.siblingGroup } : {}),
    workspaceId: def.workspaceId,
    actorId: def.actorId,
    keyB64u: def.keyB64u,
    clientConfig: def.clientConfig,
    snapshot: def.snapshot,
    initialEnvelopes: def.initialEnvelopes,
    midPullAppend: def.midPullAppend,
    tamperEnvelopeIds: def.tamperEnvelopeIds,
    crashBeforeServingBeyondSeq: def.crashBeforeServingBeyondSeq,
    followUpPull: def.followUpPull,
    expected: oracle.finalExpected,
    expectedUpload: oracle.finalUpload,
    ...(oracle.afterFirst !== undefined ? { expectedAfterFirstPull: oracle.afterFirst } : {}),
    ...(oracle.onReopen !== undefined ? { expectedOnReopenBeforePull: oracle.onReopen } : {}),
  };
  const fileName = `${def.id}.json`;
  const bytes = `${JSON.stringify(json, null, 2)}\n`;
  writeFileSync(join(outDir, fileName), bytes);
  outFiles.push({
    id: def.id,
    file: fileName,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

outFiles.sort((a, b) => a.file.localeCompare(b.file));
const manifest = {
  vectorVersion: 1,
  count: outFiles.length,
  vectors: outFiles,
};
writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${outFiles.length} sync conformance vectors + manifest.json`);
