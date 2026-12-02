/**
 * Planner pins for migrate-citekey-derive.mts: the library read classifies
 * the legacy inventory correctly off a derived store (pinned / unpinned-
 * match / conflict / unkeyed / no-derivation), the apply plan refuses
 * undecided conflicts, pin decisions become value-preserving property.set
 * envelopes, and the flag envelopes carry the read-modify-merged settings
 * (apply adds citekeyAuthority:"derived", rollback removes it). The relay
 * ingest path is the migrate-seed-pins shape; this suite covers the pure
 * planner against a scratch Store.
 *
 * Run: pnpm --filter @notees/server exec tsx --test ../../scripts/migrate-citekey-derive.test.mts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { newEnvelope, payloadSchemaFor } from "../packages/protocol/src/index.ts";
import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "../packages/domain/src/index.ts";
import { Store } from "../packages/store/src/index.ts";
import { betterSqlite3Backend } from "../packages/store/src/adapters/better-sqlite3.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildCitekeyDeriveEnvelopes,
  planCitekeyDerive,
  readLibrary,
} from "./migrate-citekey-derive.mts";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

const NODE_MATCH = "0192a000-0000-7000-8000-0000000000a1";
const NODE_CONFLICT = "0192a000-0000-7000-8000-0000000000a2";
const NODE_PINNED = "0192a000-0000-7000-8000-0000000000a3";
const NODE_UNKEYED = "0192a000-0000-7000-8000-0000000000a4";
const NODE_BARE = "0192a000-0000-7000-8000-0000000000a5";

let clock = 1_000;
function env(opType: string, payload: Record<string, unknown>) {
  const physical = clock++;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "citekey-derive-test",
    hlc: { physical, logical: 0 },
    opType,
    payload,
    timestamp: new Date(physical).toISOString(),
  });
}

function seedStore(): Store {
  clock = 1_000;
  const dir = mkdtempSync(join(tmpdir(), "notees-citekey-derive-test-"));
  const store = Store.open(betterSqlite3Backend(join(dir, "store.db")));
  const apply = (opType: string, payload: Record<string, unknown>) => store.apply(env(opType, payload));
  apply("class.create", {
    classId: SYSTEM_CLASS_UUIDS.source,
    contentAst: [{ type: "text", text: "Source" }],
  });
  apply("propertySchema.create", { propertySchemaId: SYSTEM_PROPERTY_UUIDS.citekey, name: "Citekey", type: "text" });
  apply("propertySchema.create", { propertySchemaId: SYSTEM_PROPERTY_UUIDS.authors, name: "Authors", type: "text", multi: true });
  apply("propertySchema.create", { propertySchemaId: SYSTEM_PROPERTY_UUIDS.publicationDate, name: "Publication date", type: "text" });

  const source = (id: string, title: string) =>
    apply("object.create", { objectId: id, contentAst: [{ type: "text", text: title }], classIds: [SYSTEM_CLASS_UUIDS.source] });
  const authors = (id: string, names: string[]) =>
    names.forEach((name, idx) =>
      apply("property.set", { objectId: id, propertySchemaId: SYSTEM_PROPERTY_UUIDS.authors, value: name, idx }),
    );
  const year = (id: string, value: string) =>
    apply("property.set", { objectId: id, propertySchemaId: SYSTEM_PROPERTY_UUIDS.publicationDate, value });
  const citekey = (id: string, value: string, metadata?: Record<string, unknown>) =>
    apply("property.set", {
      objectId: id,
      propertySchemaId: SYSTEM_PROPERTY_UUIDS.citekey,
      value,
      idx: 0,
      ...(metadata !== undefined ? { metadata } : {}),
    });

  // unpinned-match: stored equals the derivation (lovelace1843notes).
  source(NODE_MATCH, "Notes");
  authors(NODE_MATCH, ["Lovelace, Ada"]);
  year(NODE_MATCH, "1843");
  citekey(NODE_MATCH, "lovelace1843notes");
  // conflict: stored differs from the derivation.
  source(NODE_CONFLICT, "Notes");
  authors(NODE_CONFLICT, ["Curie, Marie"]);
  year(NODE_CONFLICT, "1903");
  citekey(NODE_CONFLICT, "old-legacy-key");
  // pinned: the authored override.
  source(NODE_PINNED, "Radium");
  authors(NODE_PINNED, ["Curie, Marie"]);
  year(NODE_PINNED, "1911");
  citekey(NODE_PINNED, "my-curie-key", { pinned: true });
  // unkeyed: derivable, nothing stored.
  source(NODE_UNKEYED, "Polonium");
  authors(NODE_UNKEYED, ["Curie, Marie"]);
  year(NODE_UNKEYED, "1898");
  // no-derivation: nothing stored, nothing to derive from.
  apply("object.create", { objectId: NODE_BARE, classIds: [SYSTEM_CLASS_UUIDS.source] });
  return store;
}

test("the library read classifies the legacy inventory", () => {
  const store = seedStore();
  try {
    const { rows } = readLibrary(store, WS);
    const byId = new Map(rows.map((row) => [row.nodeId, row]));
    // Default pattern [auth:lower][year][title:lower:3].
    assert.equal(byId.get(NODE_MATCH)!.derived, "lovelace1843notes");
    assert.equal(byId.get(NODE_CONFLICT)!.derived, "curie1903notes");
    assert.equal(byId.get(NODE_UNKEYED)!.derived, "curie1898polonium");
    assert.equal(byId.get(NODE_PINNED)!.pinned, true);
    assert.equal(byId.get(NODE_BARE)!.derived, "");
  } finally {
    store.close();
  }
});

test("the plan refuses undecided conflicts and builds pin + flag envelopes", () => {
  const store = seedStore();
  try {
    const undecidedPlan = planCitekeyDerive(store, WS, {});
    assert.deepEqual(undecidedPlan.undecided, [NODE_CONFLICT]);
    assert.throws(() => planCitekeyDerive(store, WS, { [NODE_MATCH]: "pin" }), /not a conflicting row/);
    assert.throws(() => planCitekeyDerive(store, WS, { [NODE_CONFLICT]: "maybe" }), /must be "pin" or "reset"/);

    const plan = planCitekeyDerive(store, WS, { [NODE_CONFLICT]: "pin" });
    assert.deepEqual(plan.undecided, []);
    assert.deepEqual(plan.pins, [{ nodeId: NODE_CONFLICT, value: "old-legacy-key" }]);
    assert.equal(plan.inventory.counts.conflict, 1);
    assert.equal(plan.inventory.counts.pinned, 1);
    assert.equal(plan.inventory.counts["unpinned-match"], 1);
    assert.equal(plan.inventory.counts.unkeyed, 1);
    assert.equal(plan.inventory.counts["no-derivation"], 1);

    const apply = buildCitekeyDeriveEnvelopes(WS, plan, "apply");
    // One pin write + the flag.
    assert.equal(apply.length, 2);
    const pin = apply[0]!;
    assert.equal(pin.opType, "property.set");
    assert.deepEqual(pin.payload, {
      objectId: NODE_CONFLICT,
      propertySchemaId: SYSTEM_PROPERTY_UUIDS.citekey,
      value: "old-legacy-key",
      idx: 0,
      metadata: { pinned: true },
    });
    const flag = apply[1]!;
    assert.equal(flag.opType, "workspace.feature.set");
    assert.equal((flag.payload as { settings: Record<string, unknown> }).settings["citekeyAuthority"], "derived");
    for (const envelope of apply) {
      const schema = payloadSchemaFor(envelope.opType);
      assert.ok(schema !== undefined && schema.safeParse(envelope.payload).success, `${envelope.opType} payload valid`);
    }

    const rollback = buildCitekeyDeriveEnvelopes(WS, plan, "rollback");
    assert.equal(rollback.length, 1);
    const rollbackSettings = (rollback[0]!.payload as { settings: Record<string, unknown> }).settings;
    assert.equal("citekeyAuthority" in rollbackSettings, false);
  } finally {
    store.close();
  }
});

test("a reset decision writes no pin (the stored row is retained, never deleted)", () => {
  const store = seedStore();
  try {
    const plan = planCitekeyDerive(store, WS, { [NODE_CONFLICT]: "reset" });
    assert.deepEqual(plan.pins, []);
    const apply = buildCitekeyDeriveEnvelopes(WS, plan, "apply");
    assert.equal(apply.length, 1); // the flag only
    assert.equal(apply[0]!.opType, "workspace.feature.set");
  } finally {
    store.close();
  }
});
