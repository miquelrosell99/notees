import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
import { newEnvelope, type Envelope } from "@notees/protocol";
import { buildSystemSeedEnvelopes } from "@notees/domain";

import { buildServer, type BuiltServer } from "../src/index.js";
import type { ServerConfig } from "../src/config.js";

export const TEST_API_KEY = `nk_${"a".repeat(32)}`;
export const TEST_WORKSPACE = "11111111-2222-4333-8444-555555555555";
export const TEST_ACTOR = "99999999-8888-4777-8666-555555555555";

export interface TestServer extends BuiltServer {
  dataDir: string;
  apiKey: string;
  workspaceId: string;
  authHeaders: Record<string, string>;
}

export function makeConfig(dataDir: string, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    dataDir,
    apiKey: TEST_API_KEY,
    port: 0,
    host: "127.0.0.1",
    logger: false,
    relayBatchPerMinute: 30_000,
    globalRequestsPerMinute: 10_000,
    maxMediaBytes: 50 * 1024 * 1024,
    maxDocumentBytes: 100 * 1024 * 1024,
    loginPerMinute: 10,
    signupEnabled: false,
    // Keying is mandatory (no env switch) and the harness boots keyed by
    // default: suites create their workspaces with a wrappedKey bundle (any
    // opaque string — the server never opens it). Suites that pin the
    // keyless-only machinery (the seed shim, the custody no-key-row arms)
    // mint their workspaces through the relay first-ingest path instead;
    // `requireKeyed: false` survives only as the internal seam pinned in
    // keying-gate.test.ts until the seam's Phase-2 deletion.
    requireKeyed: true,
    shareReads: "envelope",
    legacyShareCutoff: null,
    corsOrigins: [],
    resolverTimeoutMs: 10_000,
    ...overrides,
  };
}

export async function makeTestServer(overrides: Partial<ServerConfig> = {}): Promise<TestServer> {
  const dataDir = mkdtempSync(join(tmpdir(), "notees-server-test-"));
  const built = await buildServer(makeConfig(dataDir, overrides), { logger: false });
  return {
    ...built,
    dataDir,
    apiKey: TEST_API_KEY,
    workspaceId: TEST_WORKSPACE,
    authHeaders: { "x-api-key": TEST_API_KEY },
  };
}

export async function closeTestServer(server: TestServer): Promise<void> {
  await server.app.close();
  rmSync(server.dataDir, { recursive: true, force: true });
}

export interface TestEnvelopeOptions {
  workspaceId?: string;
  opType: string;
  payload: Record<string, unknown>;
  id?: string;
  actorId?: string;
}

let clock = 1_700_000_000_000;

export function testEnvelope(options: TestEnvelopeOptions): Envelope {
  clock += 1;
  const envelope = newEnvelope({
    workspaceId: options.workspaceId ?? TEST_WORKSPACE,
    actorId: options.actorId ?? TEST_ACTOR,
    deviceId: "test-device",
    client: "test",
    hlc: { physical: clock, logical: 0 },
    affectedNodeIds: [],
    opType: options.opType,
    payload: options.payload,
  });
  if (options.id !== undefined) {
    return { ...envelope, id: options.id };
  }
  return envelope;
}

export function pagePayload(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    objectId: crypto.randomUUID(),
    isEmbedded: false,
    contentAst: [{ type: "text", text: name }],
    ...extra,
  };
}

export async function ingest(
  server: TestServer,
  envelopes: Envelope[],
): Promise<Awaited<ReturnType<FastifyInstance["inject"]>>> {
  return server.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: { "content-type": "application/json", ...server.authHeaders },
    payload: { envelopes },
  });
}

/**
 * Apply the full platform seed sequence to a workspace through the one write
 * path — every fixture the seed-parity gates/audit touch must carry the seed
 * manifest (an unseeded scratch store is exactly what the 2026-12-10
 * hardening refuses to let spread).
 */
export async function seedSystem(server: TestServer, workspaceId: string): Promise<void> {
  const envelopes = buildSystemSeedEnvelopes((opType, payload) =>
    testEnvelope({ workspaceId, opType, payload }),
  );
  const res = await ingest(server, envelopes);
  expect(res.statusCode).toBe(200);
}
