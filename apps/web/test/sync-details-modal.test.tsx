/**
 * SyncDetailsModal: the sync indicator's details surface. Renders
 * the status snapshot, the tabbed activity section (the Queue — live
 * outbox rows with direction flags and state chips, then done transfers —
 * with an active-depth count badge on its tab — plus the Conflicts
 * history with its own count badge), and the
 * Resync action drives the full local rebuild (rebuildFromServer) through
 * the client.
 */

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import type {
  ConflictHistoryEntry,
  SyncQueueItem,
  SyncStatusSnapshot,
} from "../src/core/workspace-client/index.js";
import { SyncDetailsModal } from "../src/features/modals/SyncDetailsModal.js";
import type { AnyClient } from "../src/ui/app/Sidebar.js";

const SNAPSHOT: SyncStatusSnapshot = {
  status: "idle",
  error: null,
  pending: 3,
  failed: 1,
  quarantined: 0,
  parked: 0,
  realtime: true,
  cursorSeq: 42,
  snapshotUpload: null,
  lastSnapshotUploadAt: null,
  serverSnapshot: null,
};

function makeQueueItem(overrides: Partial<SyncQueueItem>): SyncQueueItem {
  return {
    id: "e1",
    direction: "out",
    state: "pending",
    opType: "object.create",
    verb: "create",
    nodeId: null,
    at: Date.now(),
    attempts: 0,
    lastError: null,
    nextRetryAt: null,
    result: null,
    ...overrides,
  };
}

function makeClient(overrides: {
  conflicts?: ConflictHistoryEntry[];
  queue?: SyncQueueItem[];
  rebuildFromServer?: () => Promise<void>;
  updateObject?: (id: string, fields: { contentAst?: unknown }) => Promise<void>;
  storageHealth?: { backend: "sqlite-wasm-opfs" | "sqljs-opfs"; durable: boolean; detail?: string } | null;
} = {}): AnyClient {
  const conflicts = overrides.conflicts ?? [];
  const queue = overrides.queue ?? [];
  return {
    conflictHistory: () => Promise.resolve(conflicts),
    syncQueue: () => Promise.resolve(queue),
    rebuildFromServer: overrides.rebuildFromServer ?? (() => Promise.resolve()),
    subscribe: () => () => {},
    getNode: () => undefined,
    getDisplayName: (id: string) => `Node ${id}`,
    updateObject: overrides.updateObject ?? (() => Promise.resolve()),
    ...(overrides.storageHealth !== undefined
      ? { storageHealth: () => overrides.storageHealth }
      : {}),
  } as unknown as AnyClient;
}

describe("SyncDetailsModal", () => {
  it("shows the status snapshot and backlog in plain language", () => {
    render(
      <SyncDetailsModal client={makeClient()} snapshot={SNAPSHOT} isOpen onClose={() => {}} />,
    );
    // The hero answers "is my work on the server?" in plain language: the
    // backlog state (3 pending + 1 failed) with the retry promise.
    expect(screen.getByText("4 changes waiting to send")).toBeTruthy();
    expect(screen.getByText(/1 failed — retrying automatically/)).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
    // The Queue tab is the default — and with zero conflicts the Conflicts
    // tab does not exist at all (it appears with its badge on the first one).
    expect(screen.getByText("Queue is empty")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /Conflicts/ })).toBeNull();
    // No Mode row when the client never reported a probe (in-process
    // fallback, or the probe push has not landed yet).
    expect(screen.queryByText("Mode")).toBeNull();
  });

  it("the hero reads Up to date at zero backlog, with the live-updates state", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={{ ...SNAPSHOT, pending: 0, failed: 0 }}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Up to date")).toBeTruthy();
    expect(screen.getByText(/live updates on/)).toBeTruthy();
  });

  it("the last error renders as an alert panel pointing at the Resync heal", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={{ ...SNAPSHOT, status: "error", error: "relay unreachable" }}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Sync needs attention")).toBeTruthy();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("relay unreachable");
    expect(alert.textContent).toContain("Resync rebuilds this device's copy");
  });

  it("shows the verified-persistent storage mode when the boot probe passed", () => {
    render(
      <SyncDetailsModal
        client={makeClient({ storageHealth: { backend: "sqlite-wasm-opfs", durable: true } })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    const badge = screen.getByText("Local storage");
    fireEvent.focusIn(badge);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toMatch(/sqlite-wasm VFS/);
    expect(tooltip.textContent).toMatch(/write\/read-back probe at boot/);
  });

  it("warns loudly when the boot probe could not verify durable storage", () => {
    render(
      <SyncDetailsModal
        client={makeClient({
          storageHealth: { backend: "sqljs-opfs", durable: false, detail: "QuotaExceededError" },
        })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    const badge = screen.getByText("Local storage (volatile)");
    fireEvent.focusIn(badge);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toMatch(/QuotaExceededError/);
    expect(tooltip.textContent).toMatch(/may not survive a browser restart/);
  });

  it("shows the restore-point upload as a top progress bar with byte counts", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={{
          ...SNAPSHOT,
          snapshotUpload: { phase: "uploading", sentBytes: 60 * 1048576, totalBytes: 160 * 1048576 },
        }}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Uploading restore point · 60 MiB / 160 MiB")).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
  });

  it("shows the restore-point diagnostics in the technical block", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={{
          ...SNAPSHOT,
          cursorSeq: 1042,
          serverSnapshot: { hasSnapshot: true, upToSeq: 1000 },
          lastSnapshotUploadAt: Date.now() - 5 * 60 * 1000,
        }}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Restore point")).toBeTruthy();
    expect(screen.getByText("42 ops behind")).toBeTruthy();
    expect(screen.getByText("Restore point updated")).toBeTruthy();
    expect(screen.getByText("5 min ago")).toBeTruthy();
  });

  it("renders no upload progress bar at idle", () => {
    render(
      <SyncDetailsModal client={makeClient()} snapshot={SNAPSHOT} isOpen onClose={() => {}} />,
    );
    expect(screen.queryByText(/restore point ·/)).toBeNull();
  });

  it("lists conflicts with the classified label and the node display name", async () => {
    const conflicts: ConflictHistoryEntry[] = [
      {
        at: 1_800_000_000_000,
        nodeId: "n1",
        conflictType: "property_conflict",
        localEnvelopeIds: ["e1"],
        remoteEnvelopeIds: ["e2", "e3"],
      },
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ conflicts })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // The tab is conditional on the async-loaded history — wait for it.
    fireEvent.click(await screen.findByRole("tab", { name: /Conflicts/ }));
    expect(await screen.findByText("Node n1")).toBeTruthy();
    expect(screen.getByText("Property set vs unset")).toBeTruthy();
    expect(screen.getByText(/1 local \/ 2 remote ops/)).toBeTruthy();
  });

  it("badges the conflicts tab with the history count", async () => {
    const conflicts: ConflictHistoryEntry[] = [
      { at: 1, nodeId: "n1", conflictType: "move_move", localEnvelopeIds: ["e1"], remoteEnvelopeIds: ["e2"] },
      { at: 2, nodeId: "n2", conflictType: "node_deleted", localEnvelopeIds: ["e3"], remoteEnvelopeIds: ["e4"] },
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ conflicts })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // The history loads async over the client seam — the badge catches up.
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /Conflicts/ }).textContent).toContain("2"),
    );
  });

  it("badges the queue tab with the active depth — done rows don't count", async () => {
    const queue: SyncQueueItem[] = [
      makeQueueItem({ id: "e1", state: "pending" }),
      makeQueueItem({ id: "e2", state: "in_flight" }),
      makeQueueItem({ id: "e3", state: "done", result: "pushed" }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // The queue loads async over the client seam — the badge catches up.
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /Queue/ }).textContent).toContain("2"),
    );
    // All active rows are healthy — no warning variant.
    expect(document.querySelector(".sync-details-tab-count .badge--warning")).toBeNull();
  });

  it("the queue badge warns once anything is failed or quarantined", async () => {
    const queue: SyncQueueItem[] = [
      makeQueueItem({ id: "e1", state: "pending" }),
      makeQueueItem({ id: "e2", state: "quarantined" }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    await waitFor(() =>
      expect(document.querySelector(".sync-details-tab-count .badge--warning")?.textContent).toBe("2"),
    );
  });

  it("shows no queue badge when nothing is active", async () => {
    const queue: SyncQueueItem[] = [makeQueueItem({ id: "e1", state: "done", result: "pushed" })];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // The done row loads (the list renders) but the badge never appears.
    expect(await screen.findByText("Pushed")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Queue/ }).textContent).toBe("Queue");
  });

  it("renders queue rows with direction flags, state chips, and node display names", async () => {
    const queue: SyncQueueItem[] = [
      makeQueueItem({ id: "e1", nodeId: "n1", state: "pending" }),
      makeQueueItem({ id: "e2", nodeId: "n2", state: "in_flight", verb: "edit text" }),
      makeQueueItem({ id: "e3", nodeId: "n3", direction: "in", state: "done", result: "applied" }),
      makeQueueItem({ id: "e4", nodeId: "n4", state: "done", result: "pushed" }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Node n1")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    expect(screen.getByText("Pushing…")).toBeTruthy();
    expect(screen.getByText("Applied")).toBeTruthy();
    expect(screen.getByText("Pushed")).toBeTruthy();
    // Direction flags: three outgoing rows, one incoming (tonal arrow discs
    // with the direction in the tooltip).
    expect(screen.getAllByTitle("Outgoing (this device → relay)")).toHaveLength(3);
    expect(screen.getAllByTitle("Incoming (relay → this device)")).toHaveLength(1);
  });

  it("a failed row shows the error, the attempt count, and the retry countdown", async () => {
    const queue: SyncQueueItem[] = [
      makeQueueItem({
        id: "e1",
        nodeId: "n1",
        state: "failed",
        attempts: 3,
        lastError: "relay unreachable",
        nextRetryAt: Date.now() + 30_000,
      }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("relay unreachable")).toBeTruthy();
    expect(screen.getByText(/3 attempts/)).toBeTruthy();
    expect(screen.getByText(/Retry in \d+s/)).toBeTruthy();
  });

  it("shows the Receiving header with a progress bar while a pull runs", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={{ ...SNAPSHOT, status: "syncing" }}
        syncProgress={{ applied: 3, total: 10 }}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Receiving · 3 of 10 ops")).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
  });

  it("hides the Receiving header once the cycle is no longer syncing (stale fraction)", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={SNAPSHOT}
        syncProgress={{ applied: 10, total: 10 }}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(screen.queryByText(/Receiving ·/)).toBeNull();
  });

  it("resync runs the full local rebuild through the client", async () => {
    const rebuildFromServer = vi.fn(() => Promise.resolve());
    render(
      <SyncDetailsModal
        client={makeClient({ rebuildFromServer })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("Resync now"));
    expect(rebuildFromServer).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Resyncing…")).toBeTruthy();
  });

  it("surfaces a resync failure", async () => {
    const rebuildFromServer = vi.fn(() => Promise.reject(new Error("relay unreachable")));
    render(
      <SyncDetailsModal
        client={makeClient({ rebuildFromServer })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("Resync now"));
    expect(await screen.findByText("relay unreachable")).toBeTruthy();
  });
});

describe("SyncDetailsModal — content_conflict recovery", () => {
  const LOSING_AST = [{ type: "text", text: "the losing draft" }];

  function contentConflict(): ConflictHistoryEntry {
    return {
      at: 3,
      nodeId: "n1",
      conflictType: "content_conflict",
      localEnvelopeIds: ["e1"],
      remoteEnvelopeIds: ["e2"],
      losingContent: { envelopeId: "e1", deviceId: "device-a", contentAst: LOSING_AST },
    } as ConflictHistoryEntry;
  }

  it("shows the losing version's preview and restores it as a plain update", async () => {
    const writes: Array<{ id: string; fields: { contentAst?: unknown } }> = [];
    render(
      <SyncDetailsModal
        client={makeClient({
          conflicts: [contentConflict()],
          updateObject: (id, fields) => {
            writes.push({ id, fields });
            return Promise.resolve();
          },
        })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Conflicts/ }));
    expect(await screen.findByText("Concurrent edits")).toBeTruthy();
    expect(screen.getByText(/the losing draft/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({ id: "n1", fields: { contentAst: LOSING_AST } });
    // The button latches — one restore per losing version.
    expect(screen.getByRole("button", { name: "Restored" })).toHaveProperty("disabled", true);
  });

  it("renders no recovery affordance on conflicts without a losing version", async () => {
    render(
      <SyncDetailsModal
        client={makeClient({
          conflicts: [
            { at: 1, nodeId: "n1", conflictType: "move_move", localEnvelopeIds: ["e1"], remoteEnvelopeIds: ["e2"] },
          ],
        })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Conflicts/ }));
    expect(await screen.findByText("Concurrent moves")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore this version" })).toBeNull();
  });
});
