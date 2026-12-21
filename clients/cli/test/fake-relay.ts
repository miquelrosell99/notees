/**
 * FakeRelay — the mocked-wire replacement for the local-first
 * architecture. The old unit specs mocked the server's content REST API;
 * the CLI now syncs through the
 * relay wire protocol into a local derived store, so the mock sits one layer
 * down: it implements the few relay/coordination endpoints the sync engine
 * and the surviving reads touch, over an in-memory envelope log.
 *
 * - GET  /api/workspaces/:id/keys           → v4 epoch-0 member keyring wrap
 * - GET  /api/workspaces/:id/key            → the legacy wrapped workspace key
 * - GET  /api/auth/keys                     → 404 (legacy singleton fallback)
 * - GET  /api/api-keys/self/custody         → {salt, wrappedMaster} wrapped
 *                                             under the PRESENTED token's
 *                                             machine key (deterministic)
 * - GET  /api/relay/v2/snapshot             → hasSnapshot:false (catch-up path)
 * - GET  /api/relay/v2/snapshot/data        → 404
 * - POST /api/relay/v2/catch-up             → pages over the envelope log
 * - POST /api/relay/v2/batch                → appends to the log (captured)
 * - GET  /api/relay/v2/stats                → log-derived watermarks
 * - GET  /api/features                      → configurable rows
 * - GET  /api/property-schemas[…]           → configurable rows
 * - anything else                           → 500 (a route the spec didn't plan)
 *
 * Seeding graph state = appending envelopes to the log (a create, an
 * archive, …); every CLI run syncs first, so the next command sees it.
 */

import {
  decryptEnvelope,
  deriveMachineKey,
  encryptEnvelope,
  importMasterKey,
  importWorkspaceKey,
  wrapWorkspaceKey,
  type Envelope,
  type WireEnvelope,
} from "@notees/protocol";

export interface RecordedCall {
  method: string;
  path: string;
  /** The parsed JSON body when the request carried one (POST/PUT/PATCH). */
  body?: unknown;
}

const JSON_HEADERS = { "content-type": "application/json" };

function errorBody(code: string, message: string): unknown {
  return { error: { code, message } };
}

// The fixed test custody chain (the published-test-key idiom): one master
// key, one workspace key, a fixed salt. The workspace wrap is precomputable
// (both fixed); the custody wrap derives from the PRESENTED token, so any
// --key the specs pass authenticates as a machine-custody credential.
const TEST_MASTER_BYTES = new Uint8Array(32).fill(0x11);
const TEST_WORKSPACE_BYTES = new Uint8Array(32).fill(0x42);
const TEST_SALT = new Uint8Array(16).fill(0x33);

interface FakeCustody {
  wrappedWorkspaceKey: string;
}

async function buildFakeCustody(): Promise<FakeCustody> {
  const master = await importMasterKey(TEST_MASTER_BYTES, true);
  const workspaceKey = await importWorkspaceKey(TEST_WORKSPACE_BYTES);
  return { wrappedWorkspaceKey: await wrapWorkspaceKey(master, workspaceKey) };
}

export class FakeRelay {
  readonly calls: RecordedCall[] = [];
  /** Captured JSON request bodies by request order (POST/PUT/PATCH only). */
  readonly bodies: unknown[] = [];
  /** The envelope log — the workspace's whole authority. */
  private log: WireEnvelope[] = [];
  /** Configurable coordination reads. */
  /** Extra responders: first match on "METHOD /path/regex" wins, before the defaults. */
  responders: Array<{ method: string; pattern: RegExp; status: number; body: (url: URL) => unknown }> = [];

  /** Reset the workspace + the recordings (the durable store file is the spec's job). */
  reset(): void {
    this.calls.length = 0;
    this.bodies.length = 0;
    this.log = [];
    this.responders = [];
  }

  /** Seed graph state: seal plaintext test envelopes onto the log (the E2EE wire carries only $e). */
  async append(...envelopes: Envelope[]): Promise<void> {
    const key = await importWorkspaceKey(TEST_WORKSPACE_BYTES);
    for (const envelope of envelopes) {
      this.log.push(await encryptEnvelope(key, envelope));
    }
  }

  /** The relay-batch request bodies captured so far ({envelopes: [...]} each),
   * paired with their calls — the flat `bodies` list also carries catch-up
   * POSTs, so batch assertions must filter by path. */
  batchBodies(): Array<{ envelopes: WireEnvelope[] }> {
    return this.calls
      .filter((call) => call.method === "POST" && call.path === "/api/relay/v2/batch")
      .map((call) => call.body as { envelopes: WireEnvelope[] });
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
  }

  /** The fetch implementation to hand to vi.stubGlobal("fetch", relay.fetch). */
  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    let parsedBody: unknown;
    if (init?.body !== undefined && typeof init.body === "string") {
      parsedBody = JSON.parse(init.body);
      this.bodies.push(parsedBody);
    }
    this.calls.push({ method, path: url.pathname + url.search, body: parsedBody });

    const responder = this.responders.find((r) => r.method === method && r.pattern.test(url.pathname));
    if (responder !== undefined) {
      if (url.pathname === "/api/relay/v2/batch") console.error("FAKE-RELAY responder hit:", responder.status);
      return this.json(responder.body(url), responder.status);
    }
    if (url.pathname === "/api/relay/v2/batch") console.error("FAKE-RELAY default batch handler");

    if (method === "GET" && /^\/api\/workspaces\/[^/]+\/keys$/.test(url.pathname)) {
      const custody = await buildFakeCustody();
      const workspaceId = url.pathname.split("/")[3]!;
      return this.json({
        workspaceId,
        activeEpoch: 0,
        keys: [{ epoch: 0, wrappedKey: custody.wrappedWorkspaceKey }],
      });
    }
    if (method === "GET" && url.pathname === "/api/auth/keys") {
      return this.json(errorBody("not_found", "no account identity"), 404);
    }
    if (method === "GET" && /^\/api\/workspaces\/[^/]+\/key$/.test(url.pathname)) {
      const custody = await buildFakeCustody();
      return this.json({ wrappedKey: custody.wrappedWorkspaceKey });
    }
    if (method === "GET" && url.pathname === "/api/api-keys/self/custody") {
      // Wrap the fixed master under the machine key derived from the
      // PRESENTED token — any token the specs pass opens the workspace.
      const headersInit = init?.headers;
      const token =
        typeof headersInit === "object" &&
        headersInit !== null &&
        !Array.isArray(headersInit) &&
        !(headersInit instanceof Headers)
          ? String((headersInit as Record<string, string>)["x-api-key"] ?? "")
          : "";
      const machineKey = await importMasterKey(deriveMachineKey(token, TEST_SALT));
      const master = await importMasterKey(TEST_MASTER_BYTES, true);
      return this.json({ salt: Buffer.from(TEST_SALT).toString("base64url"), wrappedMaster: await wrapWorkspaceKey(machineKey, master) });
    }
    if (method === "GET" && url.pathname === "/api/relay/v2/snapshot") {
      return this.json({
        snapshotId: "",
        hasSnapshot: false,
        restoreEpoch: 0,
        upToSeq: null,
        keyEpoch: 0,
        sealed: false,
        oldestSeq: this.log.length > 0 ? 1 : null,
        latestSeq: this.log.length,
        prunedEnvelopeCount: 0,
      });
    }
    if (method === "GET" && url.pathname === "/api/relay/v2/snapshot/data") {
      return this.json(errorBody("not_found", "no snapshot stored"), 404);
    }
    if (method === "POST" && url.pathname === "/api/relay/v2/catch-up") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { afterSeq?: number; limit?: number };
      const afterSeq = body.afterSeq ?? 0;
      const limit = body.limit ?? 1000;
      const page = this.log.slice(afterSeq, afterSeq + limit);
      const nextAfterSeq = afterSeq + page.length;
      // RelayStorage.catchUp contract: nextAfterSeq is the last row's seq on
      // EVERY non-empty page (the final page included), null only on 0 rows.
      return this.json({
        envelopes: page,
        seqs: Object.fromEntries(page.map((e, i) => [e.id, afterSeq + i + 1])),
        nextAfterSeq: page.length > 0 ? nextAfterSeq : null,
        hasMore: nextAfterSeq < this.log.length,
        restoreEpoch: 0,
        totalRemaining: this.log.length - afterSeq,
      });
    }
    if (method === "POST" && url.pathname === "/api/relay/v2/batch") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { envelopes?: WireEnvelope[] };
      const envelopes = Array.isArray(body.envelopes) ? body.envelopes : [];
      for (const envelope of envelopes) {
        if (typeof envelope.payload !== "object" || envelope.payload === null || !("$e" in envelope.payload)) {
          return this.json(errorBody("validation_failed", "E2EE wire requires a sealed $e payload"), 422);
        }
      }
      this.log.push(...envelopes);
      return this.json({ savedCount: envelopes.length, savedIds: envelopes.map((envelope) => envelope.id) });
    }
    if (method === "PUT" && url.pathname === "/api/relay/v2/snapshot/data") {
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && url.pathname === "/api/relay/v2/stats") {
      return this.json({
        envelopeCount: this.log.length,
        latestSeq: this.log.length,
        oldestSeq: this.log.length > 0 ? 1 : null,
        prunedEnvelopeCount: 0,
        restoreEpoch: 0,
      });
    }
    return this.json(
      errorBody("unexpected", `mock relay: no responder for ${method} ${url.pathname}${url.search}`),
      500,
    );
  };
}

/** Open a sealed wire envelope the specs captured: the pushed payloads are
 * $e now (E2EE-only), and the pins assert on the plaintext shape. */
export async function openTestEnvelope(
  envelope: WireEnvelope,
): Promise<Omit<Envelope, "payload"> & { payload: Record<string, unknown> }> {
  // The opened envelope's payload is plaintext by contract (the helper
  // decrypts) — the callers assert on payload fields directly.
  return (await decryptEnvelope(
    await importWorkspaceKey(TEST_WORKSPACE_BYTES),
    envelope,
  )) as Omit<Envelope, "payload"> & { payload: Record<string, unknown> };
}
