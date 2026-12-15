/**
 * End-to-end over a real listening socket: boot on an ephemeral port,
 * CLI-style fetch handshake (API key), batch an object.create through
 * /api/relay/v2, read it back through relay catch-up (the content API is retired).
 */

import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { closeTestServer, makeTestServer, openFromWire, sealForWire, testEnvelope, type TestServer } from "./helpers";
import type { WireEnvelope } from "@notees/protocol";

let server: TestServer | null = null;
afterEach(async () => {
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

describe("end-to-end (listening socket + fetch)", () => {
  it("handshake → batch → read", async () => {
    server = await makeTestServer();
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = server.app.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // CLI-style handshake: API key over fetch.
    const handshake = await fetch(`${base}/api/relay/v2/stats?workspaceId=${server.workspaceId}`, {
      headers: { "x-api-key": server.apiKey },
    });
    expect(handshake.status).toBe(200);

    const envelope = testEnvelope({
      workspaceId: server.ctx.defaultWorkspace,
      opType: "object.create",
      payload: { objectId: crypto.randomUUID(), isEmbedded: false, contentAst: [{ type: "text", text: "E2E page" }] },
    });
    const batch = await fetch(`${base}/api/relay/v2/batch`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": server.apiKey },
      body: JSON.stringify({ envelopes: await sealForWire([envelope]) }),
    });
    expect(batch.status).toBe(200);
    expect(((await batch.json()) as { savedCount: number }).savedCount).toBe(1);

    const objectId = (envelope.payload as { objectId: string }).objectId;
    // the content read API is retired — read the envelope back
    // through the relay catch-up (the surviving read surface).
    const caught = await fetch(`${base}/api/relay/v2/catch-up`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": server.apiKey },
      body: JSON.stringify({ workspaceId: server.ctx.defaultWorkspace, afterSeq: 0 }),
    });
    expect(caught.status).toBe(200);
    const body = (await caught.json()) as { envelopes: WireEnvelope[] };
    const opened = await openFromWire(body.envelopes);
    expect(opened.some((env) => (env.payload as { objectId?: string }).objectId === objectId)).toBe(true);
  });
});
