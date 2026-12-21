/**
 * Regenerate the checked-in canonical snapshot conformance artifacts from
 * `@notees/store` (the single manifest owner):
 *   packages/protocol/conformance/snapshot/manifest-v1.json
 *   packages/protocol/conformance/snapshot/rich-v1.snapshot.b64
 *   packages/protocol/conformance/snapshot/rich-v1.expected.json
 *
 * Run from the repo root after `pnpm --filter @notees/store build`:
 *   node scripts/generate-canonical-snapshot-manifest.mts
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { newEnvelope } from "../packages/protocol/dist/index.js";
import {
  canonicalSemanticDigest,
  Store,
  validateEnvelope,
} from "../packages/store/dist/index.js";
import { betterSqlite3Backend } from "../packages/store/dist/adapters/better-sqlite3.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "packages/protocol/conformance/snapshot");

const scratch = Store.open(betterSqlite3Backend());
const manifest = scratch.canonicalManifest();
scratch.close();
const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
writeFileSync(join(outDir, "manifest-v1.json"), manifestJson);

const dartLines = Buffer.from(manifestJson, "utf8")
  .toString("base64")
  .match(/.{1,100}/g)!
  .map((chunk) => `    "${chunk}"`)
  .join("\n");
writeFileSync(
  join(root, "clients/flutter/lib/data/local/canonical_manifest_v1.dart"),
  "// GENERATED from packages/protocol/conformance/snapshot/manifest-v1.json — do not edit by hand.\n" +
    "// Regenerate via scripts/generate-canonical-snapshot-manifest.mts.\n" +
    `const String canonicalManifestV1Base64 =\n${dartLines};\n`,
);

const spec = JSON.parse(readFileSync(join(outDir, "rich-v1.ops.json"), "utf8")) as {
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
};

const store = Store.open(betterSqlite3Backend());
for (const [index, row] of spec.envelopes.entries()) {
  const envelope = validateEnvelope({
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
  });
  const summary = store.apply(envelope);
  if (summary.ignored) throw new Error(`rich-v1 envelope #${index + 1} (${envelope.opType}) was ignored`);
}

// Device-local rows that MUST NOT ride into the canonical image.
store.recordLocalEnvelope(
  newEnvelope({
    workspaceId: spec.workspaceId,
    actorId: spec.actorId,
    deviceId: "other-device",
    hlc: { physical: 1730000009999, logical: 0 },
    opType: "object.create",
    payload: {
      objectId: "0192c000-0000-7000-8000-00000000dead",
      contentAst: [{ type: "text", text: "unpushed local draft" }],
    },
  }),
);
store.database
  .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)")
  .run(`sync:${spec.workspaceId}:state`, JSON.stringify({ cursorSeq: 27, restoreEpoch: 0 }));

const image = store.canonicalSnapshot();
const verify = Store.open(betterSqlite3Backend());
verify.restoreCanonical(image);
const digest = canonicalSemanticDigest(verify.database, manifest);
const tableCounts: Record<string, number> = {};
for (const table of manifest.tables) {
  const row = verify.database.prepare(`SELECT COUNT(*) AS n FROM "${table.name}"`).get() as { n: number };
  tableCounts[table.name] = row.n;
}
const appliedIds = (verify.database.prepare("SELECT id FROM applied_envelope ORDER BY id").all() as Array<{ id: string }>).map(
  (row) => row.id,
);
verify.close();
store.close();

writeFileSync(join(outDir, "rich-v1.snapshot.b64"), `${Buffer.from(image).toString("base64")}\n`);
writeFileSync(
  join(outDir, "rich-v1.expected.json"),
  `${JSON.stringify(
    {
      formatVersion: manifest.formatVersion,
      storeSchemaVersion: manifest.storeSchemaVersion,
      userVersion: manifest.storeSchemaVersion,
      semanticDigest: digest,
      tableCounts,
      appliedEnvelopeIds: appliedIds,
    },
    null,
    2,
  )}\n`,
);

console.log(`canonical manifest: ${manifest.tables.length} tables; rich-v1 digest ${digest}`);
