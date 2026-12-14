/**
 * File-drop attach tests: OS files dropped on a node land as
 * its `attachments` property values through the attachFilesToNode pipeline —
 * the AssetUploadModal's validation (accept list + size caps), the CAS
 * upload, the asset node, the asset.attach record, and the property.set at
 * the next free slot, all graph writes in ONE undo batch. The seeded
 * attachments property is GLOBAL (the seed relay below authors it without
 * scopeClassIds — the new-workspace shape), so a plain classless page is
 * eligible. The delegated useFileAttachDrop gesture is exercised on the two
 * wired surfaces: the page (a drop over a block row attaches to the BLOCK,
 * anywhere else to the page) and the Sources hub table (a drop on a row
 * attaches to that source). jsdom over the in-process WorkspaceClient with
 * a stubbed fetch.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS, deriveDisplayName } from "@notees/domain";
import { newEnvelope, type Envelope } from "@notees/protocol";
import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";
import { SourcesHub } from "../src/features/sources/SourcesHub.js";
import { DEFAULT_SOURCES_QUERY } from "../src/features/sources/sourcesQuery.js";
import { attachFilesToNode } from "../src/features/metadata/attachFiles.js";
import { sealTestEnvelopes } from "./seal.js";

const WS = "0192a000-0000-7000-8000-0000000000b1";
const ACTOR = "0192a000-0000-7000-8000-0000000000b2";
const DEVICE = "0192a000-0000-7000-8000-0000000000b3";
const SERVER = "https://notees.test";
const API_KEY = "test-api-key";
const ASSET_CLASS = SYSTEM_CLASS_UUIDS.asset;
const SOURCE_CLASS = SYSTEM_CLASS_UUIDS.source;
const ATTACHMENTS = SYSTEM_PROPERTY_UUIDS.attachments;
const ASSET_ID_A = "0192a000-0000-7000-8000-0000000000c1";
const ASSET_ID_B = "0192a000-0000-7000-8000-0000000000c2";
const HASH_A = "a1".repeat(32);
const HASH_B = "b2".repeat(32);

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function seedEnvelope(opType: string, payload: Record<string, unknown>, affected: string[]): Envelope {
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: DEVICE,
    client: "seed",
    hlc: { physical: 1, logical: 0 },
    affectedNodeIds: affected,
    opType,
    payload,
  });
}

/** The server-style seed: the asset + source classes and the attachments
 *  schema in its GLOBAL shape (no scopeClassIds — the post-flip seed). */
async function seedRelay(): Promise<MemoryRelay> {
  const relay = new MemoryRelay();
  relay.ingest(await sealTestEnvelopes([
    seedEnvelope("class.create", { classId: ASSET_CLASS, contentAst: [{ type: "text", text: "asset" }], icon: "mdiPaperclip" }, [ASSET_CLASS]),
    seedEnvelope("class.create", { classId: SOURCE_CLASS, contentAst: [{ type: "text", text: "source" }], icon: "mdiBookshelf" }, [SOURCE_CLASS]),
    seedEnvelope(
      "propertySchema.create",
      {
        propertySchemaId: ATTACHMENTS,
        name: "attachments",
        type: "asset",
        multi: true,
      },
      [],
    ),
  ]));
  return relay;
}

async function seedClient(options?: { rest?: boolean }): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(await seedRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
    ...(options?.rest === true ? { serverUrl: SERVER, apiKey: API_KEY } : {}),
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

async function flushWrites(): Promise<void> {
  await act(async () => {});
}

/** Stub fetch: uploads answer alternating asset bodies, anything else "{}". */
function stubUploadFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let upload = 0;
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (String(url) === `${SERVER}/api/assets`) {
      upload += 1;
      const body =
        upload === 1
          ? { assetId: ASSET_ID_A, hash: HASH_A, mimeType: "application/pdf", size: 5, originalName: "one.pdf" }
          : { assetId: ASSET_ID_B, hash: HASH_B, mimeType: "application/pdf", size: 5, originalName: "two.pdf" };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", mock);
  return calls;
}

function pdfFile(name: string): File {
  return new File(["bytes"], name, { type: "application/pdf" });
}

/** The attachments rows the node carries (authored, idx order). */
function attachmentRefs(client: WorkspaceClient, nodeId: string): Array<{ nodeId: string }> {
  return client
    .getEffectiveProperties(nodeId)
    .filter((row) => row.propertySchemaId === ATTACHMENTS && row.source === "authored")
    .sort((a, b) => a.idx - b.idx)
    .map((row) => row.value as { nodeId: string });
}

/** A drop event's dataTransfer stand-in (jsdom has no DataTransfer). */
function fileDrag(files: File[]) {
  return { dataTransfer: { files, types: ["Files"], dropEffect: "" } };
}

describe("attachFilesToNode (the drop pipeline)", () => {
  it("attaches files to a CLASSLESS page — the global scope makes every node eligible", async () => {
    const client = await seedClient({ rest: true });
    const pageId = await client.createObject({ isEmbedded: false, name: "Plain page" });
    stubUploadFetch();

    const outcome = await attachFilesToNode(client, pageId, [pdfFile("one.pdf"), pdfFile("two.pdf")]);
    expect(outcome.failures).toEqual([]);
    expect(outcome.attached).toHaveLength(2);

    // The property rows land at sequential slots, in drop order.
    const refs = attachmentRefs(client, pageId);
    expect(refs).toEqual(outcome.attached.map((nodeId) => ({ nodeId })));

    // Each value target is a real asset node named by the upload.
    const first = client.getNode(outcome.attached[0]!)!;
    expect(first.classIds).toContain(ASSET_CLASS);
    expect(deriveDisplayName(first)).toBe("one.pdf");
    expect(client.getAssetInfo(outcome.attached[0]!)).toEqual(
      expect.objectContaining({ assetId: ASSET_ID_A, originalName: "one.pdf" }),
    );

    // The whole gesture is ONE undo batch.
    const undo = await client.undoState();
    expect(undo.undoLabel).toBe("Undo attach files");
  });

  it("appends after an existing attachment (the next free slot)", async () => {
    const client = await seedClient({ rest: true });
    const pageId = await client.createObject({ isEmbedded: false, name: "Plain page" });
    const existing = await client.createObject({ isEmbedded: false, name: "old.pdf", classIds: [ASSET_CLASS] });
    await client.setProperty(pageId, ATTACHMENTS, { nodeId: existing }, 0);
    stubUploadFetch();

    const outcome = await attachFilesToNode(client, pageId, [pdfFile("one.pdf")]);
    expect(outcome.failures).toEqual([]);
    expect(attachmentRefs(client, pageId)).toEqual([
      { nodeId: existing },
      { nodeId: outcome.attached[0]! },
    ]);
  });

  it("rejects unacceptable and oversized files BEFORE any upload, honestly per file", async () => {
    const client = await seedClient({ rest: true });
    const pageId = await client.createObject({ isEmbedded: false, name: "Plain page" });
    const calls = stubUploadFetch();
    const exe = new File(["MZ"], "program.exe", { type: "application/x-msdownload" });
    const huge = pdfFile("huge.pdf");
    Object.defineProperty(huge, "size", { value: 200 * 1024 * 1024 });

    const outcome = await attachFilesToNode(client, pageId, [exe, huge]);
    expect(outcome.attached).toEqual([]);
    expect(outcome.failures).toHaveLength(2);
    expect(outcome.failures[0]!.message).toContain("not an accepted type");
    expect(outcome.failures[1]!.message).toContain("size cap");
    expect(calls.filter((call) => call.url === `${SERVER}/api/assets`)).toHaveLength(0);
    expect(attachmentRefs(client, pageId)).toEqual([]);
  });

  it("a failed upload drops that file only — the rest of the batch lands", async () => {
    const client = await seedClient({ rest: true });
    const pageId = await client.createObject({ isEmbedded: false, name: "Plain page" });
    let upload = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url) === `${SERVER}/api/assets`) {
          upload += 1;
          if (upload === 1) return new Response("boom", { status: 500 });
          return new Response(
            JSON.stringify({ assetId: ASSET_ID_B, hash: HASH_B, mimeType: "application/pdf", size: 5, originalName: "two.pdf" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const outcome = await attachFilesToNode(client, pageId, [pdfFile("one.pdf"), pdfFile("two.pdf")]);
    expect(outcome.attached).toHaveLength(1);
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]!.name).toBe("one.pdf");
    expect(attachmentRefs(client, pageId)).toEqual([{ nodeId: outcome.attached[0]! }]);
  });
});

describe("the file-drop gesture (useFileAttachDrop surfaces)", () => {
  it("a drop over a block row attaches to the BLOCK; a drop on the page chrome attaches to the page", async () => {
    const client = await seedClient({ rest: true });
    const pageId = await client.createObject({ isEmbedded: false, name: "Drop target" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "a block" }],
    });
    stubUploadFetch();

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const blockRow = container.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement;
    expect(blockRow).not.toBeNull();

    fireEvent.drop(blockRow, fileDrag([pdfFile("one.pdf")]));
    await waitFor(() => expect(attachmentRefs(client, blockId)).toHaveLength(1));
    // The page itself got nothing from the block drop.
    expect(attachmentRefs(client, pageId)).toEqual([]);

    const pageEl = container.querySelector(".nt-page") as HTMLElement;
    fireEvent.drop(pageEl, fileDrag([pdfFile("two.pdf")]));
    await waitFor(() => expect(attachmentRefs(client, pageId)).toHaveLength(1));
  });

  it("a drop on a Sources hub row attaches to that source", async () => {
    const client = await seedClient({ rest: true });
    const sourceId = await client.createObject({ isEmbedded: false, name: "The Book", classIds: [SOURCE_CLASS] });
    stubUploadFetch();

    render(<SourcesHub client={client} query={DEFAULT_SOURCES_QUERY} />);
    const row = (await screen.findByText("The Book")).closest("tr[data-node-id]") as HTMLElement;
    expect(row).not.toBeNull();

    fireEvent.drop(row, fileDrag([pdfFile("one.pdf")]));
    await waitFor(() => expect(attachmentRefs(client, sourceId)).toHaveLength(1));
    await flushWrites();
  });
});

// ---------------------------------------------------------------------------
// Explicit drop targets: the page title, focused block rows, property rows
// ---------------------------------------------------------------------------

describe("explicit drop targets", () => {
  /** Expand the page's "Properties" section (collapsed by default). */
  function expandProperties(): void {
    const header = screen.queryByRole("button", { name: /^Properties/ });
    if (header !== null && header.getAttribute("aria-expanded") === "false") {
      fireEvent.click(header);
    }
  }

  /** An asset-typed property row by its label — the li that owns the drop
   *  handlers (the sidebar host carries the label outside it in bare mode). */
  function propertyRow(label: string): HTMLElement {
    expandProperties();
    const host = screen.getByText(label).closest(".nt-props-sidebar__prop, .nt-property-asset") as HTMLElement;
    return host.matches(".nt-property-asset") ? host : (host.querySelector(".nt-property-asset") as HTMLElement);
  }

  it("a drop on the page TITLE attaches to the page (the title row is the page's own BlockRow)", async () => {
    const client = await seedClient({ rest: true });
    const pageId = await client.createObject({ isEmbedded: false, name: "Titled page" });
    stubUploadFetch();

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const titleRow = container.querySelector(`[data-block-id="${pageId}"]`) as HTMLElement;
    expect(titleRow).not.toBeNull();

    fireEvent.drop(titleRow, fileDrag([pdfFile("one.pdf")]));
    await waitFor(() => expect(attachmentRefs(client, pageId)).toHaveLength(1));
  });

  it("a drop on a FOCUSED (editing) block row still attaches to that block", async () => {
    const client = await seedClient({ rest: true });
    const pageId = await client.createObject({ isEmbedded: false, name: "Drop target" });
    const blockId = await client.createObject({
      parentId: pageId,
      contentAst: [{ type: "text", text: "editable block" }],
    });
    stubUploadFetch();

    const { container } = render(<PageView client={client} pageId={pageId} />);
    const blockRow = container.querySelector(`[data-block-id="${blockId}"]`) as HTMLElement;
    // Enter edit mode (the row's click-to-edit), then drop over the editor.
    fireEvent.click(blockRow.querySelector(".nt-block-content") as HTMLElement);
    await flushWrites();

    fireEvent.drop(blockRow, fileDrag([pdfFile("one.pdf")]));
    await waitFor(() => expect(attachmentRefs(client, blockId)).toHaveLength(1));
    expect(attachmentRefs(client, pageId)).toEqual([]);
  });

  it("a drop on a MULTI asset property row appends through THAT property, not attachments", async () => {
    const client = await seedClient({ rest: true });
    const holderClass = await client.createClass("figure-holder");
    const figuresSchema = await client.createPropertySchema({ name: "figures", type: "asset", multi: true });
    await client.setClassProperty(holderClass, figuresSchema, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Holder" });
    await client.assignClass(pageId, holderClass);
    stubUploadFetch();

    render(<PageView client={client} pageId={pageId} />);
    fireEvent.drop(propertyRow("figures"), fileDrag([pdfFile("one.pdf")]));

    await waitFor(() =>
      expect(
        client
          .getEffectiveProperties(pageId)
          .filter((row) => row.propertySchemaId === figuresSchema && row.source === "authored"),
      ).toHaveLength(1),
    );
    // The attachments property stayed untouched — the row owns the gesture.
    expect(attachmentRefs(client, pageId)).toEqual([]);
  });

  it("a drop on an EMPTY single-value asset property sets its slot", async () => {
    const client = await seedClient({ rest: true });
    const heroClass = await client.createClass("heroed");
    const heroSchema = await client.createPropertySchema({ name: "hero", type: "asset", multi: false });
    await client.setClassProperty(heroClass, heroSchema, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Heroed" });
    await client.assignClass(pageId, heroClass);
    stubUploadFetch();

    render(<PageView client={client} pageId={pageId} />);
    fireEvent.drop(propertyRow("hero"), fileDrag([pdfFile("one.pdf")]));

    await waitFor(() =>
      expect(
        client
          .getEffectiveProperties(pageId)
          .filter((row) => row.propertySchemaId === heroSchema && row.source === "authored"),
      ).toHaveLength(1),
    );
  });

  it("a drop on an OCCUPIED single-value property asks first — confirm replaces, cancel keeps", async () => {
    const client = await seedClient({ rest: true });
    const heroClass = await client.createClass("heroed");
    const heroSchema = await client.createPropertySchema({ name: "hero", type: "asset", multi: false });
    await client.setClassProperty(heroClass, heroSchema, {});
    const pageId = await client.createObject({ isEmbedded: false, name: "Heroed" });
    await client.assignClass(pageId, heroClass);
    const oldAsset = await client.createObject({ isEmbedded: false, name: "old.png", classIds: [ASSET_CLASS] });
    await client.setProperty(pageId, heroSchema, { nodeId: oldAsset }, 0);
    stubUploadFetch();
    const heroRefs = () =>
      client
        .getEffectiveProperties(pageId)
        .filter((row) => row.propertySchemaId === heroSchema && row.source === "authored")
        .map((row) => (row.value as { nodeId: string }).nodeId);

    render(<PageView client={client} pageId={pageId} />);

    // Cancel: nothing changes.
    fireEvent.drop(propertyRow("hero"), fileDrag([pdfFile("one.pdf")]));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Replace hero?");
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    await flushWrites();
    expect(heroRefs()).toEqual([oldAsset]);

    // Confirm: the slot's value is replaced; the old asset node survives.
    fireEvent.drop(propertyRow("hero"), fileDrag([pdfFile("one.pdf")]));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: /replace/i }));
    await waitFor(() => expect(heroRefs()[0]).not.toBe(oldAsset));
    const replaced = heroRefs()[0]!;
    expect(client.getNode(oldAsset)).toBeDefined();
    expect(deriveDisplayName(client.getNode(replaced)!)).toBe("one.pdf");
  });
});
