/**
 * The resolver golden-record harness (the sources parity corpus —
 * apps/server/test/fixtures/resolver-records.json): each vector stubs fetch
 * by URL substring and drives the REAL route entry
 * (`resolveSourceMetadata`) through a minimal fake context, pinning the
 * provider normalization contract — the unified record shape, the error
 * taxonomy, and the Unpaywall enrichment — language-independently so the
 * sibling clients can replicate it. The slice-4 provider-registry refactor
 * must keep every vector green.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerContext } from "../src/context.js";
import { AppError } from "../src/errors.js";
import { resolveSourceMetadata } from "../src/resolve-source.js";
import { RESOLVER_PROVIDERS } from "../src/resolver/registry.js";

interface ResolverVector {
  name: string;
  kind: "doi" | "isbn" | "arxiv" | "pmid" | "ads";
  identifier: string;
  adsApiToken?: string;
  responses: Array<{
    urlContains: string;
    status: number;
    json?: unknown;
    text?: string;
  }>;
  expect?: Record<string, unknown>;
  expectError?: { status: number; code: string; messageContains?: string };
}

const { vectors } = JSON.parse(
  readFileSync(join(__dirname, "fixtures/resolver-records.json"), "utf8"),
) as { vectors: ResolverVector[] };

function fakeContext(): ServerContext {
  return {
    config: { resolverTimeoutMs: 5000 },
    resolverCache: { get: () => null, set: () => {} },
    workspaces: { storeFor: () => ({ getFeatureRow: () => undefined }) },
  } as unknown as ServerContext;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("fetch called without a per-test stub", { status: 500 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the provider registry", () => {
  it("covers exactly the five identifier kinds, each adapter keyed by its own kind", () => {
    expect(Object.keys(RESOLVER_PROVIDERS).sort()).toEqual(["ads", "arxiv", "doi", "isbn", "pmid"]);
    for (const [kind, provider] of Object.entries(RESOLVER_PROVIDERS)) {
      expect(provider.kind).toBe(kind);
      expect(provider.name.length).toBeGreaterThan(0);
    }
  });
});

describe("golden: resolver provider normalization", () => {
  for (const vector of vectors) {
    it(vector.name, async () => {
      const fetchMock = vi.fn(async (url: string) => {
        for (const response of vector.responses) {
          if (!url.includes(response.urlContains)) continue;
          if (response.json !== undefined) {
            return new Response(JSON.stringify(response.json), {
              status: response.status,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(response.text ?? "", { status: response.status });
        }
        return new Response(`unexpected url: ${url}`, { status: 500 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const params = { [vector.kind]: vector.identifier };
      const options = vector.adsApiToken !== undefined ? { adsApiToken: vector.adsApiToken } : {};
      if (vector.expectError !== undefined) {
        const error = await resolveSourceMetadata(fakeContext(), "ws-test", params, options).then(
          () => {
            throw new Error("expected the resolve to fail");
          },
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(AppError);
        const appError = error as AppError;
        expect(appError.status).toBe(vector.expectError.status);
        expect(appError.code).toBe(vector.expectError.code);
        if (vector.expectError.messageContains !== undefined) {
          expect(appError.message).toContain(vector.expectError.messageContains);
        }
        return;
      }
      const record = await resolveSourceMetadata(fakeContext(), "ws-test", params, options);
      expect(record).toEqual(vector.expect);
    });
  }
});
