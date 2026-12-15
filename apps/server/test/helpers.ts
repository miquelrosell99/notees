import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
import {
  decryptEnvelope,
  encryptEnvelope,
  importWorkspaceKey,
  isEncryptedPayload,
  newEnvelope,
  wireEnvelopeSchema,
  type Envelope,
  type WireEnvelope,
} from "@notees/protocol";
import { buildSystemSeedEnvelopes } from "@notees/domain";
import { Store } from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";

import { buildServer, type BuiltServer } from "../src/index.js";
import type { ServerConfig } from "../src/config.js";

export const TEST_API_KEY = `nk_${"a".repeat(32)}`;
export const TEST_WORKSPACE = "11111111-2222-4333-8444-555555555555";
export const TEST_ACTOR = "99999999-8888-4777-8666-555555555555";
export const TEST_WORKSPACE_KEY_BYTES = new Uint8Array(32).fill(0x42);

type TestCryptoKey = Awaited<ReturnType<typeof importWorkspaceKey>>;

let cachedKey: TestCryptoKey | null = null;
export async function testWorkspaceKey(): Promise<TestCryptoKey> {
  cachedKey ??= await importWorkspaceKey(TEST_WORKSPACE_KEY_BYTES);
  return cachedKey;
}

/** Seal plaintext test envelopes for the v4 E2EE wire (`$e` required by /batch and WS); already-sealed envelopes pass through. */
export async function sealForWire(envelopes: ReadonlyArray<Envelope | WireEnvelope>): Promise<WireEnvelope[]> {
  const key = await testWorkspaceKey();
  return Promise.all(
    envelopes.map((envelope) =>
      isEncryptedPayload(envelope.payload) ? wireEnvelopeSchema.parse(envelope) : encryptEnvelope(key, envelope as Envelope),
    ),
  );
}

/** Open sealed v4 wire envelopes (catch-up / WS frames) back to plaintext. */
export async function openFromWire(envelopes: WireEnvelope[]): Promise<Envelope[]> {
  const key = await testWorkspaceKey();
  return Promise.all(envelopes.map((envelope) => decryptEnvelope(key, envelope)));
}

/**
 * Replay a workspace's sealed relay log into an in-memory keyed store — the
 * test-side stand-in for reading derived state now that the server holds no
 * derived projection.
 */
export async function pullOpenedStore(server: TestServer, workspaceId: string = server.workspaceId): Promise<Store> {
  const store = Store.open(betterSqlite3Backend(":memory:"));
  let afterSeq = 0;
  for (;;) {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { workspaceId, afterSeq, limit: 10_000 },
    });
    expect(res.statusCode).toBe(200);
    const page = res.json() as { envelopes: WireEnvelope[]; nextAfterSeq: number | null; hasMore: boolean };
    const opened = await openFromWire(page.envelopes);
    if (opened.length > 0) store.applyMany(opened, { quarantinePoisonOps: true, deferNotFoundOps: true });
    if (!page.hasMore || page.nextAfterSeq === null) break;
    afterSeq = page.nextAfterSeq;
  }
  return store;
}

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

/** POST /api/relay/v2/batch with SEALED envelopes (the E2EE wire boundary). */
export async function ingest(
  server: TestServer,
  envelopes: ReadonlyArray<Envelope | WireEnvelope>,
): Promise<Awaited<ReturnType<FastifyInstance["inject"]>>> {
  const sealed = await sealForWire(envelopes);
  return server.app.inject({
    method: "POST",
    url: "/api/relay/v2/batch",
    headers: { "content-type": "application/json", ...server.authHeaders },
    payload: { envelopes: sealed },
  });
}

/** Seed a workspace's log with the full platform seed manifest (sealed for the wire). */
export async function seedSystem(server: TestServer, workspaceId: string): Promise<void> {
  const envelopes = buildSystemSeedEnvelopes((opType, payload) =>
    testEnvelope({ workspaceId, opType, payload }),
  );
  const res = await ingest(server, envelopes);
  expect(res.statusCode).toBe(200);
}
