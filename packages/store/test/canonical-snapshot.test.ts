import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import initSqlJs from "sql.js";
import { beforeAll, describe, expect, it } from "vitest";
import { newEnvelope, type Envelope } from "@notees/protocol";

import {
  CANONICAL_SNAPSHOT_FORMAT_VERSION,
  CANONICAL_SNAPSHOT_STORE_SCHEMA_VERSION,
  CanonicalSnapshotError,
  canonicalSemanticDigest,
  inspectCanonicalSnapshotDb,
  SCHEMA_VERSION,
  Store,
  type CanonicalSnapshotManifest,
} from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";
import { sqljsBackend } from "../src/adapters/sqljs.js";
import { sqliteWasmBackend, type SqliteWasmModule } from "../src/adapters/sqlitewasm.js";
import initSqliteWasm from "@sqlite.org/sqlite-wasm";

const here = dirname(fileURLToPath(import.meta.url));
const corpusDir = join(here, "..", "..", "protocol", "conformance", "snapshot");

interface RichSpec {
  workspaceId: string;
  actorId: string;
  deviceId: string;
  envelopes: Array<{
    id: string;
    hlc: { physical: number; logical: number };
    opType: string;
    payload: Record<string, unknown>;
    affectedNodeIds: string[];
  }>;
}

interface RichExpected {
  formatVersion: number;
  storeSchemaVersion: number;
  userVersion: number;
  semanticDigest: string;
  tableCounts: Record<string, number>;
  appliedEnvelopeIds: string[];
}

const spec = JSON.parse(readFileSync(join(corpusDir, "rich-v1.ops.json"), "utf8")) as RichSpec;
const expected = JSON.parse(readFileSync(join(corpusDir, "rich-v1.expected.json"), "utf8")) as RichExpected;
const checkedInManifest = JSON.parse(readFileSync(join(corpusDir, "manifest-v1.json"), "utf8")) as CanonicalSnapshotManifest;
const goldenBytes = new Uint8Array(Buffer.from(readFileSync(join(corpusDir, "rich-v1.snapshot.b64"), "utf8").trim(), "base64"));

function replayRich(store: Store): void {
  for (const row of spec.envelopes) {
    const envelope: Envelope = {
      ...newEnvelope({
        workspaceId: spec.workspaceId,
        actorId: spec.actorId,
        deviceId: spec.deviceId,
        hlc: row.hlc,
        opType: row.opType,
        payload: row.payload,
        affectedNodeIds: row.affectedNodeIds,
        timestamp: new Date(row.hlc.physical).toISOString(),
      }),
      id: row.id,
    };
    const summary = store.apply(envelope);
    expect(summary.ignored, `${envelope.opType} ${envelope.id}`).toBe(false);
  }
}

let sqlModule: Awaited<ReturnType<typeof initSqlJs>>;
let wasmModule: SqliteWasmModule;

beforeAll(async () => {
  sqlModule = await initSqlJs();
  wasmModule = (await initSqliteWasm()) as unknown as SqliteWasmModule;
});

describe("canonical snapshot manifest (storeSchemaVersion = 1)", () => {
  it("pins the checked-in cross-client manifest byte-for-byte against @notees/store", () => {
    const store = Store.open(betterSqlite3Backend());
    expect(store.canonicalManifest()).toEqual(checkedInManifest);
    expect(store.canonicalManifest().formatVersion).toBe(CANONICAL_SNAPSHOT_FORMAT_VERSION);
    expect(store.canonicalManifest().storeSchemaVersion).toBe(CANONICAL_SNAPSHOT_STORE_SCHEMA_VERSION);
    expect(store.canonicalManifest().storeSchemaVersion).toBe(SCHEMA_VERSION);
    store.close();
  });

  it("exports only semantic tables + allowlisted app_meta, and round-trips with an identical digest on every TS backend", async () => {
    const source = Store.open(betterSqlite3Backend());
    replayRich(source);
    source.recordLocalEnvelope(
      newEnvelope({
        workspaceId: spec.workspaceId,
        actorId: spec.actorId,
        deviceId: "local-device",
        hlc: { physical: 1730000009999, logical: 0 },
        opType: "object.create",
        payload: { objectId: "0192c000-0000-7000-8000-00000000beef", contentAst: [{ type: "text", text: "draft" }] },
      }),
    );
    source.database
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)")
      .run(`sync:${spec.workspaceId}:state`, JSON.stringify({ cursorSeq: 27 }));

    const sourceDigest = canonicalSemanticDigest(source.database, source.canonicalManifest());
    expect(sourceDigest).toBe(expected.semanticDigest);
    const image = source.canonicalSnapshot();

    const backends = [
      { name: "better-sqlite3", open: () => Store.open(betterSqlite3Backend()) },
      { name: "sqljs-fts4", open: () => Store.open(sqljsBackend(sqlModule)) },
      { name: "sqlite-wasm-fts5", open: () => Store.open(sqliteWasmBackend(wasmModule, { kind: "memory" })) },
    ];
    for (const backend of backends) {
      const target = backend.open();
      await target.restoreCanonicalAsync(image);
      const afterRestore = canonicalSemanticDigest(target.database, target.canonicalManifest());
      expect(afterRestore, backend.name).toBe(expected.semanticDigest);
      // Zero post-adopt semantic backfill: re-exporting yields the same digest.
      const reexported = Store.open(betterSqlite3Backend());
      reexported.restoreCanonical(target.canonicalSnapshot());
      expect(canonicalSemanticDigest(reexported.database, reexported.canonicalManifest()), backend.name).toBe(
        expected.semanticDigest,
      );
      reexported.close();

      // Derived read caches are rebuilt on adopt, never shipped in the image.
      expect(target.database.prepare("SELECT COUNT(*) AS n FROM node_stats").get()).toEqual({ n: 7 });
      expect(target.search("Darkness").map((hit) => hit.nodeId)).toContain("0192c000-0000-7000-8000-0000000000b1");
      expect(target.unpushedEnvelopeCount()).toBe(0);
      target.close();
    }
    source.close();
  });

  it("restores the checked-in golden TS image into every backend with the normative digest", async () => {
    for (const backend of [
      () => Store.open(betterSqlite3Backend()),
      () => Store.open(sqljsBackend(sqlModule)),
      () => Store.open(sqliteWasmBackend(wasmModule, { kind: "memory" })),
    ]) {
      const store = backend();
      store.restoreCanonical(goldenBytes);
      expect(canonicalSemanticDigest(store.database, store.canonicalManifest())).toBe(expected.semanticDigest);
      store.close();
    }
  });

  it("refuses non-canonical images (retired scope column, missing column/table, device app_meta, quarantine, wrong user_version) with rollback intact", () => {
    const corruptions: Array<{ name: string; mutate: (store: Store) => void; code: string }> = [
      {
        name: "retired property_schema.scope column",
        mutate: (s) => s.database.exec("ALTER TABLE property_schema ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'"),
        code: "checkpoint_unsupported_schema",
      },
      {
        name: "missing scope_class_ids column",
        mutate: (s) => s.database.exec("ALTER TABLE property_schema DROP COLUMN scope_class_ids"),
        code: "checkpoint_unsupported_schema",
      },
      {
        name: "missing trash table",
        mutate: (s) => s.database.exec("DROP TABLE trash"),
        code: "checkpoint_unsupported_schema",
      },
      {
        name: "non-semantic app_meta cursor",
        mutate: (s) =>
          s.database.prepare("INSERT INTO app_meta (key, value) VALUES ('sync:ws:state', '{}')").run(),
        code: "checkpoint_invalid_image",
      },
      {
        name: "non-empty quarantined_envelope",
        mutate: (s) =>
          s.database
            .prepare(
              "INSERT INTO quarantined_envelope (id, workspace_id, op_type, error, payload, quarantined_at) VALUES ('q1', ?, 'object.update', 'boom', '{}', '2026-01-01')",
            )
            .run(spec.workspaceId),
        code: "checkpoint_invalid_image",
      },
      {
        name: "older user_version",
        mutate: (s) => s.database.pragma(`user_version = ${SCHEMA_VERSION - 1}`),
        code: "checkpoint_unsupported_schema",
      },
      {
        name: "newer user_version",
        mutate: (s) => s.database.pragma(`user_version = ${SCHEMA_VERSION + 1}`),
        code: "checkpoint_unsupported_schema",
      },
    ];

    for (const { name, mutate, code } of corruptions) {
      const donor = Store.open(betterSqlite3Backend());
      donor.restoreCanonical(goldenBytes);
      mutate(donor);
      const bytes = donor.snapshot();
      expect(inspectCanonicalSnapshotDb(donor.database, donor.canonicalManifest()), name).toMatchObject({ ok: false, code });
      donor.close();

      const target = Store.open(betterSqlite3Backend());
      target.apply(
        newEnvelope({
          workspaceId: spec.workspaceId,
          actorId: spec.actorId,
          deviceId: "receiver",
          hlc: { physical: 1730000005000, logical: 0 },
          opType: "object.create",
          payload: { objectId: "0192c000-0000-7000-8000-00000000cafe", contentAst: [{ type: "text", text: "keep me" }] },
        }),
      );
      const beforeDigest = canonicalSemanticDigest(target.database, target.canonicalManifest());
      const beforeWatermark = target.appliedWatermark();
      expect(() => target.restoreCanonical(bytes), name).toThrow(CanonicalSnapshotError);
      expect(canonicalSemanticDigest(target.database, target.canonicalManifest()), name).toBe(beforeDigest);
      expect(target.appliedWatermark(), name).toBe(beforeWatermark);
      expect(target.getNode("0192c000-0000-7000-8000-00000000cafe")).toBeDefined();
      expect(target.getNode("0192c000-0000-7000-8000-0000000000b1"), name).toBeUndefined();
      target.close();
    }
  });
});
