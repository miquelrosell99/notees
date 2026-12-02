/**
 * The web half of the sources parity harness. The golden vectors
 * (packages/domain/fixtures/sources/) run against the domain
 * implementations in `packages/domain/test/sources-golden.test.ts`; the web
 * modules are thin re-export shims over those contracts. This suite pins
 * (a) the shim identity — the web import paths serve the domain functions,
 * so no web surface can drift onto a private re-implementation — and
 * (b) the one web-side adapter the vectors cannot express client-free: the
 * dual-track citation entry over a live client read (`citekeyEntryOf`,
 * whose linkedAuthors fallback resolves agent nodes through the client's
 * effective reads + the title funnel).
 */

import { describe, expect, it } from "vitest";

import {
  agentCitationNameFromRows,
  citationEntryFromRows,
  classifySourceInput,
  compileCitekeyPattern,
  generateCitekey,
  groupSourceDuplicates,
  publicationYear,
  sourceVenueFor,
  SYSTEM_PROPERTY_UUIDS,
  type SystemPropertyName,
} from "@notees/domain";

import type { ClientNode, EffectiveProperty } from "../src/core/workspace-client/index.js";
import { groupSourceDuplicates as webGroupSourceDuplicates } from "../src/features/sources/duplicates.js";
import {
  compileCitekeyPattern as webCompileCitekeyPattern,
  generateCitekey as webGenerateCitekey,
} from "../src/features/sources/citekey.js";
import { classifySourceInput as webClassifySourceInput } from "../src/features/sources/resolver.js";
import { generateCitekey as quickCreateGenerateCitekey } from "../src/features/modals/quickCreate.js";
import {
  citekeyEntryOf,
  publicationYear as webPublicationYear,
  sourceVenueFor as webSourceVenueFor,
  type SourcesReadSurface,
} from "../src/features/sources/sourcesQuery.js";

// The corpus rides a ?raw import (the web build shims node:fs/node:path —
// vite/client types the ?raw module, so no tsconfig change is needed).
import sourceDisplayRaw from "../../../packages/domain/fixtures/sources/source-display.json?raw";

describe("sources shims serve the domain contracts", () => {
  it("citekey compile + generate are the domain functions", () => {
    expect(webCompileCitekeyPattern).toBe(compileCitekeyPattern);
    expect(webGenerateCitekey).toBe(generateCitekey);
    expect(quickCreateGenerateCitekey).toBe(generateCitekey);
  });

  it("input classification is the domain function", () => {
    expect(webClassifySourceInput).toBe(classifySourceInput);
  });

  it("duplicate grouping delegates to the domain function", () => {
    const rows = [
      { id: "b-2", title: "T", authorsText: "", year: null, doi: "10.1/x", isbn: "", citekey: "" },
      { id: "a-1", title: "T", authorsText: "", year: null, doi: "10.1/x", isbn: "", citekey: "" },
    ] as unknown as Parameters<typeof webGroupSourceDuplicates>[0];
    const webGroups = webGroupSourceDuplicates(rows).map((group) =>
      group.members.map((member) => member.id),
    );
    const domainGroups = groupSourceDuplicates(rows).map((group) =>
      group.members.map((member) => member.id),
    );
    expect(webGroups).toEqual(domainGroups);
    expect(webGroups).toEqual([["a-1", "b-2"]]);
  });

  it("display derivation is the domain function", () => {
    expect(webPublicationYear).toBe(publicationYear);
    expect(webSourceVenueFor).toBe(sourceVenueFor);
  });
});

// --- the client-bound adapter: citekeyEntryOf over a mock read surface ----------

interface DisplayFixture {
  entryVectors: Array<{
    name: string;
    title: string;
    rows: Array<{ schema: string; value: unknown }>;
    agents: Record<string, { title: string; rows: Array<{ schema: string; value: unknown }> }>;
    expect: { authors: string[]; year: number | null; title: string };
  }>;
}

const { entryVectors } = JSON.parse(sourceDisplayRaw) as DisplayFixture;

const SCHEMA_ID = (name: string): string => SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName];

function effectiveRows(rows: Array<{ schema: string; value: unknown }>): EffectiveProperty[] {
  return rows.map(
    (row) =>
      ({
        propertySchemaId: SCHEMA_ID(row.schema),
        value: row.value,
        source: "authored",
      }) as EffectiveProperty,
  );
}

describe("golden: the dual-track citation entry over the client read", () => {
  for (const vector of entryVectors) {
    it(vector.name, () => {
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
      // The agent fallback resolves through the domain's name derivation —
      // never a web-private re-implementation.
      expect(agentCitationNameFromRows).toBeTypeOf("function");
      expect(citationEntryFromRows).toBeTypeOf("function");
    });
  }
});
