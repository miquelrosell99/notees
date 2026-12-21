/**
 * Transports: the fetch-based HTTP client (WIRE.md) with the WebSocket
 * acceleration path (WIRE.md), plus an in-process fake relay (array-backed
 * envelope log with server seq assignment) used by tests and local
 * development. The WS client is structural over a minimal WebSocket shape so
 * the browser built-in is used in the app and the `ws` package in Node tests
 * (injected via `webSocketImpl`).
 */

import {
  remotePresenceSchema,
  wireEnvelopeSchema,
  type LegacyEnvelopeInput,
  type PresenceClientFrame,
  type WireEnvelope,
} from "@notees/protocol";

import { TransportError } from "./errors.js";
import type {
  CatchUpResponse,
  LegacyCatchUpResponse,
  RealtimeHandlers,
  SendBatchResult,
  SnapshotMeta,
  Transport,
} from "./types.js";

// --- HTTP ----------------------------------------------------------------------

export interface HttpTransportOptions {
  baseUrl: string;
  apiKey: string;
  workspaceId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Injectable WebSocket (tests/Node); defaults to globalThis.WebSocket. */
  webSocketImpl?: WebSocketImpl;
  /** Reconnect backoff after abnormal closes; defaults to 1s,2s,5s,10s,30s. */
  wsReconnectDelaysMs?: readonly number[];
}

/** WIRE.md framing version; a newer one from the relay fails loud. */
export const WS_PROTOCOL_VERSION = 2;

const DEFAULT_WS_RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

// --- WebSocket (structural, so both the browser built-in and `ws` fit) ---------

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WebSocketImpl = new (url: string) => WebSocketLike;

function defaultWebSocketImpl(): WebSocketImpl | null {
  return (globalThis as { WebSocket?: WebSocketImpl }).WebSocket ?? null;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1_000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

async function toTransportError(response: Response): Promise<TransportError> {
  const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
  const options = retryAfterMs === undefined ? {} : { retryAfterMs };
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    if (body.error && typeof body.error.code === "string") {
      return new TransportError(
        body.error.code,
        body.error.message ?? response.statusText,
        response.status,
        options,
      );
    }
  } catch {
    // Not the JSON error envelope; fall through to a generic HTTP error.
  }
  return new TransportError("http_error", `HTTP ${response.status}: ${response.statusText}`, response.status, options);
}

/** One-shot gzip through the built-in CompressionStream (browsers, Node 18+). */
async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const compressed = source.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

export class HttpTransport implements Transport {
  private readonly base: string;
  private readonly apiRoot: string;
  private readonly apiKey: string;
  private readonly workspaceId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly webSocketImpl: WebSocketImpl | null;
  private readonly wsReconnectDelaysMs: readonly number[];

  constructor(options: HttpTransportOptions) {
    this.apiRoot = options.baseUrl.replace(/\/$/, "");
    this.base = `${this.apiRoot}/api/relay/v2`;
    this.apiKey = options.apiKey;
    this.workspaceId = options.workspaceId;
    // Bind explicitly: a bare `fetch` reference loses its `this` (Illegal
    // invocation) inside Web Workers in some engines — the worker sync path
    // died on the first catch-up before this.
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.webSocketImpl = options.webSocketImpl ?? defaultWebSocketImpl();
    this.wsReconnectDelaysMs = options.wsReconnectDelaysMs ?? DEFAULT_WS_RECONNECT_DELAYS_MS;
  }

  /** Fetch that types ONLY transport-level failures (DNS/refused/TLS/abort)
   * as `network_error`; an engine/apply bug above never masquerades as one. */
  private async fetchOrThrow(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new TransportError("network_error", `cannot reach server at ${this.apiRoot} (${reason})`, 0, {
        cause: error,
      });
    }
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers = new Headers(init.headers);
    headers.set("X-API-Key", this.apiKey);
    try {
      const response = await this.fetchOrThrow(`${this.base}${path}`, {
        ...init,
        signal: controller.signal,
        headers,
      });
      if (!response.ok) throw await toTransportError(response);
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  async sendBatch(
    envelopes: WireEnvelope[],
    options?: { actorId?: string; writeCapability?: string },
  ): Promise<SendBatchResult> {
    const actorId = options?.actorId ?? "";
    const writeCapability = options?.writeCapability ?? "";
    const response = await this.request("/batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(actorId !== "" ? { "X-Actor-Id": actorId } : {}),
        ...(writeCapability !== "" ? { "X-Write-Capability": writeCapability } : {}),
      },
      body: JSON.stringify({ envelopes }),
    });
    const data = (await response.json()) as Partial<SendBatchResult>;
    return {
      savedCount: typeof data.savedCount === "number" ? data.savedCount : 0,
      savedIds: Array.isArray(data.savedIds) ? (data.savedIds as string[]) : [],
    };
  }

  async catchUp(afterSeq: number, limit = 1000): Promise<CatchUpResponse> {
    const response = await this.request("/catch-up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: this.workspaceId, afterSeq, limit }),
    });
    return (await response.json()) as CatchUpResponse;
  }

  async catchUpLegacy(afterSeq: number, limit = 1000): Promise<LegacyCatchUpResponse> {
    const response = await this.request("/legacy-catch-up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: this.workspaceId, afterSeq, limit }),
    });
    return (await response.json()) as LegacyCatchUpResponse;
  }

  async getSnapshotMeta(): Promise<SnapshotMeta> {
    const response = await this.request(
      `/snapshot?workspaceId=${encodeURIComponent(this.workspaceId)}`,
    );
    return (await response.json()) as SnapshotMeta;
  }

  async getSnapshotData(snapshotId?: string): Promise<Uint8Array> {
    // No explicit Accept-Encoding: browser fetch advertises gzip
    // automatically and decompresses transparently, so the bytes seen here
    // are always the original blob regardless of the transfer encoding.
    const params = new URLSearchParams({ workspaceId: this.workspaceId });
    if (snapshotId !== undefined) params.set("snapshotId", snapshotId);
    const response = await this.request(`/snapshot/data?${params.toString()}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async uploadSnapshot(bytes: Uint8Array, upToSeq: number, keyEpoch = 0, storeSchemaVersion?: number): Promise<void> {
    const params = new URLSearchParams({
      workspaceId: this.workspaceId,
      upToSeq: String(upToSeq),
      keyEpoch: String(keyEpoch),
    });
    if (storeSchemaVersion !== undefined) params.set("storeSchemaVersion", String(storeSchemaVersion));
    // Transfer-only gzip (no wire change): when CompressionStream exists
    // (browsers, Node 18+) the body crosses gzipped — the server's 512 MiB
    // body cap and the engine's SNAPSHOT_UPLOAD_BODY_LIMIT then bound the
    // COMPRESSED size. Identity where CompressionStream is unavailable.
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
    let body: NonNullable<RequestInit["body"]> = bytes as unknown as NonNullable<
      RequestInit["body"]
    >;
    if (typeof (globalThis as { CompressionStream?: unknown }).CompressionStream === "function") {
      body = (await gzipBytes(bytes)) as unknown as NonNullable<RequestInit["body"]>;
      headers["Content-Encoding"] = "gzip";
    }
    await this.request(`/snapshot/data?${params.toString()}`, {
      method: "PUT",
      headers,
      // Cross-lib typing: Uint8Array<ArrayBufferLike> vs DOM RequestInit.body.
      // Both Node ≥18 and DOM fetch accept it at runtime.
      body,
    });
  }

  /**
   * POST /api/admin/prune — lives outside the relay base (the admin
   * surface); the server authorizes the operator key or the workspace
   * owner. Best-effort by contract: the engine swallows failures.
   */
  async pruneLog(retentionDays: number): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchOrThrow(`${this.apiRoot}/api/admin/prune`, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", "X-API-Key": this.apiKey },
        body: JSON.stringify({ workspaceId: this.workspaceId, retentionDays }),
      });
      if (!response.ok) throw await toTransportError(response);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Streaming variant of uploadSnapshot (the OPFS-VFS clients): the image is
   * piped from its file straight into CompressionStream → the request body,
   * so the whole snapshot is never materialized in the JS/WASM heap. The
   * upload is chunked (no Content-Length); the relay reads the body the same
   * either way.
   */
  async uploadSnapshotStream(upToSeq: number, keyEpoch: number, open: () => ReadableStream<Uint8Array>, storeSchemaVersion?: number): Promise<void> {
    const params = new URLSearchParams({
      workspaceId: this.workspaceId,
      upToSeq: String(upToSeq),
      keyEpoch: String(keyEpoch),
    });
    if (storeSchemaVersion !== undefined) params.set("storeSchemaVersion", String(storeSchemaVersion));
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
    let body = open();
    if (typeof (globalThis as { CompressionStream?: unknown }).CompressionStream === "function") {
      body = body.pipeThrough(new CompressionStream("gzip"));
      headers["Content-Encoding"] = "gzip";
    }
    await this.request(`/snapshot/data?${params.toString()}`, {
      method: "PUT",
      headers,
      // Duplex streaming upload (Chromium 105+ / Node 18+): the body is
      // consumed lazily as the relay reads it.
      body: body as unknown as NonNullable<RequestInit["body"]>,
      duplex: "half",
    } as RequestInit);
  }

  /**
   * PUT /snapshot/data/part — one chunk of a multipart snapshot upload,
   * gzip transfer encoding like uploadSnapshot (the relay gunzips before
   * storing, so parts reassemble the original bytes exactly).
   */
  async uploadSnapshotPart(bytes: Uint8Array, uploadId: string, index: number): Promise<void> {
    const params = new URLSearchParams({
      workspaceId: this.workspaceId,
      upload: uploadId,
      index: String(index),
    });
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
    let body: NonNullable<RequestInit["body"]> = bytes as unknown as NonNullable<
      RequestInit["body"]
    >;
    if (typeof (globalThis as { CompressionStream?: unknown }).CompressionStream === "function") {
      body = (await gzipBytes(bytes)) as unknown as NonNullable<RequestInit["body"]>;
      headers["Content-Encoding"] = "gzip";
    }
    await this.request(`/snapshot/data/part?${params.toString()}`, {
      method: "PUT",
      headers,
      body,
    });
  }

  /**
   * POST /snapshot/data/commit — concatenate the upload's parts (0..parts-1),
   * run the relay's sanity gate, and store the checkpoint. The 201 body
   * mirrors the single PUT.
   */
  async commitSnapshot(uploadId: string, parts: number, upToSeq: number, keyEpoch = 0, storeSchemaVersion?: number): Promise<void> {
    const params = new URLSearchParams({
      workspaceId: this.workspaceId,
      upload: uploadId,
      parts: String(parts),
      upToSeq: String(upToSeq),
      keyEpoch: String(keyEpoch),
    });
    if (storeSchemaVersion !== undefined) params.set("storeSchemaVersion", String(storeSchemaVersion));
    await this.request(`/snapshot/data/commit?${params.toString()}`, { method: "POST" });
  }

  /**
   * Mint a single-use WebSocket admission ticket (WIRE.md §2). The bearer
   * credential rides the X-API-Key header; the returned ticket — not the
   * credential — goes on the socket URL, so logs along the path record an
   * ephemeral admission token instead of a reusable credential.
   */
  private async mintTicket(): Promise<string> {
    const response = await this.request("/tickets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: this.workspaceId }),
    });
    const data = (await response.json()) as { ticket?: unknown };
    if (typeof data.ticket !== "string" || data.ticket.length === 0) {
      throw new TransportError("invalid_ticket_response", "relay returned no ticket", 200);
    }
    return data.ticket;
  }

  // --- WebSocket acceleration path (WIRE.md) ------------------------------------

  /**
   * Subscribe to the workspace's realtime stream. Connects to
   * `/api/relay/v2/ws/{workspaceId}?ticket=…` where the single-use ticket is
   * minted fresh from the credential on every connect (browsers cannot set
   * upgrade headers; the ticket keeps the credential out of URLs and their
   * logs). Dispatches frames to the handlers, reconnects with backoff after
   * abnormal closes (the seq cursor in meta.ts is the authoritative recovery
   * mechanism — the socket is only an accelerator), and fails loud when the
   * relay speaks a newer framing version or does not offer tickets at all.
   * The returned function stops the stream: pending reconnects are cancelled
   * and the open socket is closed cleanly (code 1000, no reconnect).
   */
  subscribe(handlers: RealtimeHandlers): () => void {
    if (this.webSocketImpl === null) {
      throw new Error(
        "HttpTransport.subscribe: no WebSocket available (pass webSocketImpl in Node)",
      );
    }
    const wsBase =
      `${this.base.replace(/^http/, "ws")}/ws/${encodeURIComponent(this.workspaceId)}`;
    const delays = this.wsReconnectDelaysMs;

    let stopped = false;
    /** Fail-loud (newer framing): error emitted, socket closed, never reconnects. */
    let failed = false;
    let socket: WebSocketLike | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const failLoud = (message: string): void => {
      failed = true;
      handlers.onError?.(new Error(message));
      const current = socket;
      socket = null;
      if (current !== null && current.readyState <= 1) {
        try {
          current.close(1000);
        } catch {
          // Already closing/closed.
        }
      }
    };

    const handleFrame = (raw: unknown): void => {
      let frame: Record<string, unknown>;
      try {
        let text: string | null = null;
        if (typeof raw === "string") {
          text = raw;
        } else if (raw instanceof ArrayBuffer) {
          text = new TextDecoder().decode(raw);
        } else if (ArrayBuffer.isView(raw)) {
          text = new TextDecoder().decode(
            new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
          );
        }
        if (text === null) return;
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null) return;
        frame = parsed as Record<string, unknown>;
      } catch {
        return; // Malformed frame: ignore, matching unknown-frame semantics.
      }

      const type = frame["type"];
      if (type === "hello") {
        const version =
          typeof frame["wsProtocolVersion"] === "number"
            ? (frame["wsProtocolVersion"] as number)
            : 0;
        if (version > WS_PROTOCOL_VERSION) {
          failLoud(
            `relay WS framing version ${version} is newer than supported ${WS_PROTOCOL_VERSION}`,
          );
          return;
        }
        attempt = 0; // Successful handshake: reset the backoff schedule.
        handlers.onHello?.({
          latestSeq: typeof frame["latestSeq"] === "number" ? frame["latestSeq"] : 0,
          restoreEpoch:
            typeof frame["restoreEpoch"] === "number" ? frame["restoreEpoch"] : 0,
        });
      } else if (type === "ops") {
        const version =
          typeof frame["wsProtocolVersion"] === "number"
            ? (frame["wsProtocolVersion"] as number)
            : 0;
        if (version > WS_PROTOCOL_VERSION) {
          failLoud(
            `relay WS framing version ${version} is newer than supported ${WS_PROTOCOL_VERSION}`,
          );
          return;
        }
        let envelopes: WireEnvelope[];
        try {
          envelopes = Array.isArray(frame["envelopes"])
            ? frame["envelopes"].map((entry) => wireEnvelopeSchema.parse(entry))
            : [];
        } catch (err) {
          failLoud(
            `relay sent an invalid v4 ops frame (sealed envelopes required): ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
        const seqs =
          typeof frame["seqs"] === "object" && frame["seqs"] !== null
            ? (frame["seqs"] as Record<string, number>)
            : {};
        handlers.onOps?.(envelopes, seqs);
      } else if (type === "ack") {
        handlers.onAck?.(Array.isArray(frame["savedIds"]) ? (frame["savedIds"] as string[]) : []);
      } else if (type === "presence") {
        const parsed = remotePresenceSchema.safeParse(frame);
        if (parsed.success) handlers.onPresence?.(parsed.data);
      } else if (type === "error") {
        handlers.onError?.(
          new Error(typeof frame["message"] === "string" ? frame["message"] : "relay error"),
        );
      }
      // Unknown frame types are ignored (WIRE.md).
    };

    const connect = (): void => {
      if (stopped || failed) return;
      // Mint first: the ticket is single-use and 60 s valid, so every
      // connect (including backoff reconnects) mints its own.
      this.mintTicket()
        .then((ticket) => {
          if (stopped || failed) return;
          let conn: WebSocketLike;
          try {
            conn = new this.webSocketImpl!(`${wsBase}?ticket=${encodeURIComponent(ticket)}`);
          } catch (err) {
            handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
            scheduleReconnect();
            return;
          }
          socket = conn;
          this.activeSocket = conn;
          conn.onopen = () => {};
          conn.onmessage = (event) => handleFrame(event.data);
          conn.onerror = null;
          conn.onclose = () => {
            if (socket !== conn) return; // Superseded or already torn down.
            socket = null;
            if (this.activeSocket === conn) this.activeSocket = null;
            scheduleReconnect();
          };
        })
        .catch((err: unknown) => {
          if (stopped || failed) return;
          if (err instanceof TransportError && err.status === 404) {
            // The relay predates tickets — reconnecting cannot fix that.
            failLoud(
              "relay does not offer WS admission tickets (POST /tickets answered 404) — upgrade the sync server",
            );
            return;
          }
          if (err instanceof TransportError && (err.status === 401 || err.status === 403)) {
            // A refused credential is worth surfacing (expired session,
            // revoked key); a refresh out-of-band may fix the next retry.
            handlers.onError?.(err);
          }
          // Everything else (network down, 5xx) is transient — reconnect
          // silently, exactly like an abnormal socket close.
          scheduleReconnect();
        });
    };

    const scheduleReconnect = (): void => {
      if (stopped || failed || reconnectTimer !== null) return;
      const delay = delays[Math.min(attempt, delays.length - 1)]!;
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    connect();

    return () => {
      stopped = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = socket;
      socket = null;
      if (this.activeSocket === current) this.activeSocket = null;
      if (current !== null && current.readyState <= 1) {
        try {
          current.close(1000);
        } catch {
          // Already closing/closed.
        }
      }
    };
  }

  private activeSocket: WebSocketLike | null = null;

  /** Send an ephemeral presence frame over the live realtime socket (never queued or persisted). */
  sendPresence(frame: PresenceClientFrame): boolean {
    const current = this.activeSocket;
    if (current === null || current.readyState !== 1) return false;
    try {
      current.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
}

// --- offline-first (no account, no server) ---------------------------------------

/**
 * Transport for "work offline" mode: every call rejects with an offline
 * error, so the engine keeps local ops pending in the outbox (and, via the
 * embedding client's durable local-op-log hook, on disk). When the user
 * later connects with a real transport on the same workspace, the backlog
 * drains through the normal push path — that is the "push local-only data
 * on first login" flow.
 */
export class OfflineTransport implements Transport {
  private readonly error = new TransportError(
    "offline",
    "not connected to a sync server (offline mode)",
    0,
  );

  async sendBatch(): Promise<SendBatchResult> {
    throw this.error;
  }
  async catchUp(): Promise<CatchUpResponse> {
    throw this.error;
  }
  async getSnapshotMeta(): Promise<SnapshotMeta> {
    throw this.error;
  }
  async getSnapshotData(): Promise<Uint8Array> {
    throw this.error;
  }
  async uploadSnapshot(): Promise<void> {
    throw this.error;
  }
  subscribe(): () => void {
    return () => undefined;
  }
}

// --- in-process fake relay -------------------------------------------------------

interface RelayRow {
  envelope: WireEnvelope;
  seq: number;
}

/**
 * Array-backed envelope log with WIRE.md server semantics: seq assignment at
 * ingest, idempotent duplicate-id ingest, catch-up pagination (ascending seq,
 * nextAfterSeq covering the tail of each page), snapshot blob storage, and a
 * restoreEpoch counter. Subscribers receive ops frames — the WS acceleration
 * path — on every committed batch.
 */
export class MemoryRelay {
  private log: RelayRow[] = [];
  private readonly seqById = new Map<string, number>();
  private nextSeq = 1;
  private prunedCount = 0;
  private epoch = 0;
  private snapshotBytes: Buffer | null = null;
  private snapshotKeyEpoch = 0;
  private snapshotUpToSeq: number | null = null;
  private snapshotSealed = false;
  private snapshotStoreSchemaVersion: number | null = null;
  private snapshotCounter = 0;
  private legacyLog: Array<{ seq: number } & LegacyEnvelopeInput> = [];
  private readonly subscribers = new Set<RealtimeHandlers>();

  /** Test support: simulate the pre-v4 → v4 migration archiving pre-v4 envelopes. */
  archiveLegacy(envelopes: readonly LegacyEnvelopeInput[]): void {
    for (const envelope of envelopes) {
      const seq = this.nextSeq++;
      this.legacyLog.push({ ...envelope, seq });
      this.seqById.set(envelope.id, seq);
      this.prunedCount += 1;
    }
  }

  /** Test support: clear v4 envelopes + snapshot as the pre-v4 → v4 migration does, preserving `nextSeq`. */
  clearV4LogForMigrationTest(): void {
    this.prunedCount += this.log.length;
    this.log = [];
    this.snapshotBytes = null;
    this.snapshotUpToSeq = null;
    this.snapshotSealed = false;
    this.snapshotStoreSchemaVersion = null;
  }

  catchUpLegacy(afterSeq: number, limit = 1000): LegacyCatchUpResponse {
    const remaining = this.legacyLog.filter((row) => row.seq > afterSeq);
    const page = remaining.slice(0, limit);
    return {
      envelopes: page,
      nextAfterSeq: page.length > 0 ? page[page.length - 1]!.seq : null,
      hasMore: remaining.length > page.length,
      totalRemaining: remaining.length,
    };
  }

  /** POST /batch: duplicate ids silently ignored; new envelopes get the next seq. Plaintext/v3 envelopes are refused. */
  ingest(envelopes: WireEnvelope[]): SendBatchResult {
    const savedIds: string[] = [];
    const seqs: Record<string, number> = {};
    for (const candidate of envelopes) {
      const envelope = wireEnvelopeSchema.parse(candidate);
      if (this.seqById.has(envelope.id)) continue;
      const seq = this.nextSeq++;
      this.log.push({ envelope, seq });
      this.seqById.set(envelope.id, seq);
      savedIds.push(envelope.id);
      seqs[envelope.id] = seq;
    }
    if (savedIds.length > 0) {
      const byId = new Map(this.log.map((row) => [row.envelope.id, row.envelope]));
      const committed = savedIds.map((id) => byId.get(id)!);
      for (const subscriber of this.subscribers) {
        subscriber.onOps?.(committed, { ...seqs });
      }
    }
    return { savedCount: savedIds.length, savedIds };
  }

  /** Test support: prune envelopes with seq <= upToSeq (mirrors RelayStorage.pruneEnvelopes). */
  pruneUpToSeq(upToSeq: number): number {
    const before = this.log.length;
    this.log = this.log.filter((row) => row.seq > upToSeq);
    const pruned = before - this.log.length;
    this.prunedCount += pruned;
    return pruned;
  }

  /** POST /catch-up: exclusive lower bound, ascending seq, tail-covering cursor. */
  catchUp(afterSeq: number, limit = 1000): CatchUpResponse {
    const remaining = this.log.filter((row) => row.seq > afterSeq);
    const page = remaining.slice(0, limit);
    return {
      envelopes: page.map((row) => row.envelope),
      seqs: Object.fromEntries(page.map((row) => [row.envelope.id, row.seq])),
      nextAfterSeq: page.length > 0 ? page[page.length - 1]!.seq : null,
      hasMore: remaining.length > page.length,
      restoreEpoch: this.epoch,
      totalRemaining: remaining.length,
    };
  }

  getSnapshotMeta(): SnapshotMeta {
    this.snapshotCounter += 1;
    return {
      snapshotId: this.snapshotBytes !== null ? `mem-snap-${this.snapshotCounter}` : "",
      hasSnapshot: this.snapshotBytes !== null,
      restoreEpoch: this.epoch,
      upToSeq: this.snapshotUpToSeq,
      keyEpoch: this.snapshotKeyEpoch,
      sealed: this.snapshotSealed,
      storeSchemaVersion: this.snapshotBytes !== null ? this.snapshotStoreSchemaVersion : null,
      oldestSeq: this.log[0]?.seq ?? null,
      prunedEnvelopeCount: this.prunedCount,
      legacyEnvelopeCount: this.legacyLog.length,
      legacyMaxSeq: this.legacyLog[this.legacyLog.length - 1]?.seq ?? 0,
      latestSeq: this.nextSeq - 1,
    };
  }

  getSnapshotData(_snapshotId?: string): Uint8Array {
    // Single-slot store: the meta's snapshotId always names this slot, so a
    // pinned fetch is a no-op here (the real relay 404s a superseded pin).
    if (this.snapshotBytes === null) {
      throw new TransportError("not_found", "no snapshot stored", 404);
    }
    return this.snapshotBytes;
  }

  /** PUT /snapshot/data: record a client-produced SEALED snapshot covering `upToSeq` under `keyEpoch`. */
  putSnapshot(bytes: Uint8Array, upToSeq = this.nextSeq - 1, keyEpoch = 0, storeSchemaVersion: number | null = 1): void {
    if (bytes.length === 0) throw new Error("MemoryRelay: refusing empty snapshot");
    this.snapshotBytes = Buffer.from(bytes);
    this.snapshotUpToSeq = upToSeq;
    this.snapshotKeyEpoch = keyEpoch;
    this.snapshotSealed = true;
    this.snapshotStoreSchemaVersion = storeSchemaVersion;
    const legacyMax = this.legacyLog[this.legacyLog.length - 1]?.seq ?? 0;
    if (upToSeq >= legacyMax) this.legacyLog = this.legacyLog.filter((row) => row.seq > upToSeq);
  }

  // --- multipart snapshot uploads (part + commit) -----------------------------------

  private readonly snapshotParts = new Map<string, Map<number, Buffer>>();

  /** PUT /snapshot/data/part: store one chunk under the upload id (duplicate index fails loud, mirroring the relay's 422). */
  putSnapshotPart(uploadId: string, index: number, bytes: Uint8Array): void {
    let parts = this.snapshotParts.get(uploadId);
    if (parts === undefined) {
      parts = new Map();
      this.snapshotParts.set(uploadId, parts);
    }
    if (parts.has(index)) throw new Error(`duplicate snapshot part ${index} for upload ${uploadId}`);
    parts.set(index, Buffer.from(bytes));
  }

  snapshotPartIndexes(uploadId: string): number[] {
    return [...(this.snapshotParts.get(uploadId)?.keys() ?? [])].sort((a, b) => a - b);
  }

  /** POST /snapshot/data/commit: concatenate parts 0..count-1 in order; missing parts fail loud. */
  commitSnapshotParts(uploadId: string, count: number): Buffer {
    const parts = this.snapshotParts.get(uploadId);
    if (parts === undefined) throw new Error(`unknown upload ${uploadId}`);
    const chunks: Buffer[] = [];
    for (let index = 0; index < count; index += 1) {
      const chunk = parts.get(index);
      if (chunk === undefined) throw new Error(`missing snapshot part ${index} for upload ${uploadId}`);
      chunks.push(chunk);
    }
    this.snapshotParts.delete(uploadId);
    return Buffer.concat(chunks);
  }

  /** Simulate a server restore/backup swap: epoch bumps (voiding the workspace's
   *  snapshots — the server's bumpRestoreEpoch deletes the checkpoint rows+files,
   *  a stale image would otherwise be re-restored right after every client
   *  wipe) and optionally replaces the log. */
  bumpRestoreEpoch(options: { clearLog?: boolean } = {}): void {
    this.epoch += 1;
    this.snapshotBytes = null;
    this.snapshotUpToSeq = null;
    this.snapshotSealed = false;
    this.snapshotStoreSchemaVersion = null;
    if (options.clearLog) {
      this.log = [];
      this.seqById.clear();
      this.nextSeq = 1;
      this.prunedCount = 0;
    }
  }

  get restoreEpoch(): number {
    return this.epoch;
  }

  get envelopeCount(): number {
    return this.log.length;
  }

  // --- test support (read-only views + tamper hook for E2EE tests) ----------------

  /** Test support: every logged envelope, in seq order (what the wire holds). */
  envelopes(): WireEnvelope[] {
    return this.log.map((row) => row.envelope);
  }

  /** Test support: the stored snapshot blob, or null when none was uploaded. */
  snapshotBlob(): Uint8Array | null {
    return this.snapshotBytes;
  }

  /** Test support: replace an envelope's payload in place (tamper tests). */
  replacePayload(id: string, payload: unknown): void {
    const row = this.log.find((entry) => entry.envelope.id === id);
    if (row === undefined) throw new Error(`MemoryRelay: no envelope with id ${id}`);
    row.envelope = wireEnvelopeSchema.parse({ ...row.envelope, payload });
  }

  subscribe(handlers: RealtimeHandlers): () => void {
    this.subscribers.add(handlers);
    return () => this.subscribers.delete(handlers);
  }
}

export interface MemoryTransportOptions {
  /** Test hook: throw from sendBatch to simulate outages (transport-level). */
  hooks?: {
    beforeSendBatch?: (envelopes: WireEnvelope[]) => void | Promise<void>;
  };
}

/** In-process Transport against a shared MemoryRelay (one per "device"). */
export class MemoryTransport implements Transport {
  constructor(
    private readonly relay: MemoryRelay,
    private readonly options: MemoryTransportOptions = {},
  ) {}

  async sendBatch(envelopes: WireEnvelope[]): Promise<SendBatchResult> {
    await this.options.hooks?.beforeSendBatch?.(envelopes);
    return this.relay.ingest(envelopes);
  }

  async catchUp(afterSeq: number, limit = 1000): Promise<CatchUpResponse> {
    return this.relay.catchUp(afterSeq, limit);
  }

  async catchUpLegacy(afterSeq: number, limit = 1000): Promise<LegacyCatchUpResponse> {
    return this.relay.catchUpLegacy(afterSeq, limit);
  }

  async getSnapshotMeta(): Promise<SnapshotMeta> {
    return this.relay.getSnapshotMeta();
  }

  async getSnapshotData(snapshotId?: string): Promise<Uint8Array> {
    return this.relay.getSnapshotData(snapshotId);
  }

  async uploadSnapshot(bytes: Uint8Array, upToSeq: number, keyEpoch = 0, storeSchemaVersion?: number): Promise<void> {
    this.relay.putSnapshot(bytes, upToSeq, keyEpoch, storeSchemaVersion ?? null);
  }

  async uploadSnapshotPart(bytes: Uint8Array, uploadId: string, index: number): Promise<void> {
    this.relay.putSnapshotPart(uploadId, index, bytes);
  }

  async commitSnapshot(uploadId: string, parts: number, upToSeq: number, keyEpoch = 0, storeSchemaVersion?: number): Promise<void> {
    this.relay.putSnapshot(this.relay.commitSnapshotParts(uploadId, parts), upToSeq, keyEpoch, storeSchemaVersion ?? null);
  }

  subscribe(handlers: RealtimeHandlers): () => void {
    return this.relay.subscribe(handlers);
  }
}
