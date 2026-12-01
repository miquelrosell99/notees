/**
 * SyncDetailsModal: the sync indicator's details surface. Renders
 * the status snapshot, the tabbed activity section (Latest changes feed +
 * Conflicts history with a count badge on its tab), and the Resync action
 * drives one push+pull cycle through the client.
 */

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import type {
  ConflictHistoryEntry,
  RecentChangeEntry,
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

function makeClient(overrides: {
  conflicts?: ConflictHistoryEntry[];
  changes?: RecentChangeEntry[];
  sync?: () => Promise<void>;
} = {}): AnyClient {
  const conflicts = overrides.conflicts ?? [];
  const changes = overrides.changes ?? [];
  return {
    conflictHistory: () => Promise.resolve(conflicts),
    recentChanges: () => Promise.resolve(changes),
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
    // The Latest-changes tab is the default; conflicts sit behind theirs.
    expect(screen.getByText("No changes yet")).toBeTruthy();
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

  it("lists the latest changes with verb, node display name, and direction", async () => {
    const changes: RecentChangeEntry[] = [
      { at: Date.now(), direction: "local", opType: "object.create", verb: "create", nodeId: "n1" },
      { at: Date.now(), direction: "remote", opType: "object.update", verb: "edit text", nodeId: "n2" },
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ changes })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Node n1")).toBeTruthy();
    expect(screen.getByText("Node n2")).toBeTruthy();
    expect(screen.getByText(/create · .* · this device/)).toBeTruthy();
    expect(screen.getByText(/edit text · .* · relay/)).toBeTruthy();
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
