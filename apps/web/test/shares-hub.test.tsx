/**
 * SharesHub — the Shares management hub behind the account popup's Shares
 * entry, over the unified digest-only API: lists the workspace's live shares
 * across kinds (node names resolved through the local projection), open /
 * revoke per row, the snapshot-exported and legacy-plaintext markers, the
 * honest empty state, and the load-failure retry. Links are NOT re-copyable
 * here — tokens are digest-only at rest, so the raw URL exists only at mint.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { SharesHub } from "../src/features/sharing/SharesHub.js";
import {
  fetchShareAudit,
  fetchUnifiedInbox,
  listUnifiedShares,
  purgeShareArtifact,
  revokeUnifiedShare,
  type UnifiedShareEntry,
} from "../src/features/sharing/shareApi.js";
import { resealLegacyShare } from "../src/features/sharing/sealShare.js";

vi.mock("../src/features/sharing/shareApi.js", () => ({
  listUnifiedShares: vi.fn(),
  purgeShareArtifact: vi.fn(),
  revokeUnifiedShare: vi.fn(),
  fetchUnifiedInbox: vi.fn(),
  fetchShareAudit: vi.fn(),
}));

vi.mock("../src/features/sharing/sealShare.js", () => ({
  resealLegacyShare: vi.fn(),
}));

vi.mock("../src/features/modals/clipboard.js", () => ({
  copyToClipboard: vi.fn(() => Promise.resolve()),
}));

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

beforeEach(() => {
  vi.mocked(listUnifiedShares).mockReset();
  vi.mocked(revokeUnifiedShare).mockReset();
  vi.mocked(purgeShareArtifact).mockReset();
  vi.mocked(fetchUnifiedInbox).mockReset();
  vi.mocked(resealLegacyShare).mockReset();
  vi.mocked(fetchShareAudit).mockReset();
  vi.mocked(fetchShareAudit).mockResolvedValue({ events: [] });
  // No inbox rows unless a test opts in — full peers see no section.
  vi.mocked(fetchUnifiedInbox).mockResolvedValue({ grants: [], confidential: [] });
});

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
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

function share(partial: Partial<UnifiedShareEntry> & { id: string; nodeId: string }): UnifiedShareEntry {
  return {
    kind: "link",
    workspaceId: WS,
    capability: "read",
    subjectUserId: null,
    subjectEmail: null,
    displayName: null,
    createdBy: null,
    createdAt: 1_800_000_000_000,
    expiresAt: null,
    revokedAt: null,
    hasArtifact: true,
    sealedAt: 1_800_000_000_000,
    replacesId: null,
    ...partial,
  };
}

describe("SharesHub", () => {
  it("lists live shares with resolved node names; revoked shares are filtered out", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    const beta = await client.createObject({ isEmbedded: false, name: "Beta" });
    vi.mocked(listUnifiedShares).mockResolvedValue({
      shares: [
        share({ id: "s1", nodeId: alpha, accessCount: 1, maxAccesses: 3, sourceRevision: 7 }),
        share({ id: "s2", nodeId: beta, revokedAt: 1_800_100_000_000 }),
      ],
    });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    expect(await screen.findByText("Alpha")).not.toBeNull();
    expect(screen.queryByText("Beta")).toBeNull();
    // The live share count rides the Shares tab.
    expect(within(screen.getByRole("tab", { name: /Shares/ })).getByText("1")).not.toBeNull();
    // The snapshot export time is visible (the artifact's coverage label).
    expect(screen.getByText(/Snapshot exported/)).not.toBeNull();
    expect(screen.getByText(/1\/3 views/)).not.toBeNull();
    expect(screen.getByText(/revision 7/)).not.toBeNull();
  });

  it("marks links without a sealed artifact honestly", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    vi.mocked(listUnifiedShares).mockResolvedValue({
      shares: [share({ id: "s1", nodeId: alpha, hasArtifact: false, sealedAt: null })],
    });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    expect(await screen.findByText(/No sealed artifact \(404s\)/)).not.toBeNull();
    expect(screen.queryByText(/Snapshot exported/)).toBeNull();
  });

  it("Re-publish sealed rotates an unsealed link and shows the replacement URL once", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    const plaintext = share({ id: "s1", nodeId: alpha, hasArtifact: false, sealedAt: null });
    const replacement = share({ id: "s2", nodeId: alpha, replacesId: "s1" });
    vi.mocked(listUnifiedShares)
      .mockResolvedValueOnce({ shares: [plaintext] })
      .mockResolvedValue({ shares: [replacement] });
    vi.mocked(resealLegacyShare).mockResolvedValue({
      url: "http://server/s/newtoken#key",
      replacementId: "s2",
    });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "Re-publish sealed" }));
    expect(vi.mocked(resealLegacyShare)).toHaveBeenCalledWith(expect.anything(), "http://server", "tok", alpha, "s1");
    // The replacement row shows the full #key URL once, with Copy.
    expect(await screen.findByText("http://server/s/newtoken#key")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Copy" })).not.toBeNull();
    // The predecessor's unsealed marker is gone (the list refreshed).
    expect(screen.queryByText(/No sealed artifact/)).toBeNull();
  });

  it("revoke confirms inline, then calls the unified API by id and refreshes", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [share({ id: "s1", nodeId: alpha })] });
    vi.mocked(revokeUnifiedShare).mockResolvedValue({ ok: true });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    // Inline confirm: the danger aria-label names the consequence.
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke now — anyone holding the link or grant loses access immediately" }),
    );
    expect(vi.mocked(revokeUnifiedShare)).toHaveBeenCalledWith("http://server", "tok", "s1");
    await act(async () => {});
    expect(vi.mocked(listUnifiedShares).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("Delete copy purges ciphertext through the artifact endpoint and refreshes", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [share({ id: "s1", nodeId: alpha })] });
    vi.mocked(purgeShareArtifact).mockResolvedValue(undefined);
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "Delete copy" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete the shared copy now — the audit history is kept" }));
    expect(vi.mocked(purgeShareArtifact)).toHaveBeenCalledWith("http://server", "tok", "s1");
    await act(async () => {});
    expect(vi.mocked(listUnifiedShares).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("Open rides the node id through the host callback", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [share({ id: "s1", nodeId: alpha })] });
    const onOpenNode = vi.fn();
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={onOpenNode} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open" }));
    expect(onOpenNode).toHaveBeenCalledWith(alpha);
  });

  it("renders the honest empty state and the failure retry", async () => {
    const client = await seedClient();
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [] });
    const { unmount } = render(
      <SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />,
    );
    expect(await screen.findByText("No shares yet")).not.toBeNull();
    unmount();

    vi.mocked(listUnifiedShares).mockRejectedValue(new Error("relay unreachable"));
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);
    expect(await screen.findByText("Failed to load shares")).not.toBeNull();
    expect(screen.getByText("relay unreachable")).not.toBeNull();

    // Try again re-runs the load.
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No shares yet")).not.toBeNull();
  });

  it("a member without share-management rights gets guidance instead of a failure retry", async () => {
    const client = await seedClient();
    vi.mocked(listUnifiedShares).mockRejectedValue(new Error("managing shares is owner/admin only"));
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    expect(await screen.findByText("Shares are managed by workspace owners")).not.toBeNull();
    expect(screen.getByText(/Ask an owner or admin to manage share links/)).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Failed to load shares")).toBeNull();
  });
});

describe("SharesHub — the Shares Inbox (per-node grants)", () => {
  it("renders a Shared-with-me section with role and granter when the inbox has grants", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Proyecto" });
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [] });
    vi.mocked(fetchUnifiedInbox).mockResolvedValue({
      grants: [
        {
          id: "g1",
          nodeId: alpha,
          workspaceId: WS,
          granteeUserId: "u-me",
          granteeEmail: null,
          role: "edit",
          createdBy: "u-owner",
          createdAt: 1_800_000_000_000,
          grantedByEmail: "owner@example.com",
          grantedByDisplayName: null,
          workspaceRole: "member",
        },
      ],
      confidential: [],
    });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    expect(await screen.findByText("Shared with me")).not.toBeNull();
    expect(screen.getByText("Proyecto")).not.toBeNull();
    expect(screen.getByText(/Can edit/)).not.toBeNull();
    expect(screen.getByText(/Shared by owner@example\.com/)).not.toBeNull();
  });

  it("renders no inbox section for a full peer (empty inbox)", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "Alpha" });
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [] });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);
    await act(async () => {});
    expect(screen.queryByText("Shared with me")).toBeNull();
  });
});

describe("SharesHub — the Activity tab", () => {
  it("loads activity only when selected and lists events without secrets or content", async () => {
    const client = await seedClient();
    const alpha = await client.createObject({ isEmbedded: false, name: "Alpha" });
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [share({ id: "s1", nodeId: alpha })] });
    vi.mocked(fetchShareAudit).mockResolvedValue({
      events: [
        { id: "e2", shareId: "s1", kind: "link", event: "access_denied", actorId: null, at: 1_800_000_100_000, outcome: "denied" },
        { id: "e1", shareId: "s1", kind: "link", event: "mint", actorId: "u-owner", at: 1_800_000_000_000, outcome: "ok" },
      ],
    });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    expect(await screen.findByText("Alpha")).not.toBeNull();
    expect(vi.mocked(fetchShareAudit)).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
    expect(vi.mocked(fetchShareAudit)).toHaveBeenCalledWith("http://server", "tok", { limit: 100 });
    expect(await screen.findByText("Link access denied")).not.toBeNull();
    expect(screen.getByText("Link created")).not.toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /Shares/ }));
    expect(screen.queryByText("Link created")).toBeNull();
  });

  it("gives an empty audit its own tab state instead of a stranded footer", async () => {
    const client = await seedClient();
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [] });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    expect(await screen.findByText("No shares yet")).not.toBeNull();
    expect(screen.queryByText("No activity yet")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
    expect(await screen.findByText("No activity yet")).not.toBeNull();
    expect(screen.getByText("Share creation, access, and revocation events appear here.")).not.toBeNull();
    expect(screen.queryByText("No shares yet")).toBeNull();
  });

  it("keeps an audit failure inside Activity and retries the audit request", async () => {
    const client = await seedClient();
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [] });
    vi.mocked(fetchShareAudit).mockRejectedValueOnce(new Error("audit unavailable"));
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    fireEvent.click(await screen.findByRole("tab", { name: "Activity" }));
    expect(await screen.findByText("Failed to load activity")).not.toBeNull();
    expect(screen.getByText("audit unavailable")).not.toBeNull();

    vi.mocked(fetchShareAudit).mockResolvedValue({ events: [] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No activity yet")).not.toBeNull();
    expect(vi.mocked(fetchShareAudit)).toHaveBeenCalledTimes(2);
  });
});

describe("SharesHub — the confidential inbox (password-sealed reads)", () => {
  it("lists a confidential share with its lock + password-required copy; opening prompts for the password", async () => {
    const client = await seedClient();
    vi.mocked(listUnifiedShares).mockResolvedValue({ shares: [] });
    vi.mocked(fetchUnifiedInbox).mockResolvedValue({
      grants: [],
      confidential: [
        {
          id: "cs1",
          workspaceId: WS,
          nodeId: "00000000-0000-0000-0000-000000000000",
          displayName: "Proyecto secreto",
          grantedByEmail: "owner@example.com",
          grantedByDisplayName: null,
          createdAt: 1_800_000_000_000,
        },
      ],
    });
    render(<SharesHub client={client} serverUrl="http://server" credential="tok" onOpenNode={() => {}} />);

    expect(await screen.findByText("Shared with me")).not.toBeNull();
    expect(screen.getByText("Proyecto secreto")).not.toBeNull();
    expect(screen.getByText(/password required/)).not.toBeNull();
    // Opening rides the view modal's password prompt.
    fireEvent.click(screen.getByRole("button", { name: /Open/ }));
    expect(await screen.findByLabelText("Confidential share password")).not.toBeNull();
  });
});
