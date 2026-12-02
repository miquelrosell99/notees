/**
 * Real-browser editor fixture — the page the browser matrix drives.
 *
 * Bundled by build-fixture.mjs (esbuild) and served by the matrix runner
 * through playwright route interception (no dev server). Boots the REAL
 * editor surface — PageView over an in-process WorkspaceClient on a
 * MemoryRelay — and exposes a small driver API on window.fixture:
 *
 *  - setup(blocks): fresh relay + client, seed the page, render PageView.
 *  - remoteUpdate(blockId, text): a SECOND client on the same relay writes
 *    (the remote-edit case — the local client converges over realtime).
 *  - tree(): the serialized block tree for assertions.
 *  - editorState(): focus/draft facts about the mounted editor.
 *
 * The sql.js wasm binary is served by the runner at /wasm/sql-wasm.wasm
 * (locateFile points there).
 */

import { createRoot, type Root } from "react-dom/client";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import type { ContentAst } from "@notees/protocol";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../../src/core/workspace-client/index.js";
import { PageView } from "../../src/ui/PageView.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR_A = "0192a000-0000-7000-8000-000000000002";
const ACTOR_B = "0192a000-0000-7000-8000-000000000003";
export const FIXTURE_PAGE = "0192c000-0000-7000-8000-000000000010";

export interface FixtureBlock {
  id: string;
  parentId?: string;
  ast: ContentAst;
}

interface TreeNode {
  id: string;
  contentAst: ContentAst;
  children: TreeNode[];
}

let sqlModule: SqlJsStatic | null = null;
let relay: MemoryRelay | null = null;
let client: WorkspaceClient | null = null;
let root: Root | null = null;
let saveCount = 0;

async function sql(): Promise<SqlJsStatic> {
  if (sqlModule === null) {
    sqlModule = await initSqlJs({ locateFile: (file: string) => `/wasm/${file}` });
  }
  return sqlModule;
}

function requireClient(): WorkspaceClient {
  if (client === null) throw new Error("fixture.setup has not run");
  return client;
}

const api = {
  /** Boot a fresh workspace with the given blocks and render the page. */
  async setup(blocks: FixtureBlock[]): Promise<void> {
    if (root !== null) {
      root.unmount();
      root = null;
    }
    if (client !== null) {
      client.close();
      client = null;
    }
    relay = new MemoryRelay();
    client = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR_A,
      sqlJs: await sql(),
    });
    await client.bootstrapWorkspace(WS);
    await client.startRealtime();
    const c = client;
    const create = c.createObject.bind(c);
    saveCount = 0;
    c.createObject = async (input) => {
      saveCount += 1;
      return create(input);
    };
    const update = c.updateObject.bind(c);
    c.updateObject = async (id, fields) => {
      saveCount += 1;
      return update(id, fields);
    };
    await c.createObject({ id: FIXTURE_PAGE, isEmbedded: false, name: "Fixture" });
    for (const block of blocks) {
      await c.createObject({
        id: block.id,
        parentId: block.parentId ?? FIXTURE_PAGE,
        contentAst: block.ast,
      });
    }
    const container = document.getElementById("root");
    if (container === null) throw new Error("no #root");
    root = createRoot(container);
    root.render(<PageView client={c} pageId={FIXTURE_PAGE} />);
  },

  /** A second client on the same relay writes — the local client syncs live. */
  async remoteUpdate(blockId: string, text: string): Promise<void> {
    if (relay === null) throw new Error("fixture.setup has not run");
    const remote = await WorkspaceClient.create({
      transport: new MemoryTransport(relay),
      actorId: ACTOR_B,
      sqlJs: await sql(),
    });
    try {
      await remote.bootstrapWorkspace(WS);
      await remote.updateObject(blockId, { contentAst: [{ type: "text", text }] });
      // Give the realtime frame a beat to reach the local client.
      await new Promise((resolve) => setTimeout(resolve, 250));
    } finally {
      remote.close();
    }
  },

  /** Number of write calls the local client has issued since setup. */
  writes(): number {
    return saveCount;
  },

  tree(): TreeNode[] {
    const c = requireClient();
    const map = (nodes: ReturnType<WorkspaceClient["getBlockTree"]>): TreeNode[] =>
      nodes.map((entry) => ({
        id: entry.node.id,
        contentAst: entry.node.contentAst,
        children: map(entry.children),
      }));
    return map(c.getBlockTree(FIXTURE_PAGE));
  },

  /** Facts about the mounted editor (null when no block is being edited). */
  editorState(): { text: string; focused: boolean; prose: string } | null {
    const editor = document.querySelector<HTMLElement>(".nt-block-text");
    if (editor === null) return null;
    return {
      text: editor.textContent ?? "",
      focused: document.activeElement === editor,
      prose: editor.textContent ?? "",
    };
  },
};

declare global {
  interface Window {
    fixture: typeof api;
  }
}

window.fixture = api;
