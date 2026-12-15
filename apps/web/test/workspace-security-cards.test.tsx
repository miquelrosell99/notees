import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  b64uEncode,
  createKdfRecord,
  generateKeyDistributionKeypair,
  generateMasterKey,
  generateWorkspaceKey,
  openSealedKey,
  wrapWorkspaceKey,
} from "@notees/protocol";

import type { AccountUser } from "../src/core/auth-api.js";
import { clearCryptoCustody, deriveMasterKey, readWorkspaceKeyring } from "../src/core/crypto-custody.js";
import type { AnyClient } from "../src/ui/app/clients.js";
import {
  EnvelopePaddingCard,
  WorkspaceKeyringCard,
  WorkspaceMembersCard,
} from "../src/features/settings/WorkspaceSecurityCards.js";

const SERVER = "https://notees.example.com";
const TOKEN = "session-token";
const WS = "0192a000-0000-7000-8000-000000000001";
const USER: AccountUser = {
  id: "u-self",
  email: "me@example.com",
  displayName: "Me",
  name: null,
  surnames: null,
  avatarUrl: null,
  isAdmin: false,
};

beforeAll(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  clearCryptoCustody();
});

function fakeClient(overrides: Partial<Record<string, unknown>> = {}): AnyClient {
  return {
    getWorkspaceId: () => WS,
    updateWorkspaceKeyring: vi.fn(async () => {}),
    markWorkspaceKeyRotated: vi.fn(async () => {}),
    sync: vi.fn(async () => {}),
    ...overrides,
  } as unknown as AnyClient;
}

async function unlockMaster() {
  const master = await generateMasterKey();
  const kdf = await createKdfRecord(master, "password-123");
  const handle = await deriveMasterKey("password-123", kdf);
  return { master, handle };
}

describe("Workspace Security cards", () => {
  it("rotates the workspace key, swaps the client keyring, authors the marker, and syncs", async () => {
    const { master } = await unlockMaster();
    const k0 = await generateWorkspaceKey();
    let activeEpoch = 0;
    let rotatedWrap = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/workspaces/${WS}/members`) && method === "GET") {
          return Response.json({
            activeEpoch,
            members: [
              { userId: "u-self", email: "me@example.com", displayName: "Me", role: "owner", keyPublic: null, hasKey: true },
            ],
          });
        }
        if (url.endsWith(`/api/workspaces/${WS}/keys/rotate`) && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { keys: Array<{ userId: string; wrappedKey: string }> };
          rotatedWrap = body.keys[0]!.wrappedKey;
          activeEpoch = 1;
          return Response.json({ activeEpoch: 1, removedUserId: null });
        }
        if (url.endsWith("/api/auth/me/keys")) {
          const pair = await generateKeyDistributionKeypair();
          return Response.json({
            publicKey: b64uEncode(pair.publicKey),
            wrappedPrivateKey: await wrapWorkspaceKey(master, await crypto.subtle.importKey(
              "raw",
              pair.privateKey as BufferSource,
              { name: "AES-GCM", length: 256 },
              true,
              ["encrypt", "decrypt"],
            )),
          });
        }
        if (url.endsWith(`/api/workspaces/${WS}/keys`) && method === "GET") {
          return Response.json({
            activeEpoch,
            keys: [
              { epoch: 0, wrappedKey: await wrapWorkspaceKey(master, k0) },
              ...(activeEpoch > 0 ? [{ epoch: 1, wrappedKey: rotatedWrap }] : []),
            ],
          });
        }
        if (url.endsWith(`/api/relay/v2/snapshot?workspaceId=${WS}`)) {
          return Response.json({ snapshotId: "s1", hasSnapshot: true, restoreEpoch: 0, upToSeq: 10, keyEpoch: 0, sealed: true });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    const client = fakeClient();
    render(<WorkspaceKeyringCard serverUrl={SERVER} token={TOKEN} user={USER} client={client} isOffline={false} />);

    const button = await screen.findByRole("button", { name: "Rotate workspace key" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);

    await waitFor(() => expect(client.markWorkspaceKeyRotated).toHaveBeenCalledWith(1, "manual"));
    expect(client.updateWorkspaceKeyring).toHaveBeenCalled();
    expect(client.sync).toHaveBeenCalled();
    expect(await screen.findByText(/Workspace key rotated to epoch 1/)).toBeInTheDocument();
  });

  it("invites a member by looking up their X25519 key and sealing every held epoch", async () => {
    const { master } = await unlockMaster();
    const peer = await generateKeyDistributionKeypair();
    const k0Bytes = new Uint8Array(32).fill(7);
    const k0Wrapped = await wrapWorkspaceKey(master, await crypto.subtle.importKey(
      "raw",
      k0Bytes as BufferSource,
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"],
    ));
    let inviteBody: { email: string; role: string; keys: Array<{ epoch: number; wrappedKey: string }> } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/workspaces/${WS}/members`) && method === "GET") {
          return Response.json({
            activeEpoch: 0,
            members: [
              { userId: "u-self", email: "me@example.com", displayName: "Me", role: "owner", keyPublic: null, hasKey: true },
            ],
          });
        }
        if (url.includes("/api/users/lookup?email=")) {
          return Response.json({
            id: "u-peer",
            email: "peer@example.com",
            displayName: "Peer",
            keyPublic: b64uEncode(peer.publicKey),
            self: false,
          });
        }
        if (url.endsWith("/api/auth/me/keys")) {
          const pair = await generateKeyDistributionKeypair();
          return Response.json({
            publicKey: b64uEncode(pair.publicKey),
            wrappedPrivateKey: await wrapWorkspaceKey(master, await crypto.subtle.importKey(
              "raw",
              pair.privateKey as BufferSource,
              { name: "AES-GCM", length: 256 },
              true,
              ["encrypt", "decrypt"],
            )),
          });
        }
        if (url.endsWith(`/api/workspaces/${WS}/keys`)) {
          return Response.json({ activeEpoch: 0, keys: [{ epoch: 0, wrappedKey: k0Wrapped }] });
        }
        if (url.endsWith(`/api/workspaces/${WS}/members`) && method === "POST") {
          inviteBody = JSON.parse(String(init?.body)) as typeof inviteBody;
          return Response.json({ ok: true, userId: "u-peer", role: "owner" }, { status: 201 });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    render(<WorkspaceMembersCard serverUrl={SERVER} token={TOKEN} user={USER} client={fakeClient()} isOffline={false} />);
    fireEvent.change(await screen.findByLabelText("Invite by email"), {
      target: { value: "peer@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Invite & seal keys" }));

    await waitFor(() => expect(inviteBody).not.toBeNull());
    expect(inviteBody!.email).toBe("peer@example.com");
    expect(inviteBody!.keys).toHaveLength(1);
    const opened = await openSealedKey(peer.privateKey, inviteBody!.keys[0]!.wrappedKey);
    expect(opened).toEqual(k0Bytes);
  });

  it("applies size-bucket padding to the live client keyring", async () => {
    const { master, handle } = await unlockMaster();
    const k0 = await generateWorkspaceKey();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/auth/me/keys")) {
          const pair = await generateKeyDistributionKeypair();
          return Response.json({
            publicKey: b64uEncode(pair.publicKey),
            wrappedPrivateKey: await wrapWorkspaceKey(master, await crypto.subtle.importKey(
              "raw",
              pair.privateKey as BufferSource,
              { name: "AES-GCM", length: 256 },
              true,
              ["encrypt", "decrypt"],
            )),
          });
        }
        if (url.endsWith(`/api/workspaces/${WS}/keys`)) {
          return Response.json({
            activeEpoch: 0,
            keys: [{ epoch: 0, wrappedKey: await wrapWorkspaceKey(master, k0) }],
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    await readWorkspaceKeyring(SERVER, TOKEN, WS, handle);

    const client = fakeClient();
    render(<EnvelopePaddingCard client={client} />);
    fireEvent.click(screen.getByRole("radio", { name: "1 KiB buckets" }));
    await waitFor(() =>
      expect(client.updateWorkspaceKeyring).toHaveBeenCalledWith(
        expect.objectContaining({ activeEpoch: 0, paddingBucket: 1024 }),
      ),
    );
    expect(JSON.parse(localStorage.getItem(`notees.settings.paddingBucket.${WS}`)!)).toBe(1024);
  });
});
