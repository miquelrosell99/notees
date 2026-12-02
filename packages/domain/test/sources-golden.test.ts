/**
 * The sources parity harness, domain half: the unified reconcile planner
 * (source-fill.json) and the legacy-citekey migration inventory
 * (citekey-migration.json). Vectors are language-independent JSON
 * (packages/domain/fixtures/sources/); a vector carrying `change`
 * annotations records an intentional behavior change — the harness always
 * asserts `expect`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildLegacyCitekeyInventory,
  citationEntryFromRows,
  classifySourceInput,
  compileCitekeyPattern,
  deriveLibraryCitekeys,
  derivedCitekeyFingerprint,
  generateCitekey,
  groupSourceDuplicates,
  planSourceFill,
  publicationYear,
  sourceVenueFor,
  SYSTEM_PROPERTY_UUIDS,
  agentCitationNameFromRows,
  type CitekeyEntry,
  type DerivedCitekeyNode,
  type LegacyCitekeyRow,
  type SourceDuplicateRow,
  type SourceFillGates,
  type SourceFillRecord,
  type SystemClassName,
  type SystemPropertyName,
} from "../src/index.js";

const FIXTURES = join(__dirname, "../fixtures/sources");

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as T;
}

const schemaIds = (names: string[]): Set<string> =>
  new Set(names.map((name) => SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName]));

// --- citekey-pattern.json ------------------------------------------------------

interface PatternVector {
  name: string;
  pattern: string;
  entry: CitekeyEntry;
  expect: { ok: true; rendered: string } | { ok: false; errorContains: string };
}

describe("golden: citekey pattern compile + render", () => {
  const { vectors } = fixture<{ vectors: PatternVector[] }>("citekey-pattern.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      const compiled = compileCitekeyPattern(vector.pattern);
      if (vector.expect.ok) {
        if (!compiled.ok) throw new Error(`expected compile, got: ${compiled.error}`);
        expect(compiled.render(vector.entry)).toBe(vector.expect.rendered);
      } else {
        if (compiled.ok) throw new Error("expected the compile to fail");
        expect(compiled.error).toContain(vector.expect.errorContains);
      }
    });
  }
});

// --- citekey-generate.json -----------------------------------------------------

interface GenerateVector {
  name: string;
  pattern: string | null;
  entry: CitekeyEntry;
  existing: string[];
  expect: string;
}

describe("golden: citekey generation + collision suffixing", () => {
  const { vectors } = fixture<{ vectors: GenerateVector[] }>("citekey-generate.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      expect(
        generateCitekey(vector.pattern ?? undefined, vector.entry, vector.existing),
      ).toBe(vector.expect);
    });
  }
});

// --- source-input.json -----------------------------------------------------------

interface ClassifyVector {
  name: string;
  input: string;
  expect: { kind: string; value?: string; url?: string } | null;
}

describe("golden: add-source input classification", () => {
  const { vectors } = fixture<{ vectors: ClassifyVector[] }>("source-input.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      expect(classifySourceInput(vector.input)).toEqual(vector.expect);
    });
  }
});

// --- source-duplicates.json ------------------------------------------------------

interface DuplicatesVector {
  name: string;
  rows: SourceDuplicateRow[];
  expect: string[][];
}

describe("golden: source duplicate grouping", () => {
  const { vectors } = fixture<{ vectors: DuplicatesVector[] }>("source-duplicates.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      const groups = groupSourceDuplicates(vector.rows).map((group) =>
        group.members.map((member) => member.id),
      );
      expect(groups).toEqual(vector.expect);
      // Determinism: shuffled (reversed) input yields identical output.
      const reversed = groupSourceDuplicates([...vector.rows].reverse()).map((group) =>
        group.members.map((member) => member.id),
      );
      expect(reversed).toEqual(vector.expect);
    });
  }
});

// --- source-display.json ---------------------------------------------------------

interface DisplayRow {
  schema: string;
  value: unknown;
}

const displayRows = (rows: DisplayRow[]): Array<{ propertySchemaId: string; value: unknown }> =>
  rows.map((row) => ({
    propertySchemaId: SYSTEM_PROPERTY_UUIDS[row.schema as SystemPropertyName],
    value: row.value,
  }));

interface DisplayFixture {
  yearVectors: Array<{ name: string; value: unknown; expect: number | null }>;
  venueVectors: Array<{ name: string; classKey: string; rows: DisplayRow[]; expect: string }>;
  entryVectors: Array<{
    name: string;
    title: string;
    rows: DisplayRow[];
    agents: Record<string, { title: string; rows: DisplayRow[] }>;
    expect: { authors: string[]; year: number | null; title: string };
  }>;
}

describe("golden: source display derivation", () => {
  const fixtureData = fixture<DisplayFixture>("source-display.json");

  for (const vector of fixtureData.yearVectors) {
    it(`year: ${vector.name}`, () => {
      expect(publicationYear(vector.value)).toBe(vector.expect);
    });
  }

  for (const vector of fixtureData.venueVectors) {
    it(`venue: ${vector.name}`, () => {
      expect(
        sourceVenueFor(vector.classKey as SystemClassName, displayRows(vector.rows)),
      ).toBe(vector.expect);
    });
  }

  for (const vector of fixtureData.entryVectors) {
    it(`entry: ${vector.name}`, () => {
      const entry = citationEntryFromRows(displayRows(vector.rows), {
        agentName: (agentId) => {
          const agent = vector.agents[agentId];
          if (agent === undefined) return null;
          return agentCitationNameFromRows(displayRows(agent.rows)) ?? agent.title;
        },
        title: vector.title,
      });
      expect(entry).toEqual(vector.expect);
    });
  }
});

// --- source-fill.json ----------------------------------------------------------

interface FillVector {
  name: string;
  record: SourceFillRecord;
  gates: { held: string[]; known?: string[]; eligible?: string[]; roster?: string[] };
  expect: {
    fills: Array<{ name: string; value: string }>;
    dateYear: number | null;
    authors: string[] | null;
    editors: string[] | null;
    excluded: Array<{ name: string; reason: string; value?: string }>;
  };
}

describe("golden: the unified reconcile planner", () => {
  const { vectors } = fixture<{ vectors: FillVector[] }>("source-fill.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      const gates: SourceFillGates = {
        held: schemaIds(vector.gates.held),
        ...(vector.gates.known !== undefined
          ? { known: (schemaId: string) => schemaIds(vector.gates.known!).has(schemaId) }
          : {}),
        ...(vector.gates.eligible !== undefined
          ? { eligible: (schemaId: string) => schemaIds(vector.gates.eligible!).has(schemaId) }
          : {}),
        ...(vector.gates.roster !== undefined
          ? { roster: new Set(vector.gates.roster as SystemPropertyName[]) }
          : {}),
      };
      const plan = planSourceFill(vector.record, gates);
      expect({
        fills: plan.fills.map((fill) => ({ name: fill.name, value: fill.value })),
        dateYear: plan.dateYear,
        authors: plan.authors,
        editors: plan.editors,
        excluded: plan.excluded,
      }).toEqual(vector.expect);
      // The planned schema ids are the reserved ones for their pool names.
      for (const fill of plan.fills) {
        expect(fill.schemaId).toBe(SYSTEM_PROPERTY_UUIDS[fill.name]);
      }
    });
  }
});

// --- citekey-derive.json ---------------------------------------------------------

interface DeriveVector {
  name: string;
  pattern: string | null;
  nodes: DerivedCitekeyNode[];
  expect: Record<string, string>;
}

describe("golden: derived citekeys (the cutover authority)", () => {
  const { vectors } = fixture<{ vectors: DeriveVector[] }>("citekey-derive.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      const derived = deriveLibraryCitekeys(vector.pattern ?? undefined, vector.nodes);
      expect(Object.fromEntries(derived)).toEqual(vector.expect);
      // Determinism: any input order derives the identical map.
      const shuffled = deriveLibraryCitekeys(vector.pattern ?? undefined, [
        ...vector.nodes,
      ].reverse());
      expect(Object.fromEntries(shuffled)).toEqual(vector.expect);
    });
  }

  it("the fingerprint covers every derivation input (cache-invalidation contract)", () => {
    const base: DerivedCitekeyNode[] = [
      { nodeId: "a", entry: { authors: ["Lovelace, Ada"], year: 1843, title: "Notes" } },
      { nodeId: "b", entry: { authors: ["Curie, Marie"], year: 1903, title: "Radium" }, pinnedKey: "curie" },
    ];
    const fingerprint = derivedCitekeyFingerprint(undefined, base);
    // Input order never changes the fingerprint.
    expect(derivedCitekeyFingerprint(undefined, [...base].reverse())).toBe(fingerprint);
    // The pattern is an input.
    expect(derivedCitekeyFingerprint("[auth]", base)).not.toBe(fingerprint);
    // A metadata edit is an input.
    expect(
      derivedCitekeyFingerprint(undefined, [
        { ...base[0]!, entry: { ...base[0]!.entry, year: 1844 } },
        base[1]!,
      ]),
    ).not.toBe(fingerprint);
    // A pin flip is an input.
    expect(
      derivedCitekeyFingerprint(undefined, [base[0]!, { ...base[1]!, pinnedKey: null }]),
    ).not.toBe(fingerprint);
    // A member joining/leaving (the collision set) is an input.
    expect(derivedCitekeyFingerprint(undefined, [base[0]!])).not.toBe(fingerprint);
    expect(
      derivedCitekeyFingerprint(undefined, [
        ...base,
        { nodeId: "c", entry: { authors: [], year: null, title: "" } },
      ]),
    ).not.toBe(fingerprint);
  });

  it("wiping the cache and recomputing yields identical output", () => {
    const nodes: DerivedCitekeyNode[] = [
      { nodeId: "a", entry: { authors: ["Lovelace, Ada"], year: 1843, title: "Notes" } },
      { nodeId: "b", entry: { authors: ["Lovelace, Ada"], year: 1843, title: "Notes" } },
    ];
    const first = deriveLibraryCitekeys(undefined, nodes);
    const recomputed = deriveLibraryCitekeys(undefined, nodes);
    expect(Object.fromEntries(recomputed)).toEqual(Object.fromEntries(first));
  });
});

// --- citekey-migration.json ------------------------------------------------------

interface MigrationVector {
  name: string;
  rows: LegacyCitekeyRow[];
  expect: {
    classes: string[];
    counts: Record<string, number>;
  };
}

describe("golden: the legacy citekey migration inventory", () => {
  const { vectors } = fixture<{ vectors: MigrationVector[] }>("citekey-migration.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      const inventory = buildLegacyCitekeyInventory(vector.rows);
      expect(inventory.rows.map((row) => row.class)).toEqual(vector.expect.classes);
      expect(inventory.counts).toEqual(vector.expect.counts);
      // Determinism: shuffled input yields the identical inventory.
      const shuffled = buildLegacyCitekeyInventory([...vector.rows].reverse());
      expect(shuffled).toEqual(inventory);
    });
  }
});
