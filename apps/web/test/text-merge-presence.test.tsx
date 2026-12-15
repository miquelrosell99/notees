// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { keyCryptoProvider, MemoryRelay, MemoryTransport } from "@notees/sync";
import { importWorkspaceKey, type RemotePresence } from "@notees/protocol";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { TEST_WORKSPACE_KEY } from "./keyed-relay.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;
const clients: WorkspaceClient[] = [];

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  localStorage.clear();
  vi.useRealTimers();
});

async function openClient(relay: MemoryRelay, gate?: { offline: boolean }): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(relay, {
      hooks: {
        beforeSendBatch: async () => {
          if (gate?.offline) throw new Error("offline gate");
        },
      },
    }),
    actorId: ACTOR,
    sqlJs: sqlModule,
    sync: { retryDelaysMs: [20] },
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

describe("concurrent text merge + ephemeral presence (web)", () => {
  it("merges concurrent offline edits from two clients through object.text.merge without overwriting", async () => {
    const relay = new MemoryRelay();
    const gateA = { offline: false };
    const gateB = { offline: false };
    const a = await openClient(relay, gateA);
    const blockId = await a.createObject({
      isEmbedded: true,
      contentAst: [{ type: "text", text: "Hello world" }],
    });
    await a.sync();
    const b = await openClient(relay, gateB);

    gateA.offline = true;
    gateB.offline = true;
    await a.mergeObjectText(blockId, [{ type: "text", text: "Hello beautiful world" }]);
    await b.mergeObjectText(blockId, [{ type: "text", text: "Hello cruel world" }]);

    gateA.offline = false;
    gateB.offline = false;
    await a.sync();
    await b.sync();
    await a.sync();

    const expected = a.getNode(blockId)!.contentAst;
    expect(b.getNode(blockId)!.contentAst).toEqual(expected);
    const plain = (expected as Array<{ type: string; text?: string }>).map((t) => t.text ?? "").join("");
    expect(["Hello cruel beautiful world", "Hello beautiful cruel world"]).toContain(plain);

    const crypto = keyCryptoProvider(await importWorkspaceKey(TEST_WORKSPACE_KEY));
    const opened = await Promise.all(relay.catchUp(0, 5_000).envelopes.map((w) => crypto.decryptEnvelope(w)));
    expect(opened.filter((e) => e.opType === "object.text.merge").length).toBeGreaterThanOrEqual(2);
    for (const wire of relay.catchUp(0, 5_000).envelopes) {
      expect(JSON.stringify(wire)).not.toContain("beautiful");
      expect(JSON.stringify(wire)).not.toContain("cruel");
    }
  });

  it("routes editor typing through mergeObjectText and renders remote peer caret chips", async () => {
    const client = await openClient(new MemoryRelay());
    const pageId = await client.createObject({
      isEmbedded: false,
      contentAst: [{ type: "text", text: "Draft" }],
    });
    await client.sync();

    const mergeSpy = vi.spyOn(client, "mergeObjectText");
    let presenceListener: ((p: RemotePresence) => void) | null = null;
    vi.spyOn(client, "subscribePresence").mockImplementation((listener) => {
      presenceListener = listener;
      return () => {};
    });

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const titleContent = container.querySelector<HTMLElement>(".nt-title-content")!;
    fireEvent.click(titleContent);
    const editor = titleContent.querySelector<HTMLElement>(".nt-block-text")!;
    editor.textContent = "Draft merged";
    const textNode = editor.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, textNode.textContent!.length);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.input(editor);

    await waitFor(() => expect(mergeSpy).toHaveBeenCalled(), { timeout: 2000 });
    await mergeSpy.mock.results.at(-1)!.value;
    expect(client.getNode(pageId)!.contentAst).toEqual([{ type: "text", text: "Draft merged" }]);

    act(() => {
      presenceListener?.({
        type: "presence",
        workspaceId: WS,
        actorId: "0192a000-0000-7000-8000-0000000000aa",
        userId: "0192a000-0000-7000-8000-0000000000bb",
        displayName: "Ada",
        deviceId: "peer-device",
        nodeId: pageId,
        anchor: 1,
        head: 4,
        typing: true,
        at: Date.now(),
      });
    });
    expect(await screen.findByText("Ada")).toBeTruthy();

    act(() => {
      presenceListener?.({
        type: "presence",
        workspaceId: WS,
        actorId: "0192a000-0000-7000-8000-0000000000aa",
        userId: "0192a000-0000-7000-8000-0000000000bb",
        displayName: "Ada",
        deviceId: "peer-device",
        nodeId: null,
        anchor: null,
        head: null,
        left: true,
        at: Date.now(),
      });
    });
    expect(screen.queryByText("Ada")).toBeNull();
  });

  it("coalesces contiguous object.text.merge typing into one undo entry and redoes the final text", async () => {
    const client = await openClient(new MemoryRelay());
    const blockId = await client.createObject({
      isEmbedded: true,
      contentAst: [{ type: "text", text: "start" }],
    });
    await client.sync();

    await client.mergeObjectText(blockId, [{ type: "text", text: "start one" }]);
    await client.mergeObjectText(blockId, [{ type: "text", text: "start one two" }]);

    expect(client.getNode(blockId)!.contentAst).toEqual([{ type: "text", text: "start one two" }]);
    expect(client.undoDepth().undo).toBe(2);
    expect((await client.undoState()).undoLabel).toBe("Undo edit text");

    expect(await client.undo()).toBe(true);
    expect(client.getNode(blockId)!.contentAst).toEqual([{ type: "text", text: "start" }]);

    expect(await client.redo()).toBe(true);
    expect(client.getNode(blockId)!.contentAst).toEqual([{ type: "text", text: "start one two" }]);
  });
});
