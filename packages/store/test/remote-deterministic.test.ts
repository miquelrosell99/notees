import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initSqlJs from "sql.js";
import { afterEach, describe, expect, it } from "vitest";

import { newEnvelope, type Envelope } from "@notees/protocol";
import { Store, canonicalSemanticDigest, computeProjectionSemanticDigest } from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";
import { sqljsBackend } from "../src/adapters/sqljs.js";
import { SCHEMA_VERSION } from "../src/schema.js";

const WS = "11111111-2222-4333-8444-555555555555";
const ACTOR = "99999999-8888-4777-8666-555555555555";

let clock = 1_700_000_000_000;
function env(
  opType: string,
  payload: Record<string, unknown>,
  opts: { affectedNodeIds?: string[]; id?: string } = {},
): Envelope {
  clock += 1;
  const base = newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "remote-det-device",
    client: "test-client",
    hlc: { physical: clock, logical: 0 },
    affectedNodeIds: opts.affectedNodeIds ?? [],
    opType,
    payload,
    timestamp: new Date(clock).toISOString(),
  });
  return opts.id !== undefined ? { ...base, id: opts.id } : base;
}

function nodeText(title: string): Array<{ type: "text"; text: string }> {
  return [{ type: "text", text: title }];
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("deterministic remote apply, dependency parking, and dispositions", () => {
  it("parks NotFound envelopes outside applied_envelope/quarantine and drains them event-driven when a later create lands", () => {
    const store = Store.open(betterSqlite3Backend());
    try {
      const nodeId = "22222222-3333-4444-8555-666666666601";
      const createLater = env("object.create", {
        objectId: nodeId,
        contentAst: nodeText("initial"),
        isEmbedded: false,
      });
      const updateFirst = env(
        "object.update",
        { objectId: nodeId, contentAst: nodeText("renamed before create") },
        { affectedNodeIds: [nodeId] },
      );

      const first = store.applyRemoteDeterministic([updateFirst], { seqs: { [updateFirst.id]: 2 } });
      expect(first.results[0]!.status).toBe("parked");
      expect(store.pendingDependencyCount()).toBe(1);
      expect(store.hasApplied(updateFirst.id)).toBe(false);
      expect(store.getNode(nodeId)).toBeUndefined();
      expect(store.remoteQuarantinedCount()).toBe(0);
      const parked = store.pendingDependencies();
      expect(parked[0]!.envelope).toEqual(updateFirst);
      expect(parked[0]!.seq).toBe(2);
      expect(parked[0]!.missingTargetId).toBe(nodeId);

      const second = store.applyRemoteDeterministic([createLater], { seqs: { [createLater.id]: 3 } });
      expect(second.dispositions).toEqual([]);
      expect(second.applied.map((a) => a.envelope.id)).toEqual([
        createLater.id,
        updateFirst.id,
      ]);
      expect(second.applied[1]!.fromDrain).toBe(true);
      expect(store.pendingDependencyCount()).toBe(0);
      expect(store.hasApplied(updateFirst.id)).toBe(true);
      expect(store.getNode(nodeId)!.content).toContain("renamed before create");
      expect(store.remoteQuarantinedCount()).toBe(0);
    } finally {
      store.close();
    }
  });

  it("drains cascades to fixpoint in (seq, envelope_id) order regardless of input chunk boundaries", () => {
    const seqs: Record<string, number> = {};
    const mk = (n: number, e: Envelope): Envelope => {
      seqs[e.id] = n;
      return e;
    };
    const a = "33333333-3333-4333-8333-33333333333a";
    const b = "33333333-3333-4333-8333-33333333333b";
    const c = "33333333-3333-4333-8333-33333333333c";

    const creates = [
      mk(20, env("object.create", { objectId: c, contentAst: nodeText("c0"), isEmbedded: false })),
      mk(21, env("object.create", { objectId: b, contentAst: nodeText("b0"), isEmbedded: false })),
      mk(22, env("object.create", { objectId: a, contentAst: nodeText("a0"), isEmbedded: false })),
    ];
    const updates = [
      mk(12, env("object.update", { objectId: c, contentAst: nodeText("first") }, { affectedNodeIds: [c] })),
      mk(11, env("object.update", { objectId: b, contentAst: nodeText("second") }, { affectedNodeIds: [b] })),
      mk(10, env("object.update", { objectId: a, contentAst: nodeText("third") }, { affectedNodeIds: [a] })),
    ];
    const ops = [updates[0]!, updates[1]!, updates[2]!, creates[0]!, creates[1]!, creates[2]!];

    const digests: string[] = [];
    const dispositionsPerRun: unknown[] = [];
    for (const chunkSize of [1, 2, 6]) {
      const store = Store.open(betterSqlite3Backend());
      for (let i = 0; i < ops.length; i += chunkSize) {
        const slice = ops.slice(i, i + chunkSize).reverse();
        store.applyRemoteDeterministic(slice, { seqs });
      }
      const fin = store.finalizeRemoteGeneration();
      expect(fin.terminalizedCount).toBe(0);
      expect(store.pendingDependencyCount()).toBe(0);
      expect(store.remoteQuarantinedCount()).toBe(0);
      digests.push(computeProjectionSemanticDigest(store.database, store.canonicalManifest()));
      dispositionsPerRun.push(store.remoteDispositions());
      store.close();
    }
    expect(new Set(digests).size).toBe(1);
    expect(dispositionsPerRun[0]).toEqual(dispositionsPerRun[1]);
    expect(dispositionsPerRun[1]).toEqual(dispositionsPerRun[2]);
  });

  it("dispositions non-NotFound StoreError immediately with canonical class and full envelope, leaving good ops in the same batch applied", () => {
    const store = Store.open(betterSqlite3Backend());
    try {
      const schemaId = "44444444-4444-4444-8444-444444444441";
      const nodeId = "44444444-4444-4444-8444-444444444442";
      const badId = "44444444-4444-4444-8444-444444444499";
      const pre = [
        env("propertySchema.create", { propertySchemaId: schemaId, name: "count", type: "number" }),
        env("object.create", { objectId: nodeId, contentAst: nodeText("n"), isEmbedded: false }),
      ];
      store.applyRemoteDeterministic(pre, {
        seqs: Object.fromEntries(pre.map((e, i) => [e.id, i + 1])),
      });

      const badShape = env(
        "property.set",
        { objectId: nodeId, propertySchemaId: schemaId, value: "not-a-number" },
        { id: badId, affectedNodeIds: [nodeId] },
      );
      const goodUpdate = env("object.update", { objectId: nodeId, contentAst: nodeText("still applied") });
      const seqs = { [badShape.id]: 3, [goodUpdate.id]: 4 };
      const out = store.applyRemoteDeterministic([goodUpdate, badShape], { seqs });
      expect(out.results.map((r) => r.status).sort()).toEqual(["applied", "dispositioned"]);
      expect(store.getNode(nodeId)!.content).toContain("still applied");
      expect(store.remoteQuarantinedCount()).toBe(1);
      expect(store.pendingDependencyCount()).toBe(0);

      const rows = store.remoteDispositions();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: badShape.id,
        relaySeq: 3,
        errorClass: "property_value_shape",
        dispositionKind: "property_value_shape",
        legacyPartial: 0,
        quarantinedAt: badShape.timestamp,
        createdAt: Date.parse(badShape.timestamp),
      });
      const full = JSON.parse(rows[0]!.envelopeJson!) as Envelope;
      expect(full.deviceId).toBe("remote-det-device");
      expect(full.client).toBe("test-client");
      expect(full.protocolVersion).toBe(4);
      expect(store.hasApplied(badShape.id)).toBe(true);
      expect(store.findQuarantinedAffectedOverlap([nodeId, schemaId])).toEqual([nodeId]);
      expect(store.findQuarantinedAffectedOverlap([schemaId])).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("rolls back partial writes of a failing envelope via per-envelope SAVEPOINT inside one batch transaction", () => {
    const store = Store.open(betterSqlite3Backend());
    try {
      const tag1 = "55555555-5555-4555-8555-555555555551";
      const tag2 = "55555555-5555-4555-8555-555555555552";
      const obj = "55555555-5555-4555-8555-555555555553";
      store.database.exec(`
        CREATE TRIGGER fail_second_tag BEFORE INSERT ON tag_member_set
        WHEN NEW.tag_id = '${tag2}'
        BEGIN SELECT RAISE(ABORT, 'injected_mid_apply_failure'); END;
      `);

      const failing = env("object.create", {
        objectId: obj,
        contentAst: nodeText("will roll back"),
        tagIds: [tag1, tag2],
        isEmbedded: false,
      });
      const other = env("object.create", {
        objectId: "55555555-5555-4555-8555-555555555554",
        contentAst: nodeText("sibling ok"),
        isEmbedded: false,
      });
      const out = store.applyRemoteDeterministic([failing, other], {
        seqs: { [failing.id]: 3, [other.id]: 4 },
      });
      expect(out.results.map((r) => r.status)).toEqual(["dispositioned", "applied"]);
      expect(store.getNode(obj)).toBeUndefined();
      expect(
        store.database.prepare("SELECT COUNT(*) AS n FROM tag_member_set WHERE node_id = ?").get(obj),
      ).toEqual({ n: 0 });
      expect(store.getNode(other.payload.objectId as string)).toBeDefined();
      expect(store.remoteDispositions()[0]!.errorClass).toBe("store_error");
    } finally {
      store.close();
    }
  });

  it("halts before any write on schema/unknown opType validation failure (no cursor movement, no partial page commit, no disposition)", () => {
    const store = Store.open(betterSqlite3Backend());
    try {
      const good = env("object.create", {
        objectId: "66666666-6666-4666-8666-666666666661",
        contentAst: nodeText("ok"),
        isEmbedded: false,
      });
      const unknown = {
        ...env("object.create", { objectId: "66666666-6666-4666-8666-666666666662", contentAst: nodeText("x") }),
        opType: "object.doesNotExist",
      };
      expect(() =>
        store.applyRemoteDeterministic([good, unknown], {
          seqs: { [good.id]: 1, [unknown.id]: 2 },
        }),
      ).toThrow(/unknown opType/);
      expect(store.getNode(good.payload.objectId as string)).toBeUndefined();
      expect(store.remoteQuarantinedCount()).toBe(0);
      expect(store.pendingDependencyCount()).toBe(0);
      expect(store.hasApplied(good.id)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("finalizeRemoteGeneration terminalizes only unresolved parked rows to not_found_unresolved idempotently", () => {
    const store = Store.open(betterSqlite3Backend());
    try {
      const missingNode = "77777777-7777-4777-8777-777777777701";
      const existingNode = "77777777-7777-4777-8777-777777777702";
      const unresolved = env(
        "object.update",
        { objectId: missingNode, contentAst: nodeText("never created") },
        { affectedNodeIds: [missingNode] },
      );
      const resolvable = env(
        "object.update",
        { objectId: existingNode, contentAst: nodeText("created later") },
        { affectedNodeIds: [existingNode] },
      );
      const createExisting = env("object.create", {
        objectId: existingNode,
        contentAst: nodeText("base"),
        isEmbedded: false,
      });
      store.applyRemoteDeterministic([unresolved, resolvable], {
        seqs: { [unresolved.id]: 5, [resolvable.id]: 6 },
        generation: 1,
      });
      expect(store.pendingDependencyCount()).toBe(2);
      store.applyRemoteDeterministic([createExisting], {
        seqs: { [createExisting.id]: 7 },
        generation: 1,
      });
      expect(store.pendingDependencyCount()).toBe(1);

      const fin = store.finalizeRemoteGeneration();
      expect(fin.terminalizedCount).toBe(1);
      expect(store.pendingDependencyCount()).toBe(0);
      expect(store.remoteQuarantinedCount()).toBe(1);
      const row = store.remoteDispositions()[0]!;
      expect(row.id).toBe(unresolved.id);
      expect(row.dispositionKind).toBe("not_found_unresolved");
      expect(row.errorClass).toBe("not_found_unresolved");
      expect(row.relaySeq).toBe(5);
      expect(JSON.parse(row.envelopeJson!) as Envelope).toEqual(unresolved);

      const again = store.finalizeRemoteGeneration();
      expect(again.terminalizedCount).toBe(0);
      expect(store.remoteQuarantinedCount()).toBe(1);
      expect(store.hasApplied(unresolved.id)).toBe(true);
    } finally {
      store.close();
    }
  });

  it("computeProjectionSemanticDigest ignores device ledgers (applied_envelope / quarantined_envelope) across chunkings", async () => {
    const SQL = await initSqlJs();
    const target = "88888888-8888-4888-8888-888888888801";
    const other = "88888888-8888-4888-8888-888888888802";
    const create = env("object.create", { objectId: target, contentAst: nodeText("base"), isEmbedded: false });
    const rename = env("object.update", { objectId: target, contentAst: nodeText("renamed") });
    const badMove = env("object.move", { objectId: target, parentId: target });
    const extraBadMove = env("object.move", { objectId: other, parentId: other });

    const a = Store.open(betterSqlite3Backend());
    a.applyRemoteDeterministic([create, rename], { seqs: { [create.id]: 1, [rename.id]: 2 } });
    a.applyRemoteDeterministic([badMove], { seqs: { [badMove.id]: 3 } });

    const b = Store.open(sqljsBackend(SQL));
    const seqs = { [create.id]: 1, [rename.id]: 2, [badMove.id]: 3, [extraBadMove.id]: 4 };
    for (const e of [rename, badMove, extraBadMove, create]) {
      b.applyRemoteDeterministic([e], { seqs });
    }
    b.finalizeRemoteGeneration();
    expect(b.pendingDependencyCount()).toBe(0);

    const manifest = a.canonicalManifest();
    expect(a.remoteQuarantinedCount()).toBe(1);
    expect(b.remoteQuarantinedCount()).toBe(2);
    expect(computeProjectionSemanticDigest(a.database, manifest)).toBe(
      computeProjectionSemanticDigest(b.database, manifest),
    );
    expect(canonicalSemanticDigest(a.database, manifest)).not.toBe(canonicalSemanticDigest(b.database, manifest));
    a.close();
    b.close();
  });

  it("migrates v44 databases to v45 marking partial legacy quarantine rows legacy_partial=1 without fabricating envelopes", () => {
    const dir = mkdtempSync(join(tmpdir(), "notees-v45-mig-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "store.db");

    const store = Store.openFile(path);
    const legacyId = "99999999-1111-4111-8111-999999999901";
    store.database
      .prepare(
        `INSERT INTO quarantined_envelope
           (id, workspace_id, op_type, error, payload, quarantined_at, hlc_physical, hlc_logical, actor_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(legacyId, WS, "object.update", "old poison", "{}", "2026-01-01T00:00:00.000Z", 100, 0, ACTOR);
    store.database.exec(`
      DROP INDEX IF EXISTS idx_pending_dependency_seq_id;
      DROP TABLE IF EXISTS pending_dependency;
      ALTER TABLE quarantined_envelope DROP COLUMN envelope_json;
      ALTER TABLE quarantined_envelope DROP COLUMN relay_seq;
      ALTER TABLE quarantined_envelope DROP COLUMN error_class;
      ALTER TABLE quarantined_envelope DROP COLUMN disposition_kind;
      ALTER TABLE quarantined_envelope DROP COLUMN error_message;
      ALTER TABLE quarantined_envelope DROP COLUMN created_at;
      ALTER TABLE quarantined_envelope DROP COLUMN legacy_partial;
      PRAGMA user_version = 44;
    `);
    store.close();

    const reopened = Store.openFile(path);
    const uv = (reopened.database.prepare("SELECT * FROM pragma_user_version").get() as { user_version: number }).user_version;
    expect(uv).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(45);
    const rows = reopened.remoteDispositions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: legacyId,
      legacyPartial: 1,
      dispositionKind: "legacy_quarantined",
      errorClass: "legacy_quarantined",
      envelopeJson: null,
      errorMessage: "old poison",
    });
    expect(reopened.pendingDependencyCount()).toBe(0);
    reopened.close();

    const reopenedAgain = Store.openFile(path);
    expect(reopenedAgain.remoteDispositions()).toHaveLength(1);
    expect(reopenedAgain.remoteDispositions()[0]!.legacyPartial).toBe(1);
    reopenedAgain.close();
  });
});
