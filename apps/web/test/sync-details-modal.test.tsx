/**
 * SyncDetailsModal: the sync indicator's details surface. Renders
 * the status snapshot, the tabbed activity section (the Queue — live
 * outbox rows with IN/OUT flags and state chips, then done transfers —
 * plus the Conflicts history with a count badge on its tab), and the
 * Resync action drives one push+pull cycle through the client.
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
  sync?: () => Promise<void>;
} = {}): AnyClient {
  const conflicts = overrides.conflicts ?? [];
  const queue = overrides.queue ?? [];
  return {
    conflictHistory: () => Promise.resolve(conflicts),
    syncQueue: () => Promise.resolve(queue),
    sync: overrides.sync ?? (() => Promise.resolve()),
    subscribe: () => () => {},
    getNode: () => undefined,
    getDisplayName: (id: string) => `Node ${id}`,
  } as unknown as AnyClient;
}

/** The activity feeds live behind tabs; the conflicts panel needs its tab active. */
function openConflictsTab() {
  fireEvent.click(screen.getByRole("tab", { name: /Conflicts/ }));
}

describe("SyncDetailsModal", () => {
  it("shows the status snapshot and backlog", () => {
    render(
      <SyncDetailsModal client={makeClient()} snapshot={SNAPSHOT} isOpen onClose={() => {}} />,
    );
    expect(screen.getByText("idle")).toBeTruthy();
    expect(screen.getByText(/realtime/)).toBeTruthy();
    expect(screen.getByText("3 pending · 1 failed")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
    // The Queue tab is the default; conflicts sit behind theirs.
    expect(screen.getByText("Queue is empty")).toBeTruthy();
    openConflictsTab();
    expect(screen.getByText("No conflicts")).toBeTruthy();
  });

  it("shows the snapshot-upload row with a byte-counted progress bar while uploading", () => {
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
    expect(screen.getByText("Snapshot upload")).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(screen.getByText("60 MiB / 160 MiB")).toBeTruthy();
  });

  it("shows the server-snapshot and last-upload diagnostics", () => {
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
    expect(screen.getByText("Server snapshot")).toBeTruthy();
    expect(screen.getByText("42 ops behind")).toBeTruthy();
    expect(screen.getByText("Last snapshot upload")).toBeTruthy();
    expect(screen.getByText("5 min ago")).toBeTruthy();
  });

  it("renders no snapshot-upload row at idle", () => {
    render(
      <SyncDetailsModal client={makeClient()} snapshot={SNAPSHOT} isOpen onClose={() => {}} />,
    );
    expect(screen.queryByText("Snapshot upload")).toBeNull();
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
    openConflictsTab();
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

  it("renders queue rows with IN/OUT flags, state chips, and node display names", async () => {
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
    // Direction flags: three outgoing rows, one incoming.
    expect(screen.getAllByText("OUT")).toHaveLength(3);
    expect(screen.getAllByText("IN")).toHaveLength(1);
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

  it("resync runs one push+pull cycle through the client", async () => {
    const sync = vi.fn(() => Promise.resolve());
    render(
      <SyncDetailsModal
        client={makeClient({ sync })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("Resync now"));
    expect(sync).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Resyncing…")).toBeTruthy();
  });

  it("surfaces a resync failure", async () => {
    const sync = vi.fn(() => Promise.reject(new Error("relay unreachable")));
    render(
      <SyncDetailsModal
        client={makeClient({ sync })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("Resync now"));
    expect(await screen.findByText("relay unreachable")).toBeTruthy();
  });
});
