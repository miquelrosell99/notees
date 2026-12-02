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
  planSourceFill,
  SYSTEM_PROPERTY_UUIDS,
  type LegacyCitekeyRow,
  type SourceFillGates,
  type SourceFillRecord,
  type SystemPropertyName,
} from "../src/index.js";

const FIXTURES = join(__dirname, "../fixtures/sources");

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as T;
}

const schemaIds = (names: string[]): Set<string> =>
  new Set(names.map((name) => SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName]));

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
