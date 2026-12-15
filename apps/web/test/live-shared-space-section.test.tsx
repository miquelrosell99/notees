import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { AnyClient } from "../src/ui/app/clients.js";
import { LiveSharedSpaceSection } from "../src/features/sharing/LiveSharedSpaceSection.js";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  resume: vi.fn(),
  revoke: vi.fn(),
  status: vi.fn(),
  list: vi.fn(),
  open: vi.fn(),
}));

vi.mock("../src/core/shared-space-runtime.js", () => ({
  createLiveSharedSpace: mocks.create,
  getSharedSpaceMirrorStatus: mocks.status,
  resumeSharedSpaceMirrors: mocks.resume,
  revokeSharedSpaceMirror: mocks.revoke,
}));
vi.mock("../src/features/sharing/sharedSpaceApi.js", () => ({
  listSharedSpaces: mocks.list,
}));
vi.mock("../src/core/open-workspace-request.js", () => ({
  requestOpenWorkspace: mocks.open,
}));
vi.mock("../src/ui/app/storage.js", () => ({
  getDeviceId: () => "test-device",
}));

const client = { getWorkspaceId: () => "source-workspace" } as AnyClient;
const space = {
  id: "space-1",
  sourceWorkspaceId: "source-workspace",
  rootNodeId: "root-1",
  sharedWorkspaceId: "target-workspace",
  ownerUserId: "owner-1",
  createdAt: 1,
  revokedAt: null,
};

function renderSection() {
  return render(
    <LiveSharedSpaceSection
      serverUrl="https://notees.test"
      credential="credential"
      rootNodeId="root-1"
      client={client}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("live shared-space management", () => {
  it("opens the target workspace and requires confirmation before revoking the mirror", async () => {
    mocks.list.mockResolvedValue([space]);
    mocks.status.mockReturnValue(null);
    mocks.resume.mockResolvedValue(undefined);
    mocks.revoke.mockResolvedValue(undefined);
    renderSection();

    expect(await screen.findByText("Not running")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open target" }));
    expect(mocks.open).toHaveBeenCalledWith({ workspaceId: "target-workspace", name: "Shared space" });

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(mocks.revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop mirroring and revoke now" }));
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith(
      client,
      "space-1",
      { serverUrl: "https://notees.test", credential: "credential" },
    ));
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it("creates a reader space by default through the keyed runtime", async () => {
    mocks.list.mockResolvedValue([]);
    mocks.resume.mockResolvedValue(undefined);
    mocks.create.mockResolvedValue(space);
    renderSection();

    await screen.findByText("No live shared spaces for this source workspace.");
    fireEvent.click(screen.getByRole("button", { name: "Create shared space" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(client, {
      serverUrl: "https://notees.test",
      credential: "credential",
      deviceId: "test-device",
      rootNodeId: "root-1",
      mode: "read",
    }));
  });
});
