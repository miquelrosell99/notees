/**
 * graph-baseline-seed.mts — seed the deterministic graph-baseline workspace
 * (the generateGraphTopology shape from scripts/graph-baseline.mts, seed 42)
 * into a THROWAWAY sync stack through the relay /batch route (the one lawful
 * write path), so the browser half of the graph performance baseline can be
 * captured against the same 7k/10k shapes the engine baseline measured.
 *
 * Run from the repo root (tsx resolves the .mts generator import):
 *   pnpm --filter @notees/server exec tsx scripts/screenshots/graph-baseline-seed.mts
 *
 * Env:
 *   GRAPH_SYNC_URL   sync base URL          (default http://127.0.0.1:8391)
 *   GRAPH_SIZE       node count             (default 7000)
 *   GRAPH_SEED       generator seed         (default 42)
 *   GRAPH_EMAIL      account email          (default graphbase@example.com)
 *   GRAPH_PASSWORD   account password       (default graphbase-throwaway-pw)
 *   GRAPH_OUT        realized-histogram JSON output path
 *                    (default /tmp/graph-baseline-seed-<size>.json)
 *
 * Translation (generator family → lawful ops):
 *   - class/tag prefix nodes → class.create (tags ARE classes here, matching
 *     the generator's isClass prefix);
 *   - pages → object.create {parentId, isEmbedded:false, classIds, tagIds}
 *     (parent/class/tag families exact — they ride the create fields);
 *   - mention family → single-mention BLOCKS (a main page's own content
 *     flattens to text-only, so mentions ride embedded children; the graph
 *     rolls the block's mention up to its page). The single-mention block
 *     count is topped up so the REALIZED mention count matches the generator
 *     after the semantic/temporal byproducts below;
 *   - property family → one global node-typed ("object") property schema +
 *     one property.set {nodeId} per generator property edge (exact);
 *   - semantic family → one block per generator semantic edge mentioning
 *     exactly its two endpoints, parented under the edge's source page —
 *     the co-occurrence projection derives the edge at weight 1 (the
 *     generator's 1–6 weight spread is NOT reproduced — recorded gap), and
 *     each such block also contributes its non-self mention as a byproduct
 *     mention edge (accounted in the top-up above);
 *   - temporal family → one day page per edge (the day-co-occurrence
 *     projection links the day's mentioned targets pairwise; one pair per
 *     day keeps the realized set exact at weight 1), seeded only up to one
 *     year of day pages (366) so the date chain stays ~5% of the node count
 *     — the generator's full temporal count is NOT reached (recorded gap).
 *     The chain uses the deterministic content-addressed date ids + system
 *     classes (the ensureDateChain shape, fixture is-embedded-date-chain).
 *
 * The script prints the realized family histogram (also written to
 * GRAPH_OUT) — the audit quotes it next to the generator's own histogram.
 * Deterministic: same size + seed → same envelopes (ids derive from the
 * generator index space; only envelope ids/HLC/timestamps are wall-clock).
 */

import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

import { generateGraphTopology } from "../graph-baseline.mts";

const SYNC = (process.env.GRAPH_SYNC_URL ?? "http://127.0.0.1:8391").replace(/\/$/, "");
const SIZE = parseInt(process.env.GRAPH_SIZE ?? "7000", 10);
const SEED = parseInt(process.env.GRAPH_SEED ?? "42", 10);
const EMAIL = process.env.GRAPH_EMAIL ?? "graphbase@example.com";
const PASSWORD = process.env.GRAPH_PASSWORD ?? "graphbase-throwaway-pw";
const OUT = process.env.GRAPH_OUT ?? `/tmp/graph-baseline-seed-${SIZE}.json`;
const BATCH = 1000; // relay MAX_BATCH_ENVELOPES

/** The server's stable default workspace id (apps/server/src/identity.ts). */
function deriveUuid(input: string): string {
  const digest = createHash("sha256").update(input).digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
const WS = deriveUuid("notees:workspace:default");

const ACTOR = "10ad7e57-0000-7000-8000-000000000001";
const PROPERTY_SCHEMA_ID = "00000000-0000-7000-8000-00000000beef";

// System seeds (packages/domain/src/seeds.ts — fixed, never regenerated).
const DAY_CLASS_ID = "00000000-0000-0000-0001-000000000005";
const MONTH_CLASS_ID = "00000000-0000-0000-0001-000000000004";
const YEAR_CLASS_ID = "00000000-0000-0000-0001-000000000003";

/** Deterministic date-chain ids (the content-addressed shape the
 *  is-embedded-date-chain fixture pins). */
const yearNodeId = (year: number): string =>
  `00000000-0000-0000-00bb-${String(year)}00000000`;
const monthNodeId = (year: number, month: number): string =>
  `00000000-0000-0000-00aa-${String(year)}${String(month).padStart(2, "0")}000000`;
const dayNodeId = (year: number, month: number, day: number): string =>
  `00000000-0000-0000-00dd-${String(year)}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}0000`;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function login(): Promise<string> {
  const res = await fetch(`${SYNC}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (res.status === 401 || res.status === 404 || res.status === 400) {
    // Fresh throwaway stack (wiped data dir): create the account first.
    const signup = await fetch(`${SYNC}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    if (!signup.ok) throw new Error(`signup failed: ${signup.status} ${await signup.text()}`);
    const { token } = (await signup.json()) as { token?: string };
    if (typeof token !== "string" || token === "") throw new Error("signup returned no token");
    return token;
  }
  if (!res.ok) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  const { token } = (await res.json()) as { token?: string };
  if (typeof token !== "string" || token === "") throw new Error("login returned no token");
  return token;
}

let lastPhysical = 0;
let logical = 0;
function nextHlc(): { physical: number; logical: number } {
  const physical = Date.now();
  if (physical === lastPhysical) logical += 1;
  else {
    lastPhysical = physical;
    logical = 0;
  }
  return { physical, logical };
}

let envelopeCounter = 0;
function envelope(objectId: string, opType: string, payload: Record<string, unknown>) {
  envelopeCounter += 1;
  return {
    id: `0192c000-0000-7000-8000-${envelopeCounter.toString(16).padStart(12, "0")}`,
    protocolVersion: 3,
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "graph-baseline-seed",
    client: "agent:graph-baseline",
    hlc: nextHlc(),
    affectedNodeIds: [objectId],
    opType,
    timestamp: new Date().toISOString(),
    payload,
  };
}

async function postBatch(token: string, envelopes: unknown[]): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${SYNC}/api/relay/v2/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-workspace-id": WS,
      },
      body: JSON.stringify({ envelopes }),
      signal: AbortSignal.timeout(300_000),
    });
    if (res.status === 200) {
      const body = (await res.json()) as { savedCount?: number };
      if (body.savedCount !== envelopes.length) {
        throw new Error(`batch saved ${body.savedCount}/${envelopes.length}`);
      }
      return;
    }
    if (res.status === 429 && attempt < 12) {
      console.log(`429 rate-limited, waiting 15s (attempt ${attempt + 1})`);
      await sleep(15_000);
      continue;
    }
    throw new Error(`batch failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

// --- build the envelope plan -------------------------------------------------

const topology = generateGraphTopology(SIZE, SEED);
const pages = topology.nodes.filter((n) => !n.isClass);
const classNodes = topology.nodes.filter((n) => n.isClass);

const edgesOf = (kind: string) => topology.edges.filter((e) => e.kind === kind);
const mentionEdges = edgesOf("mention");
const propertyEdges = edgesOf("property");
const semanticEdges = edgesOf("semantic");
const temporalEdges = edgesOf("temporal");

// Tag memberships ride the page creates (the generator emits them as edges).
const tagIdsByPage = new Map<string, string[]>();
for (const edge of edgesOf("tag")) {
  const list = tagIdsByPage.get(edge.source) ?? [];
  list.push(edge.target);
  tagIdsByPage.set(edge.source, list);
}

const TEMPORAL_CAP = 366; // one year of day pages keeps the chain ~5% of nodes
const temporalSeeded = temporalEdges.slice(0, TEMPORAL_CAP);

// Realized mention count = single-mention blocks + 1 byproduct per semantic
// block (the non-self mention) + 2 per day block. Top up to the generator's
// mention count with single-mention blocks.
const mentionTopUp = Math.max(
  0,
  mentionEdges.length - semanticEdges.length - 2 * temporalSeeded.length,
);

/** Deterministic block/element ids continue the generator's index space. */
let derivedIdCounter = SIZE;
function derivedId(): string {
  derivedIdCounter += 1;
  return `00000000-0000-7000-8000-${derivedIdCounter.toString(16).padStart(12, "0")}`;
}

type Envelope = ReturnType<typeof envelope>;
const plan: Envelope[] = [];

for (const cls of classNodes) {
  plan.push(
    envelope(cls.id, "class.create", {
      classId: cls.id,
      contentAst: [{ type: "text", text: `Class ${cls.id.slice(-6)}` }],
    }),
  );
}
plan.push(
  envelope(PROPERTY_SCHEMA_ID, "propertySchema.create", {
    propertySchemaId: PROPERTY_SCHEMA_ID,
    name: "baseline-ref",
    type: "object",
    multi: true,
  }),
);
for (const page of pages) {
  plan.push(
    envelope(page.id, "object.create", {
      objectId: page.id,
      // The generator's first page can draw ITSELF as its parent (index
      // pageStart + floor(rng()*0)); a self-parent is unlawful on the wire
      // and the projection drops the self-loop edge anyway — seed it
      // parentless (realized topology identical).
      parentId: page.parentId === page.id ? null : page.parentId,
      isEmbedded: false,
      classIds: page.classIds,
      tagIds: tagIdsByPage.get(page.id) ?? [],
      contentAst: [{ type: "text", text: `Page ${page.id.slice(-6)}` }],
    }),
  );
}
for (const edge of mentionEdges.slice(0, mentionTopUp)) {
  const blockId = derivedId();
  plan.push(
    envelope(blockId, "object.create", {
      objectId: blockId,
      parentId: edge.source,
      isEmbedded: true,
      classIds: [],
      tagIds: [],
      contentAst: [{ type: "mention", targetNodeId: edge.target, text: "ref" }],
    }),
  );
}
for (const edge of propertyEdges) {
  plan.push(
    envelope(edge.source, "property.set", {
      objectId: edge.source,
      propertySchemaId: PROPERTY_SCHEMA_ID,
      value: { nodeId: edge.target },
      elementId: derivedId(),
      idx: 0,
    }),
  );
}
for (const edge of semanticEdges) {
  const blockId = derivedId();
  plan.push(
    envelope(blockId, "object.create", {
      objectId: blockId,
      parentId: edge.source,
      isEmbedded: true,
      classIds: [],
      tagIds: [],
      contentAst: [
        { type: "mention", targetNodeId: edge.source, text: "self" },
        { type: "mention", targetNodeId: edge.target, text: "ref" },
      ],
    }),
  );
}

// Temporal: the 2024 day chain (year → months → days as needed), then one
// pair-mention block per seeded temporal edge under its own day page.
const dayIds: string[] = [];
{
  const yearId = yearNodeId(2024);
  plan.push(
    envelope(yearId, "object.create", {
      objectId: yearId,
      parentId: null,
      isEmbedded: false,
      classIds: [YEAR_CLASS_ID],
      tagIds: [],
      contentAst: [{ type: "text", text: "2024" }],
    }),
  );
  const needed = temporalSeeded.length;
  let dayIndex = 0;
  for (let month = 1; month <= 12 && dayIndex < needed; month++) {
    const monthId = monthNodeId(2024, month);
    plan.push(
      envelope(monthId, "object.create", {
        objectId: monthId,
        parentId: yearId,
        isEmbedded: false,
        classIds: [MONTH_CLASS_ID],
        tagIds: [],
        contentAst: [{ type: "text", text: `2024-${String(month).padStart(2, "0")}` }],
      }),
    );
    const daysInMonth = new Date(Date.UTC(2024, month, 0)).getUTCDate();
    for (let day = 1; day <= daysInMonth && dayIndex < needed; day++) {
      const dayId = dayNodeId(2024, month, day);
      plan.push(
        envelope(dayId, "object.create", {
          objectId: dayId,
          parentId: monthId,
          isEmbedded: false,
          classIds: [DAY_CLASS_ID],
          tagIds: [],
          contentAst: [{ type: "text", text: `2024-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` }],
        }),
      );
      dayIds.push(dayId);
      dayIndex += 1;
    }
  }
}
temporalSeeded.forEach((edge, i) => {
  const blockId = derivedId();
  plan.push(
    envelope(blockId, "object.create", {
      objectId: blockId,
      parentId: dayIds[i]!,
      isEmbedded: true,
      classIds: [],
      tagIds: [],
      contentAst: [
        { type: "mention", targetNodeId: edge.source, text: "a" },
        { type: "mention", targetNodeId: edge.target, text: "b" },
      ],
    }),
  );
});

// --- realized histogram (what the projection will derive) --------------------

const realized = {
  size: SIZE,
  seed: SEED,
  generator: {
    nodes: topology.nodes.length,
    edges: topology.edges.length,
    byKind: Object.fromEntries(
      ["parent", "class", "tag", "mention", "property", "semantic", "temporal"].map((k) => [
        k,
        edgesOf(k).length,
      ]),
    ),
  },
  seeded: {
    nodes: topology.nodes.length + 1 + 12 + dayIds.length, // + year/month/day chain
    dateChainNodes: 1 + 12 + dayIds.length,
    envelopes: plan.length,
    byKind: {
      parent: pages.filter((p) => p.parentId !== null && p.parentId !== p.id).length,
      class: pages.reduce((sum, p) => sum + p.classIds.length, 0),
      tag: [...tagIdsByPage.values()].reduce((sum, l) => sum + l.length, 0),
      mention: mentionTopUp + semanticEdges.length + 2 * temporalSeeded.length,
      property: propertyEdges.length,
      semantic: semanticEdges.length + temporalSeeded.length,
      temporal: temporalSeeded.length,
    },
    notes: [
      "semantic edges realize at weight 1 (generator spread 1-6 not reproduced)",
      `temporal capped at ${TEMPORAL_CAP} day pages (${temporalSeeded.length} of ${temporalEdges.length} generator edges)`,
      "node createdAt stamps are seed wall-clock, not the generator's 18-month spread",
      "edge endpoint pairs are the generator's own; block/element ids are deterministic derivatives",
    ],
  },
};

// --- send --------------------------------------------------------------------

const token = await login();
console.log(`seeding ${SYNC} workspace ${WS}: ${plan.length} envelopes (${SIZE} nodes, seed ${SEED})…`);
const t0 = Date.now();
for (let start = 0; start < plan.length; start += BATCH) {
  await postBatch(token, plan.slice(start, start + BATCH));
  const done = Math.min(start + BATCH, plan.length);
  console.log(`sent ${done}/${plan.length} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
writeFileSync(OUT, `${JSON.stringify(realized, null, 2)}\n`);
console.log(`SEED_DONE ${plan.length} envelopes in ${((Date.now() - t0) / 1000).toFixed(1)}s → ${OUT}`);
console.log(JSON.stringify(realized.seeded.byKind));
