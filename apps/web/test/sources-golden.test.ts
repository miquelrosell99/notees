/**
 * The sources parity harness (the golden behavior corpus —
 * packages/domain/fixtures/sources/). Every vector file is
 * language-independent JSON; this suite pins the CURRENT web implementation
 * against it so the slice-1 domain extraction and the sibling clients
 * (GTK/Flutter) replicate byte-identical behavior. Vectors carrying a
 * `change` annotation record an intentional behavior change — the harness
 * always asserts `expect` (the current contract).
 */

import { describe, expect, it } from "vitest";

import { SYSTEM_PROPERTY_UUIDS, type SystemClassName, type SystemPropertyName } from "@notees/domain";

import type { ClientNode, EffectiveProperty } from "../src/core/workspace-client/index.js";
import { groupSourceDuplicates } from "../src/features/sources/duplicates.js";
import {
  compileCitekeyPattern,
  type CitekeyEntry,
} from "../src/features/sources/citekey.js";
import { classifySourceInput } from "../src/features/sources/resolver.js";
import { generateCitekey } from "../src/features/modals/quickCreate.js";
import {
  citekeyEntryOf,
  publicationYear,
  sourceVenueFor,
  type SourcesReadSurface,
} from "../src/features/sources/sourcesQuery.js";

// The corpus rides ?raw imports (the web build shims node:fs/node:path —
// vite/client types the ?raw modules, so no tsconfig change is needed).
import citekeyPatternRaw from "../../../packages/domain/fixtures/sources/citekey-pattern.json?raw";
import citekeyGenerateRaw from "../../../packages/domain/fixtures/sources/citekey-generate.json?raw";
import sourceInputRaw from "../../../packages/domain/fixtures/sources/source-input.json?raw";
import sourceDuplicatesRaw from "../../../packages/domain/fixtures/sources/source-duplicates.json?raw";
import sourceDisplayRaw from "../../../packages/domain/fixtures/sources/source-display.json?raw";

const RAW: Record<string, string> = {
  "citekey-pattern.json": citekeyPatternRaw,
  "citekey-generate.json": citekeyGenerateRaw,
  "source-input.json": sourceInputRaw,
  "source-duplicates.json": sourceDuplicatesRaw,
  "source-display.json": sourceDisplayRaw,
};

function fixture<T>(name: string): T {
  return JSON.parse(RAW[name]!) as T;
}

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

interface DuplicateRow {
  id: string;
  title: string;
  authorsText: string;
  year: number | null;
  doi: string;
  isbn: string;
  citekey: string;
}

interface DuplicatesVector {
  name: string;
  rows: DuplicateRow[];
  expect: string[][];
}

describe("golden: source duplicate grouping", () => {
  const { vectors } = fixture<{ vectors: DuplicatesVector[] }>("source-duplicates.json");
  for (const vector of vectors) {
    it(vector.name, () => {
      const rows = vector.rows as unknown as Parameters<typeof groupSourceDuplicates>[0];
      const groups = groupSourceDuplicates(rows).map((group) => group.members.map((m) => m.id));
      expect(groups).toEqual(vector.expect);
      // Determinism: shuffled (reversed) input yields identical output.
      const reversed = groupSourceDuplicates([...rows].reverse()).map((group) =>
        group.members.map((m) => m.id),
      );
      expect(reversed).toEqual(vector.expect);
    });
  }
});

// --- source-display.json ---------------------------------------------------------

const SCHEMA_ID = (name: string): string => SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName];

function effectiveRows(
  rows: Array<{ schema: string; value: unknown }>,
): EffectiveProperty[] {
  return rows.map(
    (row) =>
      ({
        propertySchemaId: SCHEMA_ID(row.schema),
        value: row.value,
        source: "authored",
      }) as EffectiveProperty,
  );
}

interface DisplayFixture {
  yearVectors: Array<{ name: string; value: unknown; expect: number | null }>;
  venueVectors: Array<{
    name: string;
    classKey: string;
    rows: Array<{ schema: string; value: unknown }>;
    expect: string;
  }>;
  entryVectors: Array<{
    name: string;
    title: string;
    rows: Array<{ schema: string; value: unknown }>;
    agents: Record<string, { title: string; rows: Array<{ schema: string; value: unknown }> }>;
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
      expect(sourceVenueFor(vector.classKey as SystemClassName, effectiveRows(vector.rows))).toBe(
        vector.expect,
      );
    });
  }

  for (const vector of fixtureData.entryVectors) {
    it(`entry: ${vector.name}`, () => {
      const sourceId = "00000000-0000-7000-8000-000000000001";
      const nodes = new Map<string, ClientNode>();
      const rowsById = new Map<string, EffectiveProperty[]>();
      nodes.set(sourceId, {
        id: sourceId,
        contentAst: [{ type: "text", text: vector.title }],
        classIds: [],
        isClass: false,
      } as unknown as ClientNode);
      rowsById.set(sourceId, effectiveRows(vector.rows));
      for (const [agentId, agent] of Object.entries(vector.agents)) {
        nodes.set(agentId, {
          id: agentId,
          contentAst: [{ type: "text", text: agent.title }],
          classIds: [],
          isClass: false,
        } as unknown as ClientNode);
        rowsById.set(agentId, effectiveRows(agent.rows));
      }
      const client = {
        runQueryAst: () => ({ ids: [] }),
        getNode: (id: string) => nodes.get(id),
        getNodeRaw: (id: string) => nodes.get(id) as { id: string; isActive: boolean } | undefined,
        getEffectiveProperties: (id: string) => rowsById.get(id) ?? [],
        getClassParents: () => [],
        getClassMembers: () => [],
        getDisplayName: (id: string) => {
          const node = nodes.get(id);
          const token = node?.contentAst?.[0];
          return node !== undefined && token !== undefined && token.type === "text"
            ? token.text
            : null;
        },
      } satisfies SourcesReadSurface;
      const entry = citekeyEntryOf(client, nodes.get(sourceId)!);
      expect(entry).toEqual(vector.expect);
    });
  }
});
