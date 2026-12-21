// @vitest-environment node
/**
 * Interactive web write policy over remote materialization health: local
 * edits keep working on unaffected nodes in behind/quarantined states, but
 * writes touching nodes with unresolved remote dispositions (or running
 * during restoring/unavailable windows) fail loud before local echo/outbox.
 */

import initSqlJs, { type SqlJsStatic } from "sql.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { newEnvelope } from "@notees/protocol";
import type { SyncEngine } from "@notees/sync";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";

const WS = "0192a000-0000-7000-8000-0000000000d1";
const ACTOR = "0192a000-0000-7000-8000-0000000000d2";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (clients.length > 0) clients.pop()!.close();
});

describe("remote projection write guard", () => {
  it("allows unaffected writes in non-fresh states, refuses writes overlapping remote dispositions, and refuses restoring/unavailable", async () => {
    const client = await WorkspaceClient.create({
      transport: new MemoryTransport(new MemoryRelay()),
      actorId: ACTOR,
      sqlJs: sqlModule,
    });
    clients.push(client);
    await client.bootstrapWorkspace(WS);

    const nodeId = await client.createObject({ isEmbedded: false, name: "target" });
    expect(client.status().remoteQuarantined).toBe(0);
    await expect(client.updateObject(nodeId, { contentAst: [{ type: "text", text: "still editable in behind" }] })).resolves.toBeUndefined();

    const remoteBadMove = newEnvelope({
      workspaceId: WS,
      actorId: "0192a000-0000-7000-8000-0000000000d9",
      deviceId: "remote-device",
      hlc: { physical: Date.now() + 10_000, logical: 0 },
      affectedNodeIds: [nodeId],
      opType: "object.move",
      payload: { objectId: nodeId, parentId: nodeId },
    });
    const outcome = client.store.applyRemoteDeterministic([remoteBadMove], {
      seqs: { [remoteBadMove.id]: 1 },
    });
    expect(outcome.dispositions).toHaveLength(1);
    expect(client.status().remoteQuarantined).toBe(1);
    expect(client.status().projectionHealth).not.toBe("fresh");
    expect(client.status().quarantined).toBe(0);

    await expect(client.updateObject(nodeId, { contentAst: [{ type: "text", text: "blocked" }] })).rejects.toThrow(
      /unresolved remote dispositions/,
    );
    const otherId = await client.createObject({ isEmbedded: false, name: "unaffected sibling" });
    expect(otherId).toBeTruthy();

    const engine = (client as unknown as { ctx: { engine: SyncEngine } }).ctx.engine;
    vi.spyOn(engine, "getProjectionHealth").mockReturnValueOnce("restoring");
    await expect(client.createObject({ isEmbedded: false, name: "blocked while restoring" })).rejects.toThrow(
      /local projection is restoring/,
    );
    vi.spyOn(engine, "getProjectionHealth").mockReturnValueOnce("unavailable");
    await expect(client.createObject({ isEmbedded: false, name: "blocked while unavailable" })).rejects.toThrow(
      /local projection is unavailable/,
    );
  });
});
