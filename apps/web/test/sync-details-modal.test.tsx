/**
 * SyncDetailsModal: the sync indicator's details surface. Renders
 * the status snapshot, the tabbed activity section (the Queue — one
 * continuous newest-first list of live outbox rows and done transfers,
 * each with its direction flag and status pill, with hide/clear completed
 * controls and an active-depth count badge on its tab — plus the Conflicts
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
    detail: null,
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
  requeueQuarantined?: () => Promise<void>;
  clearCompletedSyncQueue?: () => Promise<void>;
  updateObject?: (id: string, fields: { contentAst?: unknown }) => Promise<void>;
  storageHealth?: { backend: "sqlite-wasm-opfs" | "sqljs-opfs"; durable: boolean; detail?: string } | null;
  nodes?: Record<
    string,
    {
      id: string;
      isClass: boolean;
      name: string;
      contentAst?: Array<{ type: "text"; text: string } | { type: "mention"; targetNodeId: string }>;
      classIds?: string[];
      parentId?: string | null;
    }
  >;
  syncQueueImpl?: () => Promise<SyncQueueItem[]>;
} = {}): AnyClient {
  const conflicts = overrides.conflicts ?? [];
  const queue = overrides.queue ?? [];
  return {
    conflictHistory: () => Promise.resolve(conflicts),
    syncQueue: overrides.syncQueueImpl ?? (() => Promise.resolve(queue)),
    rebuildFromServer: overrides.rebuildFromServer ?? (() => Promise.resolve()),
    requeueQuarantined: overrides.requeueQuarantined ?? (() => Promise.resolve()),
    clearCompletedSyncQueue: overrides.clearCompletedSyncQueue ?? (() => Promise.resolve()),
    subscribe: () => () => {},
    getNode: (id: string) => overrides.nodes?.[id],
    getDisplayName: (id: string) => overrides.nodes?.[id]?.name ?? `Node ${id}`,
    updateObject: overrides.updateObject ?? (() => Promise.resolve()),
    ...(overrides.storageHealth !== undefined
      ? { storageHealth: () => overrides.storageHealth }
      : {}),
  } as unknown as AnyClient;
}

describe("SyncDetailsModal", () => {
  it("shows the status snapshot and backlog in plain language", async () => {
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
    expect(await screen.findByText("Queue is empty")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /Conflicts/ })).toBeNull();
    // No Mode row when the client never reported a probe (in-process
    // fallback, or the probe push has not landed yet).
    expect(screen.queryByText("Mode")).toBeNull();
  });

  it("the Quarantine tab lists terminal rows with their error and offers the Retry-all gesture",
    async () => {
      const quarantined: SyncQueueItem = {
        ...makeQueueItem({}),
        id: "env-quarantined-1",
        state: "quarantined",
        opType: "property.set",
        verb: "set property",
        detail: 'Status → "Done"',
        attempts: 5,
        lastError: "relay rejected the envelope (409 conflict)",
      };
      const requeueQuarantined = vi.fn(() => Promise.resolve());
      render(
        <SyncDetailsModal
          client={makeClient({
            queue: [quarantined],
            requeueQuarantined,
          })}
          snapshot={SNAPSHOT}
          isOpen
          onClose={() => {}}
        />,
      );
      // The queue loads asynchronously after open — wait for the row first.
      await screen.findByText(/relay rejected the envelope/);
      // The tab is permanent (quarantine persists across sessions) and warns
      // with the count badge.
      const tab = screen.getByRole("tab", { name: /Quarantine/ });
      expect(tab).toBeTruthy();
      expect(tab.textContent).toContain("1");
      // The panel mounts on selection — open the tab, then Retry all
      // requeues + pushes through the engine seam.
      fireEvent.click(tab);
      fireEvent.click(screen.getByRole("button", { name: "Retry all" }));
      expect(requeueQuarantined).toHaveBeenCalledTimes(1);
    });

  it("the Quarantine tab's empty state is honest when nothing is held", () => {
    render(
      <SyncDetailsModal client={makeClient()} snapshot={SNAPSHOT} isOpen onClose={() => {}} />,
    );
    expect(screen.getByRole("tab", { name: /Quarantine/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry all" })).toBeNull();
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

  it("never claims Queue is empty while the first queue read is still in flight with a live backlog", async () => {
    let release!: (items: SyncQueueItem[]) => void;
    const syncQueueImpl = vi.fn(
      () =>
        new Promise<SyncQueueItem[]>((resolve) => {
          release = resolve;
        }),
    );
    render(
      <SyncDetailsModal
        client={makeClient({ syncQueueImpl })}
        snapshot={{ ...SNAPSHOT, pending: 35 }}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Loading queue…")).toBeTruthy();
    expect(screen.queryByText("Queue is empty")).toBeNull();
    release([makeQueueItem({ id: "e1", nodeId: "n1", state: "pending" })]);
    expect(await screen.findByText("Node n1")).toBeTruthy();
  });

  it("surfaces a failed queue read with a retry gesture instead of a false empty state", async () => {
    let attempts = 0;
    const syncQueueImpl = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("worker busy");
      return [];
    });
    render(
      <SyncDetailsModal
        client={makeClient({ syncQueueImpl })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Queue couldn't load")).toBeTruthy();
    expect(screen.getByText("worker busy")).toBeTruthy();
    expect(screen.queryByText("Queue is empty")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Queue is empty")).toBeTruthy();
    expect(attempts).toBeGreaterThanOrEqual(2);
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

  it("a block whose only content is a node link headlines the mentioned target's name, not Untitled", async () => {
    const queue: SyncQueueItem[] = [
      makeQueueItem({
        id: "e1",
        direction: "in",
        state: "done",
        result: "applied",
        verb: "set property",
        detail: 'Library catalog → "SciELO"',
        nodeId: "link-block",
      }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({
          queue,
          nodes: {
            "link-block": {
              id: "link-block",
              isClass: false,
              name: "",
              contentAst: [{ type: "mention", targetNodeId: "scielo-page" } as const],
              classIds: [],
              parentId: "p1",
            },
            "scielo-page": {
              id: "scielo-page",
              isClass: false,
              name: "SciELO Brazil",
              contentAst: [{ type: "text", text: "SciELO Brazil" } as const],
            },
          },
        })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("SciELO Brazil")).toBeTruthy();
    expect(screen.queryByText("Untitled")).toBeNull();
  });

  it("renders a property change as before → after and expands the full change panel", async () => {
    const queue: SyncQueueItem[] = [
      makeQueueItem({
        id: "e1",
        nodeId: "n1",
        state: "done",
        result: "pushed",
        verb: "set property",
        detail: 'Status → "Done"',
        change: { label: "Status", before: "Pending", after: "Done", unchanged: false },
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
    expect(await screen.findByText("Status: “Pending” → “Done”")).toBeTruthy();
    expect(screen.queryByText("Previous")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show change details" }));
    expect(screen.getByText("Previous")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    expect(screen.getByText("New")).toBeTruthy();
    expect(screen.getByText("Done")).toBeTruthy();
  });

  it("marks an identical property rewrite as unchanged", async () => {
    const queue: SyncQueueItem[] = [
      makeQueueItem({
        id: "e1",
        nodeId: "n1",
        state: "done",
        result: "applied",
        direction: "in",
        verb: "set property",
        detail: 'Citekey → "blasi2014biofilmremovalfrom"',
        change: { label: "Citekey", before: "blasi2014biofilmremovalfrom", after: "blasi2014biofilmremovalfrom", unchanged: true },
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
    expect(await screen.findByText("Citekey → “blasi2014biofilmremovalfrom” (unchanged)")).toBeTruthy();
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

  it("renders live server-index rebuild progress (percent, op counts, elapsed) under the banner", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
        serverReadiness={{
          ready: false,
          pending: 0,
          diverged: false,
          phase: "replaying",
          appliedSeq: 5_000,
          targetSeq: 20_000,
          startedAt: Date.now() - 65_000,
        }}
        serverRebuild={{ rebuilding: true, run: () => Promise.resolve() }}
      />,
    );
    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("5000");
    expect(bar.getAttribute("aria-valuemax")).toBe("20000");
    expect(
      screen.getByText(
        `Rebuilding server index · 25% · ${(5_000).toLocaleString()} of ${(20_000).toLocaleString()} ops`,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/1 min 5 s elapsed/)).toBeTruthy();
    expect(document.querySelector(".sync-details__readiness-banner .banner__progress-fill")).not.toBeNull();
  });

  it("names the search/stats indexing pass while the server finishes its bulk tail", () => {
    render(
      <SyncDetailsModal
        client={makeClient()}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
        serverReadiness={{
          ready: false,
          pending: 0,
          diverged: false,
          phase: "indexing",
          appliedSeq: 20_000,
          targetSeq: 20_000,
          startedAt: Date.now() - 10_000,
        }}
        serverRebuild={{ rebuilding: true, run: () => Promise.resolve() }}
      />,
    );
    expect(screen.getByText("Rebuilding server index · Building search and stats index…")).toBeTruthy();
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

describe("SyncDetailsModal — queue informativeness", () => {
  // The motivating screenshot: 19 rows all reading "Task / set class
  // property · just now · N attempts". Every pin below names a concrete way
  // that state must read instead.
  const STORM_DETAIL = 'pinned “Location” on «Meeting»';

  function stormRow(id: string, overrides: Partial<SyncQueueItem> = {}): SyncQueueItem {
    return makeQueueItem({
      id,
      nodeId: "n1",
      opType: "class.property.set",
      verb: "set class property",
      detail: STORM_DETAIL,
      state: "in_flight",
      ...overrides,
    });
  }

  it("identical active rows collapse into one group row with a count and an expand chevron", async () => {
    const queue = [stormRow("e1"), stormRow("e2")];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // One row, naming the count — not two identical rows.
    expect(await screen.findByText("Update «Node n1» class properties")).toBeTruthy();
    expect(screen.getByText(STORM_DETAIL)).toBeTruthy();
    expect(screen.getByText("× 2")).toBeTruthy();
    expect(screen.getAllByTitle("Outgoing (this device → relay)")).toHaveLength(1);
    // Expand: the members list under the header.
    fireEvent.click(screen.getByRole("button", { name: "Show 2 individual ops" }));
    const hide = screen.getByRole("button", { name: "Hide individual ops" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    // Header age + both member ages.
    expect(screen.getAllByText("just now")).toHaveLength(3);
  });

  it("expanded group members and failed rows offer Copy op id, reporting copied and failed clipboard outcomes", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      const queue = [
        stormRow("e1"),
        stormRow("e2"),
        stormRow("e3", { state: "failed", attempts: 3, lastError: "relay unreachable", nextRetryAt: Date.now() + 60_000 }),
      ];
      render(
        <SyncDetailsModal
          client={makeClient({ queue })}
          snapshot={SNAPSHOT}
          isOpen
          onClose={() => {}}
        />,
      );
      // The failed row exposes Copy op id immediately; the collapsed group header does not.
      const failedCopy = await screen.findByRole("button", { name: "Copy op id" });
      expect(screen.getAllByRole("button", { name: "Copy op id" })).toHaveLength(1);
      fireEvent.click(failedCopy);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("e3"));
      expect(await screen.findByRole("button", { name: "Op id copied" })).toBeTruthy();

      // Expanding the storm exposes one Copy op id per member row.
      fireEvent.click(screen.getByRole("button", { name: "Show 2 individual ops" }));
      const memberCopies = screen.getAllByRole("button", { name: "Copy op id" });
      expect(memberCopies).toHaveLength(2);
      writeText.mockRejectedValueOnce(new Error("clipboard denied"));
      fireEvent.click(memberCopies[1]!);
      await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("e2"));
      expect(await screen.findByRole("button", { name: "Copy failed" })).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        value: originalClipboard,
        configurable: true,
      });
    }
  });

  it("class-schema rows headline the action + class instead of repeating the bare class name", async () => {
    const classNode = {
      id: "cls-task",
      isClass: true,
      name: "Task",
      contentAst: [{ type: "text", text: "Task" } as const],
      classIds: [],
      parentId: null,
    };
    const bindingDetail = 'bound “Location” on «Task»';
    const queue = [
      makeQueueItem({ id: "c1", nodeId: "cls-task", opType: "class.property.set", verb: "set class property", detail: bindingDetail, state: "in_flight", attempts: 10 }),
      makeQueueItem({ id: "c2", nodeId: "cls-task", opType: "class.property.set", verb: "set class property", detail: bindingDetail, state: "in_flight", attempts: 10 }),
      makeQueueItem({ id: "c3", nodeId: "cls-task", opType: "class.create", verb: "create class", state: "done", result: "pushed" }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue, nodes: { "cls-task": classNode } })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Update «Task» class properties")).toBeTruthy();
    expect(screen.getByText("× 2")).toBeTruthy();
    expect(screen.getByText("Create class «Task»")).toBeTruthy();
    expect(screen.queryByText("Task")).toBeNull();
    expect(screen.queryByText(/set class property ·/)).toBeNull();
    expect(screen.queryByText(/create class ·/)).toBeNull();
    const activeRow = screen.getByText("Update «Task» class properties").closest("li");
    expect(activeRow?.textContent).toContain("bound “Location” on «Task» · just now · 10 attempts");
  });

  it("the tab badge counts items, not groups", async () => {
    const queue = [stormRow("e1"), stormRow("e2"), stormRow("e3")];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /Queue/ }).textContent).toContain("3"),
    );
    expect(screen.getByText("× 3")).toBeTruthy();
  });

  it("rows in different states never group", async () => {
    const queue = [stormRow("e1"), stormRow("e2", { state: "pending" })];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Pushing…")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    expect(screen.queryByText("× 2")).toBeNull();
  });

  it("an error shared by 2+ active rows hoists into one panel; a one-off stays inline", async () => {
    const shared = [
      stormRow("e1", { state: "failed", lastError: "relay unreachable" }),
      stormRow("e2", { state: "failed", lastError: "relay unreachable" }),
    ];
    const { unmount } = render(
      <SyncDetailsModal
        client={makeClient({ queue: shared })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // One naming, with the count — the row itself stops repeating the error.
    expect(
      await screen.findByText(/2 queued ops hit the same error: relay unreachable/),
    ).toBeTruthy();
    expect(screen.getAllByText(/relay unreachable/)).toHaveLength(1);
    unmount();
    // A single failing row keeps its error inline; no panel appears.
    render(
      <SyncDetailsModal
        client={makeClient({ queue: [stormRow("e1", { state: "failed", lastError: "relay unreachable" })] })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("relay unreachable")).toBeTruthy();
    expect(screen.queryByText(/queued ops hit the same error/)).toBeNull();
  });

  it("the attempt counter turns warning past the retry floor, and stays muted below it", async () => {
    const queue = [
      stormRow("e1", { attempts: 2 }),
      makeQueueItem({ id: "e2", nodeId: "n2", attempts: 3, detail: null }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // 2 attempts: healthy green-chip company. 3 attempts: warning ink —
    // a repeatedly-failing op must not look like a working one.
    expect(await screen.findByText("2 attempts")).toBeTruthy();
    expect(document.querySelector(".sync-details-queue-attempts--warning")?.textContent).toBe("3 attempts");
  });

  it("merges active and done rows into one continuous newest-first list with status pills", async () => {
    const queue = [
      makeQueueItem({ id: "e1", nodeId: "n1", state: "pending", at: 1_000 }),
      makeQueueItem({ id: "e2", nodeId: "n2", state: "done", result: "pushed", at: 3_000 }),
      makeQueueItem({ id: "e3", nodeId: "n3", state: "in_flight", at: 2_000 }),
      makeQueueItem({ id: "e4", nodeId: "n4", direction: "in", state: "done", result: "applied", at: 4_000 }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Node n4")).toBeTruthy();
    expect(screen.queryByText("Waiting to send")).toBeNull();
    expect(screen.queryByText("Recent activity")).toBeNull();
    const lists = document.querySelectorAll("ul.sync-details-queue");
    expect(lists).toHaveLength(1);
    const rows = [...lists[0]!.querySelectorAll(":scope > li")];
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Node n4"),
      expect.stringContaining("Node n2"),
      expect.stringContaining("Node n3"),
      expect.stringContaining("Node n1"),
    ]);
    expect(rows.map((row) => row.querySelector(".badge")?.textContent)).toEqual([
      "Applied",
      "Pushed",
      "Pushing…",
      "Pending",
    ]);
  });

  it("Hide completed toggles done rows off and on while keeping active rows", async () => {
    const queue = [
      makeQueueItem({ id: "e1", nodeId: "n1", state: "pending", at: 2_000 }),
      makeQueueItem({ id: "e2", nodeId: "n2", state: "done", result: "pushed", at: 1_000 }),
    ];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    const toggle = await screen.findByRole("button", { name: "Hide completed" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Node n2")).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("Node n2")).toBeNull();
    expect(screen.getByText("Node n1")).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Node n2")).toBeTruthy();
  });

  it("hiding the last completed rows shows an honest empty state instead of a blank list", async () => {
    const queue = [makeQueueItem({ id: "e1", nodeId: "n1", state: "done", result: "pushed" })];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Hide completed" }));
    expect(screen.getByText("Completed ops are hidden")).toBeTruthy();
    expect(screen.queryByText("Node n1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show completed" }));
    expect(await screen.findByText("Node n1")).toBeTruthy();
  });

  it("Clear completed drops the session's done rows, keeps active rows, and disables at zero", async () => {
    let cleared = false;
    const clearCompletedSyncQueue = vi.fn(async () => {
      cleared = true;
    });
    const syncQueueImpl = vi.fn(async () =>
      cleared
        ? [makeQueueItem({ id: "e1", nodeId: "n1", state: "pending" })]
        : [
            makeQueueItem({ id: "e1", nodeId: "n1", state: "pending" }),
            makeQueueItem({ id: "e2", nodeId: "n2", state: "done", result: "applied" }),
          ],
    );
    render(
      <SyncDetailsModal
        client={makeClient({ syncQueueImpl, clearCompletedSyncQueue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Node n2")).toBeTruthy();
    const clearButton = screen.getByRole("button", { name: "Clear completed" });
    expect(clearButton.hasAttribute("disabled")).toBe(false);
    fireEvent.click(clearButton);
    await waitFor(() => expect(clearCompletedSyncQueue).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Node n1")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Node n2")).toBeNull());
    expect(screen.getByRole("button", { name: "Clear completed" }).hasAttribute("disabled")).toBe(true);
  });

  it("a failed clear-completed call surfaces the error instead of dropping rows locally", async () => {
    const clearCompletedSyncQueue = vi.fn(() => Promise.reject(new Error("worker unavailable")));
    const queue = [makeQueueItem({ id: "e1", nodeId: "n1", state: "done", result: "pushed" })];
    render(
      <SyncDetailsModal
        client={makeClient({ queue, clearCompletedSyncQueue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Clear completed" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "worker unavailable");
    expect(screen.getByText("Node n1")).toBeTruthy();
  });

  it("the hover-reveal arrow opens the node and closes the modal", async () => {
    const queue = [stormRow("e1")];
    const onOpenNode = vi.fn();
    const onClose = vi.fn();
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={onClose}
        onOpenNode={onOpenNode}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Open Update «Node n1» class properties" }),
    );
    expect(onOpenNode).toHaveBeenCalledWith("n1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("no open arrow without the prop or a node id", async () => {
    const queue = [stormRow("e1"), makeQueueItem({ id: "e2", nodeId: null })];
    render(
      <SyncDetailsModal
        client={makeClient({ queue })}
        snapshot={SNAPSHOT}
        isOpen
        onClose={() => {}}
      />,
    );
    // The node-less row never offers navigation; with no onOpenNode prop no
    // row does.
    expect(await screen.findByText("create")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Open / })).toBeNull();
  });
});

describe("SyncDetailsModal — content_conflict recovery", () => {  const LOSING_AST = [{ type: "text", text: "the losing draft" }];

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
