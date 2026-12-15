/**
 * Advisory edit-lease tests — the web client's half (core/edit-leases.ts +
 * the BlockTextEditor wiring + EditLeaseNotice).
 *
 * The contract under test: the editor acquires a lease when a block enters
 * edit mode, renews it on the renew interval while the session lives, and
 * releases it on exit; the peer-editing notice renders ONLY on a fresh
 * foreign lease, is dismissible, and never blocks a write; an unreachable
 * or unconfigured server is silent (no leases, no notice, editing
 * unaffected — local-first failure honesty).
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import {
  configureEditLeases,
  EDIT_LEASE_RENEW_MS,
} from "../src/core/edit-leases.js";
import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const SERVER = "http://lease.test";
const DEVICE = "device-under-test";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  configureEditLeases(null);
  vi.unstubAllGlobals();
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function seedClient(): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(new MemoryRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

/**
 * Stub global fetch for the lease channel. `foreignLeases` is the batch-read
 * answer; `fail` makes every call reject (the unreachable-server path).
 * Non-lease URLs reject — nothing else in this harness may fetch.
 */
function stubLeaseFetch(options: { foreignLeases?: unknown[]; fail?: boolean } = {}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (options.fail === true) throw new TypeError("fetch failed");
    if (!url.startsWith(`${SERVER}/api/workspaces/`)) throw new TypeError(`unexpected fetch: ${url}`);
    if (method === "GET") {
      return new Response(JSON.stringify({ leases: options.foreignLeases ?? [] }), { status: 200 });
    }
    if (method === "PUT") {
      return new Response(JSON.stringify({ lease: {} }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  });
  return calls;
}

function configureLeaseChannel(): void {
  configureEditLeases({ serverUrl: SERVER, credential: "session-token", workspaceId: WS, deviceId: DEVICE });
}

/** Enter edit mode on the nth block (document order) and return its editor. */
function clickIntoBlock(container: HTMLElement, index: number): HTMLElement {
  const contents = container.querySelectorAll<HTMLElement>(".nt-block-content");
  const target = contents[index];
  if (target === undefined) throw new Error(`no .nt-block-content at index ${index}`);
  fireEvent.click(target);
  const editor = target.querySelector<HTMLElement>(".nt-block-text");
  if (editor === null) throw new Error("editor did not mount after click");
  return editor;
}

function typeInto(editor: HTMLElement, text: string): void {
  editor.textContent = text;
  fireEvent.input(editor);
}

const leaseCalls = (calls: RecordedCall[], method: string) =>
  calls.filter((call) => call.method === method && call.url.includes("/edit-leases"));

/** The peer-editing notice inside the rendered page (null when absent). PageView
 *  carries other role="status" chrome (the sync badge), so the query scopes to
 *  the notice's own class. */
function peerNotice(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(".edit-lease-notice");
}

async function seedPageWithBlock(client: WorkspaceClient, text: string): Promise<{ pageId: string; blockId: string }> {
  const pageId = await client.createObject({ isEmbedded: false, name: "Lease Page" });
  const blockId = await client.createObject({
    parentId: pageId,
    contentAst: [{ type: "text", text }],
  });
  return { pageId, blockId };
}

describe("advisory edit leases", () => {
  it("acquires on edit-session start and releases on exit", async () => {
    const client = await seedClient();
    const { pageId, blockId } = await seedPageWithBlock(client, "hello");
    const calls = stubLeaseFetch();
    configureLeaseChannel();
    const { container } = render(<PageView client={client} pageId={pageId} />);

    const editor = clickIntoBlock(container, 0);
    const puts = leaseCalls(calls, "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.url).toBe(`${SERVER}/api/workspaces/${WS}/edit-leases/${blockId}`);
    expect(puts[0]!.body).toEqual({ deviceId: DEVICE });
    // The probe rode along, excluding this device server-side.
    const gets = leaseCalls(calls, "GET");
    expect(gets).toHaveLength(1);
    expect(gets[0]!.url).toContain(`nodes=${blockId}`);
    expect(gets[0]!.url).toContain(`deviceId=${DEVICE}`);

    fireEvent.blur(editor); // leaves edit mode → the session ends
    const deletes = leaseCalls(calls, "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toBe(`${SERVER}/api/workspaces/${WS}/edit-leases/${blockId}`);
    expect(deletes[0]!.body).toEqual({ deviceId: DEVICE });
  });

  it("renews on the renew interval while the session lives", async () => {
    const client = await seedClient();
    const { pageId } = await seedPageWithBlock(client, "hello");
    const calls = stubLeaseFetch();
    configureLeaseChannel();
    const { container } = render(<PageView client={client} pageId={pageId} />);

    vi.useFakeTimers();
    const editor = clickIntoBlock(container, 0);
    expect(leaseCalls(calls, "PUT")).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(EDIT_LEASE_RENEW_MS);
    });
    expect(leaseCalls(calls, "PUT")).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(EDIT_LEASE_RENEW_MS);
    });
    expect(leaseCalls(calls, "PUT")).toHaveLength(3);

    fireEvent.blur(editor);
    vi.useRealTimers();
    // After the session ends the renewals stop (only the release DELETE joins).
    const after = leaseCalls(calls, "PUT").length;
    expect(leaseCalls(calls, "DELETE")).toHaveLength(1);
    expect(leaseCalls(calls, "PUT")).toHaveLength(after);
  });

  it("shows the notice only when ANOTHER device holds a fresh lease", async () => {
    const client = await seedClient();
    const { pageId, blockId } = await seedPageWithBlock(client, "hello");
    stubLeaseFetch({
      foreignLeases: [
        { nodeId: blockId, deviceId: "other-device", acquiredAt: Date.now(), expiresAt: Date.now() + 45_000 },
      ],
    });
    configureLeaseChannel();
    const { container } = render(<PageView client={client} pageId={pageId} />);

    clickIntoBlock(container, 0);
    const notice = await waitFor(() => {
      const found = peerNotice(container);
      expect(found).not.toBeNull();
      return found!;
    });
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("Also being edited on another device — text edits merge automatically.");
  });

  it("renders no notice when no foreign lease exists", async () => {
    const client = await seedClient();
    const { pageId } = await seedPageWithBlock(client, "hello");
    stubLeaseFetch({ foreignLeases: [] });
    configureLeaseChannel();
    const { container } = render(<PageView client={client} pageId={pageId} />);

    clickIntoBlock(container, 0);
    // Let the probe resolve, then confirm the session stays quiet.
    await act(async () => {});
    expect(peerNotice(container)).toBeNull();
  });

  it("the notice is dismissible and stays gone for the session", async () => {
    const client = await seedClient();
    const { pageId, blockId } = await seedPageWithBlock(client, "hello");
    stubLeaseFetch({
      foreignLeases: [
        { nodeId: blockId, deviceId: "other-device", acquiredAt: Date.now(), expiresAt: Date.now() + 45_000 },
      ],
    });
    configureLeaseChannel();
    const { container } = render(<PageView client={client} pageId={pageId} />);

    clickIntoBlock(container, 0);
    const dismiss = await waitFor(() => within(container).getByLabelText("Dismiss the peer-editing notice"));
    fireEvent.click(dismiss);
    expect(peerNotice(container)).toBeNull();
  });

  it("a foreign lease never blocks a write (advisory, never a lock)", async () => {
    const client = await seedClient();
    const { pageId, blockId } = await seedPageWithBlock(client, "hello");
    stubLeaseFetch({
      foreignLeases: [
        { nodeId: blockId, deviceId: "other-device", acquiredAt: Date.now(), expiresAt: Date.now() + 45_000 },
      ],
    });
    configureLeaseChannel();
    const { container } = render(<PageView client={client} pageId={pageId} />);

    const editor = clickIntoBlock(container, 0);
    await waitFor(() => expect(peerNotice(container)).not.toBeNull());

    typeInto(editor, "hello despite the peer");
    fireEvent.blur(editor);
    expect(client.getNode(blockId)?.contentAst).toEqual([{ type: "text", text: "hello despite the peer" }]);
  });

  it("server unreachable: no notice, no errors, editing unaffected", async () => {
    const client = await seedClient();
    const { pageId, blockId } = await seedPageWithBlock(client, "hello");
    stubLeaseFetch({ fail: true });
    configureLeaseChannel();
    const { container } = render(<PageView client={client} pageId={pageId} />);

    const editor = clickIntoBlock(container, 0);
    await act(async () => {}); // the failed probe settles
    expect(peerNotice(container)).toBeNull();

    typeInto(editor, "offline-honest edit");
    fireEvent.blur(editor);
    expect(client.getNode(blockId)?.contentAst).toEqual([{ type: "text", text: "offline-honest edit" }]);
  });

  it("no server configured (offline workspace): the channel stays silent", async () => {
    const client = await seedClient();
    const { pageId, blockId } = await seedPageWithBlock(client, "hello");
    const calls = stubLeaseFetch();
    configureEditLeases(null);
    const { container } = render(<PageView client={client} pageId={pageId} />);

    const editor = clickIntoBlock(container, 0);
    await act(async () => {});
    expect(calls).toHaveLength(0);
    expect(peerNotice(container)).toBeNull();

    typeInto(editor, "local edit");
    fireEvent.blur(editor);
    expect(client.getNode(blockId)?.contentAst).toEqual([{ type: "text", text: "local edit" }]);
    expect(calls).toHaveLength(0);
  });
});
