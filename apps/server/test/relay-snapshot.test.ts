import { gunzipSync, gzipSync } from "node:zlib";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";

import { Store } from "@notees/store";
import { betterSqlite3Backend } from "@notees/store/better-sqlite3";

import { buildSystemSeedEnvelopes } from "@notees/domain";

import { pullOpenedStore, closeTestServer, ingest, makeConfig, makeTestServer, pagePayload, seedSystem, testEnvelope, TEST_API_KEY, TEST_WORKSPACE, type TestServer } from "./helpers";
import { buildServer } from "../src/index.js";
import { SnapshotGuardError } from "../src/relay-storage.js";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

const SNAPSHOT_BYTES = Buffer.from("notees-snapshot-bytes");

/** A derived-store image carrying the full seed manifest (the parity gate's
 *  requirement for every prune/upload baseline) plus one page. */
function seededImageBytes(): Buffer {
  const store = Store.open(betterSqlite3Backend(":memory:"));
  try {
    for (const envelope of buildSystemSeedEnvelopes((opType, payload) =>
      testEnvelope({ workspaceId: TEST_WORKSPACE, opType, payload }),
    )) {
      store.apply(envelope);
    }
    store.apply(testEnvelope({ opType: "object.create", payload: pagePayload("image-page") }));
    return Buffer.from(store.snapshot());
  } finally {
    store.close();
  }
}

async function putSnapshot(physical: number, logical: number, bytes: Buffer = SNAPSHOT_BYTES, upToSeq?: number) {
  const coveredSeq = upToSeq ?? server!.ctx.relay.latestSeq(server!.workspaceId);
  return server!.app.inject({
    method: "PUT",
    url: `/api/relay/v2/snapshot/data?workspaceId=${server!.workspaceId}&physical=${physical}&logical=${logical}&upToSeq=${coveredSeq}`,
    headers: { "content-type": "application/octet-stream", ...server!.authHeaders },
    payload: bytes,
  });
}

describe("snapshots", () => {
  it("GET /snapshot reports hasSnapshot:false when empty", async () => {
    server = await makeTestServer();
    const res = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      snapshotId: "",
      hlc: { physical: 0, logical: 0 },
      hasSnapshot: false,
      restoreEpoch: 0,
      upToSeq: null,
      sealed: false,
      keyEpoch: 0,
      oldestSeq: null,
      prunedEnvelopeCount: 0,
    });
  });

  it("GET /snapshot/data is 404 when absent", async () => {
    server = await makeTestServer();
    const res = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: "not_found", status: 404 });
  });

  it("PUT then GET round-trips the blob with metadata", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    const put = await putSnapshot(100, 2);
    expect(put.statusCode).toBe(201);
    const putBody = put.json();
    expect(putBody.upToSeq).toBe(1);

    const meta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(meta.json()).toMatchObject({
      hasSnapshot: true,
      upToSeq: 1,
      restoreEpoch: 0,
      // The checkpoint is sealed by construction (E2EE is the only mode).
      sealed: true,
      hlc: { physical: 100, logical: 2 },
    });
    expect(meta.json().snapshotId).toBe(putBody.snapshotId);

    const data = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(data.statusCode).toBe(200);
    expect(data.headers["content-type"]).toBe("application/octet-stream");
    expect(Buffer.from(data.rawPayload).equals(SNAPSHOT_BYTES)).toBe(true);
  });

  it("persists the producer-covered watermark instead of skipping ops appended before upload", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("covered") })]);
    const coveredSeq = server.ctx.relay.latestSeq(server.workspaceId);
    const concurrent = testEnvelope({ opType: "object.create", payload: pagePayload("concurrent") });
    await ingest(server, [concurrent]);

    const put = await putSnapshot(100, 2, SNAPSHOT_BYTES, coveredSeq);
    expect(put.statusCode).toBe(201);
    expect(put.json().upToSeq).toBe(coveredSeq);
    expect(server.ctx.relay.latestSeq(server.workspaceId)).toBeGreaterThan(coveredSeq);

    const catchUp = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/catch-up",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { workspaceId: server.workspaceId, afterSeq: put.json().upToSeq, limit: 100 },
    });
    expect(catchUp.json().envelopes.map((envelope: { id: string }) => envelope.id)).toEqual([concurrent.id]);
  });

  it("requires a nonnegative integer watermark no greater than the current log tip", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    for (const suffix of ["", "&upToSeq=-1", "&upToSeq=1.5", "&upToSeq=2"]) {
      const put = await server.app.inject({
        method: "PUT",
        url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&physical=100&logical=2${suffix}`,
        headers: { "content-type": "application/octet-stream", ...server.authHeaders },
        payload: SNAPSHOT_BYTES,
      });
      expect(put.statusCode, suffix).toBe(422);
    }
    expect(server.ctx.relay.latestSnapshot(server.workspaceId)).toBeNull();
  });

  it("every checkpoint is SEALED by construction — the flag round-trips sealed:true (E2EE is the only mode; the sealed query param is retired)", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    const put = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&physical=100&logical=2&upToSeq=1`,
      headers: { "content-type": "application/octet-stream", ...server.authHeaders },
      payload: SNAPSHOT_BYTES,
    });
    expect(put.statusCode).toBe(201);

    const meta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(meta.json().sealed).toBe(true);
    // The blob itself round-trips untouched.
    const data = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(Buffer.from(data.rawPayload).equals(SNAPSHOT_BYTES)).toBe(true);

    // A replacement upload stays sealed (retention swaps the checkpoint
    // wholesale — there is no plaintext shape to revert to).
    const second = await putSnapshot(200, 3);
    expect(second.statusCode).toBe(201);
    const meta2 = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(meta2.json().sealed).toBe(true);
  });

  it("a new snapshot prunes the previous one — retention keeps only the newest per workspace", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    const first = await putSnapshot(100, 2);
    expect(first.statusCode).toBe(201);
    const second = await putSnapshot(200, 3);
    expect(second.statusCode).toBe(201);

    // Only the newest survives: the stats count, the metadata, and the file.
    const stats = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/stats?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(stats.json().snapshotCount).toBe(1);
    const meta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(meta.json().snapshotId).toBe(second.json().snapshotId);
  });

  it("an older producer watermark cannot displace a newer checkpoint", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("first") })]);
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("second") })]);
    const newer = await putSnapshot(100, 2, SNAPSHOT_BYTES, 2);
    expect(newer.statusCode).toBe(201);
    const stale = await putSnapshot(90, 1, Buffer.from("stale"), 1);
    expect(stale.statusCode).toBe(409);
    expect(server.ctx.relay.latestSnapshot(server.workspaceId)?.id).toBe(newer.json().snapshotId);
    expect(server.ctx.relay.readSnapshotData(newer.json().snapshotId)?.equals(SNAPSHOT_BYTES)).toBe(true);
  });

  it("GET /snapshot/data?snapshotId= pins the fetch: the named image or a 404", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    const first = await putSnapshot(100, 2);
    const firstId = first.json().snapshotId as string;
    const second = await putSnapshot(200, 3);
    const secondId = second.json().snapshotId as string;

    // The current snapshot serves by id; the retention-pruned one 404s (the
    // caller retries from a fresh meta); an unknown id 404s.
    const pinned = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&snapshotId=${secondId}`,
      headers: server.authHeaders,
    });
    expect(pinned.statusCode).toBe(200);
    const pruned = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&snapshotId=${firstId}`,
      headers: server.authHeaders,
    });
    expect(pruned.statusCode).toBe(404);
    const unknown = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&snapshotId=0192a000-0000-7000-8000-0000000000ff`,
      headers: server.authHeaders,
    });
    expect(unknown.statusCode).toBe(404);
  });

  it("PUT accepts a body past the global 128 MiB cap — the route rides its own 512 MiB limit", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("big") })]);
    // One byte over the app-global bodyLimit: rejected 413 before the raise,
    // accepted now via the route-local SNAPSHOT_PUT_BODY_LIMIT.
    const justOverGlobal = Buffer.alloc(128 * 1024 * 1024 + 1, 7);
    const put = await putSnapshot(200, 1, justOverGlobal);
    expect(put.statusCode).toBe(201);

    const data = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(data.statusCode).toBe(200);
    expect(Buffer.from(data.rawPayload).equals(justOverGlobal)).toBe(true);
  });
});

describe("multipart snapshot uploads (part + commit)", () => {
  const UPLOAD = "0192a000-0000-7000-8000-0000000000aa";

  /** Seed a log above the sanity-gate threshold (1000-envelope WIRE batch cap). */
  async function seedBigLog(): Promise<void> {
    for (let batch = 0; batch < 11; batch += 1) {
      const envelopes = Array.from({ length: 100 }, (_, i) =>
        testEnvelope({ opType: "object.create", payload: pagePayload(`mp-${batch}-${i}`) }),
      );
      await ingest(server!, envelopes);
    }
  }

  async function putPart(index: number, bytes: Buffer, upload: string = UPLOAD, upToSeq?: number) {
    const coveredSeq = upToSeq ?? server!.ctx.relay.latestSeq(server!.workspaceId);
    return server!.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data/part?workspaceId=${server!.workspaceId}&upload=${upload}&index=${index}&upToSeq=${coveredSeq}`,
      headers: { "content-type": "application/octet-stream", ...server!.authHeaders },
      payload: bytes,
    });
  }

  async function commit(parts: number, upload: string = UPLOAD, extra = "&physical=100&logical=2", upToSeq?: number) {
    const coveredSeq = upToSeq ?? server!.ctx.relay.latestSeq(server!.workspaceId);
    return server!.app.inject({
      method: "POST",
      url: `/api/relay/v2/snapshot/data/commit?workspaceId=${server!.workspaceId}&upload=${upload}&parts=${parts}&upToSeq=${coveredSeq}${extra}`,
      headers: server!.authHeaders,
    });
  }

  it("part+commit round-trips a checkpoint exactly like the single PUT (gate, sealed flag, bytes)", async () => {
    server = await makeTestServer();
    await seedBigLog();
    const store = await pullOpenedStore(server);
    const image = Buffer.from(store.snapshot());
    const third = Math.ceil(image.length / 3);
    const slices = [
      image.subarray(0, third),
      image.subarray(third, third * 2),
      image.subarray(third * 2),
    ];
    for (const [index, slice] of slices.entries()) {
      const put = await putPart(index, Buffer.from(slice));
      expect(put.statusCode).toBe(201);
      expect(put.json()).toEqual({ upload: UPLOAD, index });
    }

    const done = await commit(3);
    expect(done.statusCode).toBe(201);
    expect(done.json()).toMatchObject({
      workspaceId: server.workspaceId,
      upToSeq: 1100,
      upToHlc: { physical: 100, logical: 2 },
    });
    expect(done.json().snapshotId).toBeDefined();

    const meta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(meta.json().sealed).toBe(true);
    expect(meta.json().snapshotId).toBe(done.json().snapshotId);

    const data = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(data.statusCode).toBe(200);
    expect(Buffer.from(data.rawPayload).equals(image)).toBe(true);
  });

  it("commits the first part's covered watermark and rejects a changed commit watermark", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("covered") })]);
    const coveredSeq = server.ctx.relay.latestSeq(server.workspaceId);
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("concurrent") })]);
    expect((await putPart(0, SNAPSHOT_BYTES, UPLOAD, coveredSeq)).statusCode).toBe(201);

    const changed = await commit(1, UPLOAD, "&physical=100&logical=2", coveredSeq + 1);
    expect(changed.statusCode).toBe(422);
    const done = await commit(1, UPLOAD, "&physical=100&logical=2", coveredSeq);
    expect(done.statusCode).toBe(201);
    expect(done.json().upToSeq).toBe(coveredSeq);
    expect(server.ctx.relay.latestSnapshot(server.workspaceId)?.up_to_seq).toBe(coveredSeq);
  });

  it("rejects cross-workspace and cross-principal part injection and commit", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("covered") })]);
    const otherWorkspace = crypto.randomUUID();
    const upToSeq = server.ctx.relay.latestSeq(server.workspaceId);
    expect((await putPart(0, SNAPSHOT_BYTES, UPLOAD, upToSeq)).statusCode).toBe(201);

    const foreignPart = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data/part?workspaceId=${otherWorkspace}&upload=${UPLOAD}&index=1&upToSeq=0`,
      headers: { "content-type": "application/octet-stream", ...server.authHeaders },
      payload: Buffer.from("injected"),
    });
    expect(foreignPart.statusCode).toBe(403);
    const foreignCommit = await server.app.inject({
      method: "POST",
      url: `/api/relay/v2/snapshot/data/commit?workspaceId=${otherWorkspace}&upload=${UPLOAD}&parts=1&physical=100&logical=2&upToSeq=0`,
      headers: server.authHeaders,
    });
    expect(foreignCommit.statusCode).toBe(403);

    const owner = server.ctx.auth.createUser({ email: "snapshot-owner@example.com", passwordHash: "unused" });
    const other = server.ctx.auth.createUser({ email: "snapshot-other@example.com", passwordHash: "unused" });
    server.ctx.auth.addMember(server.workspaceId, owner.id, "owner");
    server.ctx.auth.addMember(server.workspaceId, other.id, "editor");
    const ownerHeaders = { authorization: `Bearer ${server.ctx.auth.createSession(owner.id).token}` };
    const otherHeaders = { authorization: `Bearer ${server.ctx.auth.createSession(other.id).token}` };
    const userUpload = "0192a000-0000-7000-8000-0000000000cc";
    const firstUserPart = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data/part?workspaceId=${server.workspaceId}&upload=${userUpload}&index=0&upToSeq=${upToSeq}`,
      headers: { "content-type": "application/octet-stream", ...ownerHeaders },
      payload: SNAPSHOT_BYTES,
    });
    expect(firstUserPart.statusCode).toBe(201);
    const otherPrincipalPart = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data/part?workspaceId=${server.workspaceId}&upload=${userUpload}&index=1&upToSeq=${upToSeq}`,
      headers: { "content-type": "application/octet-stream", ...otherHeaders },
      payload: Buffer.from("injected"),
    });
    expect(otherPrincipalPart.statusCode).toBe(403);
    const otherPrincipalCommit = await server.app.inject({
      method: "POST",
      url: `/api/relay/v2/snapshot/data/commit?workspaceId=${server.workspaceId}&upload=${userUpload}&parts=1&physical=100&logical=2&upToSeq=${upToSeq}`,
      headers: otherHeaders,
    });
    expect(otherPrincipalCommit.statusCode).toBe(403);

    expect((await commit(1, UPLOAD, "&physical=100&logical=2", upToSeq)).statusCode).toBe(201);
    expect(server.ctx.relay.listSnapshotPartIndexes(userUpload)).toEqual([0]);
  });

  it("a duplicate part index is rejected 422 and does not overwrite the staged chunk", async () => {
    server = await makeTestServer();
    await seedBigLog();
    const store = await pullOpenedStore(server);
    const image = Buffer.from(store.snapshot());
    expect((await putPart(0, image.subarray(0, 1024))).statusCode).toBe(201);
    const dup = await putPart(0, Buffer.from("different bytes"));
    expect(dup.statusCode).toBe(422);
    expect(dup.json().error.code).toBe("validation_failed");

    // The original part survived: committing 1 part yields the original prefix…
    // no — a truncated image must fail the gate; stage the rest and commit whole.
    const rest = image.subarray(1024);
    // rest may itself exceed a comfortable part size for a test; commit only
    // needs concatenation, so stage the remainder as part 1 regardless of size.
    expect((await putPart(1, Buffer.from(rest))).statusCode).toBe(201);
    const done = await commit(2);
    expect(done.statusCode).toBe(201);
    const data = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(Buffer.from(data.rawPayload).equals(image)).toBe(true);
  });

  it("a parts count that does not match the staged indexes is rejected 422", async () => {
    server = await makeTestServer();
    await seedBigLog();
    await putPart(0, Buffer.from("a"));
    await putPart(1, Buffer.from("b"));
    const mismatch = await commit(3);
    expect(mismatch.statusCode).toBe(422);
    expect(mismatch.json().error.code).toBe("validation_failed");
  });

  it("committing an unknown upload is 404", async () => {
    server = await makeTestServer();
    await seedBigLog();
    const res = await commit(2, "0192a000-0000-7000-8000-0000000000bb");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("not_found");
  });

  it("a commit is SEALED by construction — opaque bytes are stored without inspection (a corrupt sealed blob fails at client restore, and only a keyed client can mint one)", async () => {
    server = await makeTestServer();
    await seedBigLog();
    // Not a derived store in any sense — pure garbage, as a corrupt opaque
    // checkpoint would be.
    expect((await putPart(0, Buffer.from("not-a-store-at-all"), "0192a000-0000-7000-8000-0000000000bb")).statusCode).toBe(201);
    const res = await commit(1, "0192a000-0000-7000-8000-0000000000bb");
    expect(res.statusCode).toBe(201);
    const meta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(meta.json().sealed).toBe(true);
    expect(meta.json().snapshotId).toBe(res.json().snapshotId);
  });
});

/** Seed a log above the old gate threshold (1000-envelope WIRE batch cap). */
async function seedBigLog(): Promise<void> {
  for (let batch = 0; batch < 11; batch += 1) {
    const envelopes = Array.from({ length: 100 }, (_, i) =>
      testEnvelope({ opType: "object.create", payload: pagePayload(`gate-${batch}-${i}`) }),
    );
    await ingest(server!, envelopes);
  }
}

describe("PUT /snapshot/data — the checkpoint is opaque (E2EE-only)", () => {
  it("arbitrary bytes upload and round-trip untouched — the plaintext sanity/seed-parity gates retired with the plaintext upload", async () => {
    server = await makeTestServer();
    await seedBigLog();
    // Not a derived store in any sense: the server stores the opaque
    // checkpoint without inspection (a corrupt sealed blob fails loudly at
    // client restore; only a keyed client can mint an honest one).
    const res = await putSnapshot(100, 1, Buffer.from("opaque-checkpoint-garbage"));
    expect(res.statusCode).toBe(201);
    const meta = await server!.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server!.workspaceId}`,
      headers: server!.authHeaders,
    });
    expect(meta.json().sealed).toBe(true);
    const data = await server!.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server!.workspaceId}`,
      headers: server!.authHeaders,
    });
    expect(Buffer.from(data.rawPayload).equals(Buffer.from("opaque-checkpoint-garbage"))).toBe(true);
  });
});

describe("snapshot data — gzip Content-Encoding (transfer only, no wire change)", () => {
  async function getData(headers: Record<string, string> = {}) {
    return server!.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server!.workspaceId}`,
      headers: { ...server!.authHeaders, ...headers },
    });
  }

  it("GET gzips the blob with Content-Encoding: gzip when the client advertises it; identity otherwise", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    expect((await putSnapshot(100, 2)).statusCode).toBe(201);

    const gzipped = await getData({ "accept-encoding": "gzip, deflate, br" });
    expect(gzipped.statusCode).toBe(200);
    expect(gzipped.headers["content-encoding"]).toBe("gzip");
    expect(gzipped.headers["content-type"]).toBe("application/octet-stream");
    expect(gunzipSync(gzipped.rawPayload).equals(SNAPSHOT_BYTES)).toBe(true);

    const identity = await getData();
    expect(identity.statusCode).toBe(200);
    expect(identity.headers["content-encoding"]).toBeUndefined();
    expect(Buffer.from(identity.rawPayload).equals(SNAPSHOT_BYTES)).toBe(true);
  });

  it("PUT with Content-Encoding: gzip stores the ORIGINAL bytes — a plain GET round-trips them", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    const put = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&physical=100&logical=2&upToSeq=1`,
      headers: {
        "content-type": "application/octet-stream",
        "content-encoding": "gzip",
        ...server.authHeaders,
      },
      payload: gzipSync(SNAPSHOT_BYTES),
    });
    expect(put.statusCode).toBe(201);

    const data = await getData();
    expect(data.statusCode).toBe(200);
    expect(data.headers["content-encoding"]).toBeUndefined();
    expect(Buffer.from(data.rawPayload).equals(SNAPSHOT_BYTES)).toBe(true);
  });

  it("PUT with corrupt gzip is rejected 4xx and stored state is untouched", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s") })]);
    const put = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&physical=100&logical=2&upToSeq=1`,
      headers: {
        "content-type": "application/octet-stream",
        "content-encoding": "gzip",
        ...server.authHeaders,
      },
      payload: Buffer.from("this is not gzip"),
    });
    expect(put.statusCode).toBe(400);
    expect(put.json().error.code).toBe("validation_failed");

    // No checkpoint was installed: the metadata still reports hasSnapshot:false
    // and the data endpoint still 404s.
    const meta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(meta.json().hasSnapshot).toBe(false);
    const data = await getData();
    expect(data.statusCode).toBe(404);
  });
});

describe("log-pruning metadata (GET /snapshot + GET /stats)", () => {
  it("reports oldestSeq > 1 with prunedEnvelopeCount: 0 for an unpruned later workspace (seqs are server-wide)", async () => {
    server = await makeTestServer();
    const secondWorkspace = "22222222-3333-4444-8555-666666666666";
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("first-ws") })]);
    await ingest(server, [
      testEnvelope({ workspaceId: secondWorkspace, opType: "object.create", payload: pagePayload("second-ws") }),
    ]);

    const meta = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot?workspaceId=${secondWorkspace}`,
      headers: server.authHeaders,
    });
    expect(meta.json().oldestSeq).toBeGreaterThan(1);
    expect(meta.json().prunedEnvelopeCount).toBe(0);
    const stats = (
      await server.app.inject({
        method: "GET",
        url: `/api/relay/v2/stats?workspaceId=${secondWorkspace}`,
        headers: server.authHeaders,
      })
    ).json();
    expect(stats.oldestSeq).toBeGreaterThan(1);
    expect(stats.prunedEnvelopeCount).toBe(0);
  });

  it("reports prunedEnvelopeCount > 0 after /api/admin/prune and after a direct-SQL head delete", async () => {
    server = await makeTestServer();
    const directWorkspace = "33333333-4444-4555-8666-777777777777";
    for (let i = 0; i < 4; i += 1) {
      await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload(`p${i}`) })]);
      await ingest(server, [
        testEnvelope({ workspaceId: directWorkspace, opType: "object.create", payload: pagePayload(`d${i}`) }),
      ]);
    }
    expect((await putSnapshot(9_999_999_999_999, 0)).statusCode).toBe(201);

    const prune = await server.app.inject({
      method: "POST",
      url: "/api/admin/prune",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: { workspaceId: server.workspaceId, retentionDays: 0, vacuum: false },
    });
    expect(prune.statusCode).toBe(200);
    expect(prune.json().prunedCount).toBe(4);

    const prunedMeta = (
      await server.app.inject({
        method: "GET",
        url: `/api/relay/v2/snapshot?workspaceId=${server.workspaceId}`,
        headers: server.authHeaders,
      })
    ).json();
    expect(prunedMeta.prunedEnvelopeCount).toBe(4);
    expect(prunedMeta.oldestSeq).toBeNull();

    // Direct-SQL head delete bypassing compaction_segment: the workspace_log
    // first_seq baseline still catches the missing head envelopes.
    const raw = new Database(join(server.dataDir, "relay.db"));
    try {
      raw
        .prepare("DELETE FROM envelope WHERE workspace_id = ? AND seq <= (SELECT MIN(seq) + 1 FROM envelope WHERE workspace_id = ?)")
        .run(directWorkspace, directWorkspace);
    } finally {
      raw.close();
    }
    const directStats = (
      await server.app.inject({
        method: "GET",
        url: `/api/relay/v2/stats?workspaceId=${directWorkspace}`,
        headers: server.authHeaders,
      })
    ).json();
    expect(directStats.prunedEnvelopeCount).toBeGreaterThanOrEqual(2);
    expect(directStats.oldestSeq).toBeGreaterThan(1);
  });
});

describe("GET /stats", () => {
  it("reports the pure relay metadata shape (no server derived projection)", async () => {
    server = await makeTestServer();
    const res = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/stats?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      envelopeCount: 0,
      snapshotCount: 0,
      compactedOperationCount: 0,
      oldestSeq: null,
      prunedEnvelopeCount: 0,
      maxHlc: { physical: 0, logical: 0 },
      restoreEpoch: 0,
      latestSnapshotHlc: null,
    });
  });

  it("tracks envelopeCount and maxHlc after ingest", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("hlc") })]);
    const res = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/stats?workspaceId=${server.workspaceId}`,
      headers: server.authHeaders,
    });
    const body = res.json();
    expect(body.envelopeCount).toBe(1);
    expect(body.maxHlc.physical).toBeGreaterThan(0);
  });
});

describe("sealed snapshots on the projection-less relay", () => {
  it("a sealed latest snapshot stays client-only — ingest stays green across a server reopen", async () => {
    server = await makeTestServer();
    const dataDir = server.dataDir;
    const seeded = await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("pre-seal") })]);
    expect(seeded.statusCode).toBe(200);
    const put = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&physical=1&logical=0&upToSeq=1`,
      headers: { "content-type": "application/octet-stream", ...server.authHeaders },
      payload: Buffer.from("sealed-garbage-not-a-database"),
    });
    expect(put.statusCode).toBe(201);
    await server.app.close();
    server = null; // the data dir survives — phase 2 reboots on it

    // A fresh server process on the same data dir never opens the sealed blob.
    const reopened = await buildServer(makeConfig(dataDir), { logger: false });
    server = {
      ...reopened,
      dataDir,
      apiKey: TEST_API_KEY,
      workspaceId: TEST_WORKSPACE,
      authHeaders: { "x-api-key": TEST_API_KEY },
    };
    const tail = await ingest(server, [testEnvelope({ opType: "object.create", payload: { $e: { iv: "x", ct: "y" } } })]);
    expect(tail.statusCode).toBe(200);
    expect((tail.json() as { savedIds: string[] }).savedIds).toHaveLength(1);
  });
});
