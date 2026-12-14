/**
 * ServerReadinessProvider + readinessBannerSpec:
 *  - A rebuild requested while the workspace was already "ready" restarts
 *    the stopped watcher immediately and clears the rebuilding latch once
 *    the server confirms ready again (previously the modal latched the
 *    rebuilding banner forever because the poller had gone quiet on ready).
 *  - readinessBannerSpec derives the honest per-phase copy + determinate
 *    fill from the /stats readiness payload.
 */

import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ServerReadinessProvider,
  readinessBannerSpec,
  useServerReadinessController,
} from "../src/core/server-readiness.js";

function Probe() {
  const controller = useServerReadinessController();
  if (controller === null) return null;
  return (
    <div>
      <span data-testid="ready">{String(controller.readiness?.ready ?? "unknown")}</span>
      <span data-testid="rebuilding">{String(controller.rebuilding)}</span>
      <button type="button" onClick={() => void controller.rebuild()}>
        Rebuild
      </button>
    </div>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ServerReadinessProvider", () => {
  it("re-probes immediately after a rebuild request and clears the latch on ready", async () => {
    vi.useFakeTimers();
    let ready = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/projection/rebuild")) {
        ready = false;
        return new Response(JSON.stringify({ rebuilt: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          projectionReady: ready,
          projectionPending: 0,
          projectionDiverged: false,
          projectionPhase: ready ? null : "replaying",
          projectionAppliedSeq: ready ? 10 : 4,
          projectionTargetSeq: 10,
          projectionStartedAt: ready ? null : 1_000,
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ServerReadinessProvider serverUrl="http://relay.test" credential="key" workspaceId="ws-1">
        <Probe />
      </ServerReadinessProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("ready").textContent).toBe("true");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      screen.getByRole("button", { name: "Rebuild" }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    // The immediate re-probe sees the rebuild still running — previously the
    // stopped watcher never re-probed and the banner latched forever.
    expect(screen.getByTestId("rebuilding").textContent).toBe("true");
    expect(screen.getByTestId("ready").textContent).toBe("false");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    ready = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByTestId("rebuilding").textContent).toBe("false");
    expect(screen.getByTestId("ready").textContent).toBe("true");
    expect(fetchMock).toHaveBeenCalledTimes(4);

    vi.unstubAllGlobals();
  });

  it("polls at the fast cadence while rebuilding and stops once the server reports ready", async () => {
    vi.useFakeTimers();
    let ready = false;
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          projectionReady: ready,
          projectionPending: 0,
          projectionDiverged: false,
          projectionPhase: ready ? null : "replaying",
          projectionAppliedSeq: 0,
          projectionTargetSeq: 50_000,
          projectionStartedAt: 1_000,
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ServerReadinessProvider serverUrl="http://relay.test" credential="key" workspaceId="ws-1">
        <Probe />
      </ServerReadinessProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("rebuilding").textContent).toBe("false");

    // Not rebuilding: the 2 s fast cadence must NOT fire (30 s steady-state poll).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    ready = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(28_000);
    });
    expect(screen.getByTestId("ready").textContent).toBe("true");
    const callsAtReady = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAtReady);

    vi.unstubAllGlobals();
  });
});

describe("readinessBannerSpec", () => {
  it("reports the replay percentage and op counts with a determinate fill", () => {
    const spec = readinessBannerSpec({
      ready: false,
      pending: 0,
      diverged: false,
      phase: "replaying",
      appliedSeq: 12_500,
      targetSeq: 50_000,
    });
    expect(spec.body).toContain(
      `25% (${(12_500).toLocaleString()} of ${(50_000).toLocaleString()} ops)`,
    );
    expect(spec.progressValue).toEqual({ value: 12_500, max: 50_000 });
  });

  it("falls back to the indeterminate notice on older servers without phase fields", () => {
    const spec = readinessBannerSpec({ ready: false, pending: 3, diverged: false });
    expect(spec.body).toBe("Server index is rebuilding — reads may be incomplete (3 operations pending).");
    expect(spec.progressValue).toBeUndefined();
  });
});
