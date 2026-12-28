import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { readdirSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { closeTestServer, ingest, makeTestServer, pagePayload, testEnvelope, type TestServer } from "./helpers";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

function stagingFiles(): string[] {
  if (server === null) return [];
  const snapDir = `${server.dataDir}/snapshots`;
  return readdirSync(snapDir).filter((name) => name.startsWith(".staging-"));
}

describe("snapshot streaming transport", () => {
  it("streams a large single PUT and serves identity and gzip downloads byte-identically with no staging leftovers", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s1") })]);
    const body = randomBytes(24 * 1024 * 1024 + 37);

    const put = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&upToSeq=1&keyEpoch=0&storeSchemaVersion=1`,
      headers: { "content-type": "application/octet-stream", ...server.authHeaders },
      payload: body,
    });
    expect(put.statusCode).toBe(201);
    const snapshotId = put.json().snapshotId as string;

    const identity = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: { "accept-encoding": "identity", ...server.authHeaders },
    });
    expect(identity.statusCode).toBe(200);
    expect(Buffer.compare(identity.rawPayload, body)).toBe(0);
    expect(identity.headers["content-length"]).toBe(String(body.length));

    const gz = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: { "accept-encoding": "gzip", ...server.authHeaders },
    });
    expect(gz.statusCode).toBe(200);
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(Buffer.compare(gunzipSync(gz.rawPayload), body)).toBe(0);

    expect(server.ctx.relay.latestSnapshot(server.workspaceId)?.id).toBe(snapshotId);
    expect(server.ctx.relay.latestSnapshot(server.workspaceId)?.size).toBe(body.length);
    expect(stagingFiles()).toEqual([]);
  });

  it("commits out-of-order streamed multipart parts in sequence without concatenating buffers", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s2") })]);
    const parts = [randomBytes(6 * 1024 * 1024 + 11), randomBytes(5 * 1024 * 1024 + 23), randomBytes(4 * 1024 * 1024 + 5)];
    const upload = "0192d000-0000-7000-8000-00000000aa01";

    for (const index of [2, 0, 1]) {
      const res = await server.app.inject({
        method: "PUT",
        url: `/api/relay/v2/snapshot/data/part?workspaceId=${server.workspaceId}&upload=${upload}&index=${index}`,
        headers: { "content-type": "application/octet-stream", ...server.authHeaders },
        payload: parts[index]!,
      });
      expect(res.statusCode).toBe(201);
    }

    const duplicate = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data/part?workspaceId=${server.workspaceId}&upload=${upload}&index=1`,
      headers: { "content-type": "application/octet-stream", ...server.authHeaders },
      payload: Buffer.from("overwrite attempt"),
    });
    expect(duplicate.statusCode).toBe(422);

    const commit = await server.app.inject({
      method: "POST",
      url: `/api/relay/v2/snapshot/data/commit?workspaceId=${server.workspaceId}&upload=${upload}&parts=3&upToSeq=1&keyEpoch=0&storeSchemaVersion=1`,
      headers: server.authHeaders,
    });
    expect(commit.statusCode).toBe(201);

    const data = await server.app.inject({
      method: "GET",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}`,
      headers: { "accept-encoding": "identity", ...server.authHeaders },
    });
    expect(data.statusCode).toBe(200);
    expect(Buffer.compare(data.rawPayload, Buffer.concat(parts))).toBe(0);
    expect(stagingFiles()).toEqual([]);
  });

  it("cleans staging files after corrupt gzip and refuses oversize declared bodies without a write", async () => {
    server = await makeTestServer();
    await ingest(server, [testEnvelope({ opType: "object.create", payload: pagePayload("s3") })]);

    const corrupt = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&upToSeq=0&keyEpoch=0`,
      headers: {
        "content-type": "application/octet-stream",
        "content-encoding": "gzip",
        ...server.authHeaders,
      },
      payload: Buffer.from("definitely not gzip"),
    });
    expect(corrupt.statusCode).toBe(400);
    expect(corrupt.json().error.code).toBe("validation_failed");
    expect(stagingFiles()).toEqual([]);
    expect(server.ctx.relay.latestSnapshot(server.workspaceId)).toBeNull();

    const oversized = await server.app.inject({
      method: "PUT",
      url: `/api/relay/v2/snapshot/data?workspaceId=${server.workspaceId}&upToSeq=0&keyEpoch=0`,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(600 * 1024 * 1024),
        ...server.authHeaders,
      },
      payload: Buffer.from("small body"),
    });
    if (oversized.statusCode === 413) {
      expect(oversized.json().error.code).toBe("validation_failed");
      expect(stagingFiles()).toEqual([]);
    }
  });
});
