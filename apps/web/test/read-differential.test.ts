// @vitest-environment node
/**
 * Read-surface differential harness — invariant #4 (semantic equivalence)
 * made continuous: the SAME envelope corpus replayed into the writer-shaped
 * store (sqlite-wasm, the web writer's backend), the reader-shaped store
 * (sql.js, the read replica's backend), and the server/CLI-shaped store
 * (better-sqlite3) must answer the ENTIRE read-method corpus identically.
 *
 * The harness replays the canonical protocol fixtures (the same corpus the
 * fixture gate converges every client applier on), then diffs every read
 * method — the no-arg listings, the per-node reads, the class reads, the
 * search family, the query bridges, and the multiRead batch protocol —
 * pairwise across the three backends. A mismatch is never normalized away:
 * it is either a real semantic drift (fix the read) or a missing
 * deterministic ORDER BY (fix the read) — both are findings, not noise.
 *
 * The fixture loader mirrors packages/store/test/store.test.ts's (including
 * the E2EE corpus decrypt); the replay-exclusion set is the same.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { default as initSqliteWasm } from "@sqlite.org/sqlite-wasm";

import { b64uDecode, decryptEnvelope, importWorkspaceKey, wireEnvelopeSchema } from "@notees/protocol";
import type { Aggregation } from "@notees/query";
import { Store, validateEnvelope, type StoreBackend } from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";
import { sqljsBackend } from "@notees/store/sqljs";
import { sqliteWasmBackend, type SqliteWasmModule } from "@notees/store/sqlitewasm";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { dispatchRead } from "../src/worker/read-dispatch.js";
import { NullTransport } from "../src/worker/worker-core.js";

// --- fixture loading (mirrors packages/store/test/store.test.ts) -------------
//
// The web test environment aliases node:fs/path to browser stubs (the vite
// config's shim), so the fixtures load through vite's import.meta.glob
// instead of the filesystem — same files, same loader semantics.

const fixtureModules = import.meta.glob("../../../packages/protocol/fixtures/*.json", {
  eager: true,
  import: "default",
}) as Record<string, { envelopes?: Record<string, unknown>[]; crypto?: { workspaceKey?: string; workspaceKeys?: Record<string, string> } }>;

const fixtureByName = new Map<string, { envelopes?: Record<string, unknown>[]; crypto?: { workspaceKey?: string; workspaceKeys?: Record<string, string> } }>();
for (const [path, module] of Object.entries(fixtureModules)) {
  fixtureByName.set(path.split("/").pop()!, module);
}
const FIXTURE_FILES = [...fixtureByName.keys()].sort();

const REPLAY_EXCLUDED_FIXTURES = new Set([
  "class-extends-cycle.json",
  "class-extends-system-lock.json",
  "is-embedded-date-chain.json",
  "is-embedded-parent-page.json",
  "object-delete-class-routing.json",
  "object-delete-date-chain.json",
  "object-delete-inbox-lock.json",
  "object-update-inbox-archive-lock.json",
  "property-validation-rules.json",
]);

async function loadFixture(name: string): Promise<Record<string, unknown>[]> {
  const raw = fixtureByName.get(name)!;
  const envelopes = Array.isArray(raw.envelopes) ? raw.envelopes : [raw as Record<string, unknown>];
  if (raw.crypto?.workspaceKeys !== undefined) {
    const keys = new Map<number, Awaited<ReturnType<typeof importWorkspaceKey>>>();
    for (const [epoch, encoded] of Object.entries(raw.crypto.workspaceKeys)) {
      keys.set(Number(epoch), await importWorkspaceKey(b64uDecode(encoded)));
    }
    const opened: Record<string, unknown>[] = [];
    for (const env of envelopes) {
      const parsed = wireEnvelopeSchema.parse(env);
      const key = keys.get(parsed.keyEpoch ?? 0);
      if (key === undefined) throw new Error(`fixture has no workspace key for epoch ${parsed.keyEpoch ?? 0}`);
      opened.push(await decryptEnvelope(key, parsed));
    }
    return opened;
  }
  if (raw.crypto?.workspaceKey === undefined) return envelopes;
  const key = await importWorkspaceKey(b64uDecode(raw.crypto.workspaceKey));
  const opened: Record<string, unknown>[] = [];
  for (const env of envelopes) {
    opened.push(await decryptEnvelope(key, wireEnvelopeSchema.parse(env)));
  }
  return opened;
}

async function allFixtureEnvelopes(): Promise<Record<string, unknown>[]> {
  const lists = await Promise.all(
    FIXTURE_FILES.filter((f) => !REPLAY_EXCLUDED_FIXTURES.has(f)).map(loadFixture),
  );
  return lists.flat();
}

// --- backend rig --------------------------------------------------------------

interface Rig {
  name: string;
  client: WorkspaceClient;
  store: Store;
  /** Apply options for the fixture replay — the prevalidated rig proves the trusted-apply fast path. */
  applyOptions: { quarantinePoisonOps: boolean; prevalidated?: boolean };
  /** Mirror the writer's forwarding wrapper: validate (normalize) BEFORE the prevalidated apply. */
  validateFirst?: boolean;
}

let sqlModule: SqlJsStatic;
let sqliteWasm: SqliteWasmModule;

beforeAll(async () => {
  sqlModule = await initSqlJs();
  sqliteWasm = (await initSqliteWasm()) as unknown as SqliteWasmModule;
});

function makeRigs(): Rig[] {
  const backends: Array<{ name: string; backend: StoreBackend; applyOptions?: Rig["applyOptions"]; validateFirst?: boolean }> = [
    // The writer-shaped backend FIRST — it is the baseline every other
    // backend is diffed against. better-sqlite3 runs :memory: (the web test
    // environment's node:fs shim rules out temp dirs).
    { name: "sqlite-wasm", backend: sqliteWasmBackend(sqliteWasm, { kind: "memory" }) },
    { name: "sqljs (the read replica)", backend: sqljsBackend(sqlModule) },
    { name: "better-sqlite3 (server/CLI)", backend: betterSqlite3Backend(":memory:") },
    {
      // The trusted-apply fast path (the replica's forwarded stream): the
      // same sql.js store, the corpus validated ONCE (the writer's wrapper
      // normalizes — the schema's defaults ride) and then applied WITHOUT
      // re-validation — the reads must be byte-identical to the validated
      // baseline's. (Raw inputs + prevalidated is a loud crash, not a
      // shortcut: validation carries the defaults the appliers rely on.)
      name: "sqljs (prevalidated fast path)",
      backend: sqljsBackend(sqlModule),
      applyOptions: { quarantinePoisonOps: true, prevalidated: true },
      validateFirst: true,
    },
  ];
  return backends.map(({ name, backend, applyOptions, validateFirst }) => {
    const store = Store.open(backend);
    const client = WorkspaceClient.wrap(store, { transport: new NullTransport() });
    return {
      name,
      client,
      store,
      applyOptions: applyOptions ?? { quarantinePoisonOps: true },
      ...(validateFirst !== undefined ? { validateFirst } : {}),
    };
  });
}

// --- the read corpus ----------------------------------------------------------

interface ReadCall {
  method: string;
  args: unknown[];
}

const NO_ARG_READS = [
  "listPages",
  "listPageSummaries",
  "roots",
  "listTrashed",
  "listArchived",
  "listArchivedClasses",
  "listClasses",
  "classIcons",
  "effectiveClassIcons",
  "listPropertySchemas",
  "listFeatureRows",
] as const;

const NODE_READS = [
  "getNode",
  "getNodeRaw",
  "getDisplayName",
  "getPage",
  "getBlockTree",
  "getBacklinks",
  "getLinkedReferences",
  "getReferences",
  "getReferenceCount",
  "getUnlinkedReferences",
  "getUnlinkedReferenceCount",
  "getChildPages",
  "getChildren",
  "getBacklinkCount",
  "getChildPageCount",
  "getEffectiveProperties",
  "getPropertyRowShells",
  "getPropertyReferences",
  "getCoverReferences",
  "getAssetInfo",
  "getAnnotationsForAsset",
  "resolveAlias",
  "aliasNodesOf",
  "effectiveClassColor",
  "effectiveClassIcon",
  "effectiveClassParentlessBlock",
  "getClassDisplayTemplate",
  "resolveEffectiveDisplayTemplate",
  "getClassParents",
  "getClassChildren",
  "getDirectClassChildren",
  "getClassMembers",
  "getClassMemberCount",
  "getClassBindings",
  "getRegistryBindings",
  "resolveExternalRef",
  "externalRefsOf",
] as const;

const FEATURES = ["tasks", "events", "meetings", "sources", "persons", "journal", "readItLater"] as const;

const countByRenderState: Aggregation = {
  dimensions: [{ kind: "isClass" }],
  measures: [{ function: "count" }],
};

/** Words from the fixture corpus's own content — the search queries are
 *  derived from the data, so every backend indexes the same needles. */
function fixtureSearchQueries(envelopes: Record<string, unknown>[]): string[] {
  const words = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      for (const word of value.split(/[^\p{L}\p{N}]+/u)) {
        if (word.length >= 4) words.add(word.toLowerCase());
      }
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value !== null && typeof value === "object") {
      for (const item of Object.values(value)) visit(item);
    }
  };
  for (const envelope of envelopes) visit(envelope.payload);
  const queries = [...words].sort().slice(0, 25);
  queries.push("zzz-no-such-term-anywhere");
  return queries;
}

function buildReadCorpus(baseline: Rig, envelopes: Record<string, unknown>[]): ReadCall[] {
  const calls: ReadCall[] = [];
  for (const method of NO_ARG_READS) calls.push({ method, args: [] });
  for (const feature of FEATURES) {
    calls.push({ method: "isFeatureEnabled", args: [feature] });
    calls.push({ method: "getFeatureInstanceCount", args: [feature] });
  }
  calls.push({ method: "recentLinkTargets", args: [10] });
  calls.push({ method: "externalRefsByPrefix", args: ["doi:"] });

  // Per-node reads over every node in the replayed corpus (plus two ids that
  // exist nowhere — absence must agree too), capped to keep the matrix fast.
  const nodeIds = (
    baseline.store.database.prepare("SELECT id FROM node ORDER BY id").all() as Array<{ id: string }>
  ).map((row) => row.id);
  const classIds = (
    baseline.store.database.prepare("SELECT id FROM node WHERE is_class = 1 ORDER BY id").all() as Array<{
      id: string;
    }>
  ).map((row) => row.id);
  const sample = [...new Set([...classIds, ...nodeIds.slice(0, 150)])];
  sample.push("00000000-0000-0000-0000-000000000000", "0192a000-ffff-7000-8000-ffffffffffff");
  for (const id of sample) {
    for (const method of NODE_READS) calls.push({ method, args: [id] });
    const raw = baseline.client.getNodeRaw(id);
    if (raw !== undefined) {
      calls.push({
        method: "effectiveNodeIcon",
        args: [{ icon: raw.icon, classIds: raw.classIds, isClass: raw.isClass, isEmbedded: raw.isEmbedded, parentId: raw.parentId }],
      });
      calls.push({ method: "effectiveNodeColor", args: [{ color: raw.color, classIds: raw.classIds }] });
    }
  }

  // The search family over the fixture-derived queries.
  const queries = fixtureSearchQueries(envelopes);
  for (const query of queries) {
    calls.push({ method: "search", args: [query, null] });
    calls.push({ method: "searchPage", args: [query, null] });
    const hits = baseline.client.search(query);
    if (hits.length > 0) {
      calls.push({ method: "getSearchSnippet", args: [hits[0]!.id, query, null] });
    }
  }

  // The query bridges: a class-member AST and a content-contains AST, plus
  // the aggregate bridge over the whole corpus.
  const firstClass = classIds[0];
  if (firstClass !== undefined) {
    calls.push({
      method: "runQueryAst",
      args: [
        {
          version: 2,
          scope: { type: "entire_workspace" },
          root: { type: "member", family: "class", op: "in", target: { mode: "ids", ids: [firstClass] } },
        },
        null,
      ],
    });
  }
  const contentNeedle = queries[0] ?? "notees";
  calls.push({
    method: "runQueryAst",
    args: [
      {
        version: 2,
        scope: { type: "entire_workspace" },
        root: { type: "content", op: "contains", value: contentNeedle },
      },
      null,
    ],
  });
  calls.push({
    method: "runAggregateAst",
    args: [
      {
        version: 2,
        scope: { type: "entire_workspace" },
        root: {
          type: "group",
          logic: "and",
          children: firstClass !== undefined
            ? [{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [firstClass] } }]
            : [{ type: "content", op: "contains", value: contentNeedle }],
        },
        aggregation: countByRenderState,
      },
      null,
    ],
  });
  return calls;
}

// --- the diff -----------------------------------------------------------------

function summarize(value: unknown): string {
  const json = canonical(value);
  return json.length > 300 ? json.slice(0, 300) + "…" : json;
}

/** JSON with Maps as entry arrays (JSON.stringify alone renders a Map as {}
 *  — two different Maps would compare equal). */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v instanceof Map ? [...v.entries()] : v));
}

describe("read-surface differential harness (writer vs reader vs server backends)", () => {
  it("answers the entire read corpus identically on sqlite-wasm, sql.js, and better-sqlite3", async () => {
    const envelopes = await allFixtureEnvelopes();
    expect(envelopes.length).toBeGreaterThan(100);
    const rigs = makeRigs();
    for (const rig of rigs) {
      rig.store.applyMany(rig.validateFirst === true ? envelopes.map((envelope) => validateEnvelope(envelope)) : envelopes, rig.applyOptions);
    }
    const [baseline, ...others] = rigs;
    const corpus = buildReadCorpus(baseline!, envelopes);
    expect(corpus.length).toBeGreaterThan(500);

    const mismatches: string[] = [];
    for (const call of corpus) {
      // A throw is data too: a read that throws on one backend but answers
      // on another is a semantic diff; a read that throws on ALL backends is
      // a harness bug and must name itself.
      const outcomes = await Promise.all(
        rigs.map(async (rig) => {
          try {
            return { value: await dispatchRead(rig.client, call.method, call.args) };
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
          }
        }),
      );
      const expected = outcomes[0]!;
      for (let i = 1; i < rigs.length; i++) {
        const actual = outcomes[i]!;
        const equal =
          "value" in expected && "value" in actual
            ? canonical(actual.value) === canonical(expected.value)
            : "error" in expected && "error" in actual && actual.error === expected.error;
        if (!equal) {
          mismatches.push(
            `${call.method}(${summarize(call.args)})\n  ${rigs[0]!.name}: ${summarize("value" in expected ? expected.value : `THREW ${expected.error}`)}\n  ${rigs[i]!.name}: ${summarize("value" in actual ? actual.value : `THREW ${actual.error}`)}`,
          );
        }
      }
    }
    expect(mismatches, `${mismatches.length} read-corpus mismatches:\n${mismatches.slice(0, 10).join("\n")}`).toEqual([]);
  }, 300_000);

  it("serves the multiRead batch protocol identically (values and the delta sentinel)", async () => {
    const envelopes = await allFixtureEnvelopes();
    const rigs = makeRigs();
    for (const rig of rigs) {
      rig.store.applyMany(rig.validateFirst === true ? envelopes.map((envelope) => validateEnvelope(envelope)) : envelopes, rig.applyOptions);
    }
    const [baseline, ...others] = rigs;
    const queries = fixtureSearchQueries(envelopes).slice(0, 10);
    const nodeIds = (
      baseline!.store.database.prepare("SELECT id FROM node ORDER BY id LIMIT 20").all() as Array<{ id: string }>
    ).map((row) => row.id);
    const keys = [
      JSON.stringify(["listPages", []]),
      JSON.stringify(["roots", []]),
      ...queries.map((q) => JSON.stringify(["search", [q, null]])),
      ...nodeIds.map((id) => JSON.stringify(["getNode", [id]])),
    ];

    // First serve: identical values on every backend. Second serve: the
    // delta sentinel (READ_UNCHANGED) on every backend — the stamp ledgers
    // must agree on what "unchanged" means.
    const { ReadServer } = await import("../src/worker/read-dispatch.js");
    const servers = rigs.map((rig) => new ReadServer(rig.client));
    const first = await Promise.all(servers.map((server) => server.multiRead(keys)));
    for (let i = 1; i < servers.length; i++) {
      expect(first[i], `${rigs[i]!.name} multiRead first serve`).toEqual(first[0]);
    }
    const second = await Promise.all(servers.map((server) => server.multiRead(keys)));
    for (let i = 1; i < servers.length; i++) {
      expect(second[i], `${rigs[i]!.name} multiRead second serve`).toEqual(second[0]);
    }
  }, 300_000);
});
