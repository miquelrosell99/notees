/**
 * KeyWorkspaceModal — the fail-loud open refusal for a plaintext workspace.
 *
 * A workspace whose key route answers 404 NEVER opens: the connect aborts
 * before any client exists (`PlaintextWorkspaceRefusedError`) and this modal
 * blocks like the UnlockWorkspaceModal — no dismiss into the workspace. Pins:
 *
 * Modal level:
 *  - the password-session arm names the workspace and the immutable-history
 *    ruling, with a Key action and a Back exit
 *  - an API-key session gets the directional copy and NO Key action (the
 *    unlock modal's keyless arm idiom)
 *  - a failed keying surfaces the error and keeps the modal open
 *
 * App level:
 *  - a plaintext workspace (key route 404) refuses the open: the ready shell
 *    never renders, the modal does, with exactly ONE key-route GET
 *  - a keyed workspace opens normally — no modal
 *  - "Key this workspace" PUTs the wrap, reconnects (the engine seals from
 *    here on), and leaves the KeyedNoticeBanner's honest copy
 *
 * Resolver level (the API-key plaintext arm):
 *  - an API-key session whose listing row reports encrypted: false resolves
 *    plaintext — the refusal, not a keyless open
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  createKdfRecord,
  generateMasterKey,
  generateWorkspaceKey,
  unwrapMasterKeyWithBytes,
  wrapWorkspaceKey,
  type KdfRecord,
} from "@notees/protocol";

import { App } from "../src/ui/App.js";
import { KeyWorkspaceModal } from "../src/features/modals/KeyWorkspaceModal.js";
import { clearCryptoCustody } from "../src/core/crypto-custody.js";
import { resolveWorkspaceKey } from "../src/ui/app/store-connection.js";

// The in-process store boots sql.js under jsdom (process defined): point the
// ?url asset imports at the real files (unlock-flow / app-smoke pattern).
vi.mock("sql.js/dist/sql-wasm.wasm?url", () => ({
  default: `${process.cwd()}/node_modules/sql.js/dist/sql-wasm.wasm`,
}));
vi.mock("@sqlite.org/sqlite-wasm/sqlite3.wasm?url", () => ({
  default: `${process.cwd()}/node_modules/@sqlite.org/sqlite-wasm/sqlite3.wasm`,
}));

const SERVER = "https://notees.example.com";
const EMAIL = "admin@example.com";
const PASSWORD = "right-password-1";
const WS = "0192a000-0000-7000-8000-000000000001";

const KEYED_COPY = "New content is encrypted. Content written before keying is not.";

/** The account's kdf record, built once. */
let kdf: unknown;

beforeAll(async () => {
  const master = await generateMasterKey();
  kdf = await createKdfRecord(master, PASSWORD);
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  delete window.NOTEES_CONFIG;
  clearCryptoCustody();
});

describe("KeyWorkspaceModal (modal level)", () => {
  it("the password arm names the workspace and the immutable-history ruling, with Key + Back", () => {
    render(
      <KeyWorkspaceModal
        isOpen
        workspaceName="Field notes"
        onClose={() => {}}
        onKey={() => Promise.resolve()}
      />,
    );
    expect(screen.getByText("Encrypt this workspace")).toBeInTheDocument();
    expect(screen.getByText(/Field notes/)).toHaveTextContent("Field notes");
    expect(screen.getByText(/only opens encrypted workspaces/i)).toBeInTheDocument();
    expect(screen.getByText(/log is immutable/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Key this workspace" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
  });

  it("an API-key session gets the directional copy and NO Key action", () => {
    render(
      <KeyWorkspaceModal
        isOpen
        workspaceName="Field notes"
        apiKeySession
        onClose={() => {}}
        onKey={() => Promise.resolve()}
      />,
    );
    expect(screen.getByText(/signed in with an API key/i)).toBeInTheDocument();
    expect(screen.getByText(/email and password/i)).toBeInTheDocument();
    // The unlock modal's keyless idiom: no keying button exists at all.
    expect(screen.queryByRole("button", { name: "Key this workspace" })).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
  });

  it("a failed keying surfaces the error and keeps the modal open", async () => {
    render(
      <KeyWorkspaceModal
        isOpen
        workspaceName="Field notes"
        onClose={() => {}}
        onKey={() => Promise.reject(new Error("wrap upload failed (test)"))}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Key this workspace" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/wrap upload failed \(test\)/);
    // The refusal copy survives the failure.
    expect(screen.getByText(/only opens encrypted workspaces/i)).toBeInTheDocument();
  });

  it("keying enters the pending state (no double keying)", async () => {
    let resolveKey: (() => void) | null = null;
    render(
      <KeyWorkspaceModal
        isOpen
        workspaceName="Field notes"
        onClose={() => {}}
        onKey={() =>
          new Promise<void>((resolve) => {
            resolveKey = resolve;
          })
        }
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Key this workspace" }));
    expect(await screen.findByRole("button", { name: "Keying…" })).toBeDisabled();
    resolveKey!();
  });
});

/**
 * App-level harness: boot → initial setup → account (master key derived) →
 * workspace list → open. The key route starts keyless (404); the PUT the
 * keying action performs stores the wrap the later GETs answer with.
 */
function makeFetchMock(options: { workspaceEncrypted: boolean }) {
  const calls = { keyGet: 0, keyPut: 0, relayCalls: 0 };
  let storedWrappedKey: string | null = null;
  if (options.workspaceEncrypted) storedWrappedKey = "pending";

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/server-info")) {
      return Response.json({ setupRequired: true, version: "test", name: "notees-server" });
    }
    if (url.endsWith("/api/setup") && method === "POST") {
      return Response.json(
        {
          token: "session-token",
          expiresAt: Date.now() + 86_400_000,
          user: {
            id: "0192a000-0000-7000-8000-0000000000u1",
            email: EMAIL,
            displayName: null,
            name: null,
            surnames: null,
            avatarUrl: null,
            isAdmin: true,
          },
          kdf,
        },
        { status: 201 },
      );
    }
    if (url.endsWith("/api/workspaces") && !url.includes("/key") && method === "GET") {
      return Response.json({
        workspaces: [
          {
            id: WS,
            name: "Plain",
            role: "owner",
            createdAt: 1,
            envelopeCount: 0,
            latestSeq: 0,
            encrypted: options.workspaceEncrypted,
          },
        ],
      });
    }
    if ((url.endsWith("/api/auth/me/keys") || url.endsWith(`/api/workspaces/${WS}/keys`)) && method === "GET") {
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    }
    if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
      calls.keyGet += 1;
      if (storedWrappedKey === "pending") {
        // A pre-keyed workspace: the server already holds a wrap minted under
        // the account master at creation. Rebuild it under the SAME master
        // the session derives from the login kdf (a foreign master fails the
        // unwrap and the open refuses — fail loud).
        const { key } = await unwrapMasterKeyWithBytes(PASSWORD, kdf as KdfRecord);
        const workspaceKey = await generateWorkspaceKey();
        storedWrappedKey = await wrapWorkspaceKey(key, workspaceKey);
      }
      if (storedWrappedKey === null) {
        return Response.json({ error: { message: "no key" } }, { status: 404 });
      }
      return Response.json({ wrappedKey: storedWrappedKey });
    }
    if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "PUT") {
      calls.keyPut += 1;
      const body = JSON.parse(String(init!.body)) as { wrappedKey: string };
      storedWrappedKey = body.wrappedKey;
      return new Response(null, { status: 204 });
    }
    if (url.includes("/api/relay/v2/snapshot?")) {
      calls.relayCalls += 1;
      return Response.json({
        snapshotId: "",
        hlc: { physical: 0, logical: 0 },
        hasSnapshot: false,
        restoreEpoch: 0,
        upToSeq: null,
      });
    }
    if (url.endsWith("/api/relay/v2/catch-up")) {
      calls.relayCalls += 1;
      return Response.json({
        envelopes: [],
        nextAfterSeq: null,
        hasMore: false,
        restoreEpoch: 0,
        totalRemaining: 0,
      });
    }
    if (url.includes("/api/relay/v2/snapshot/data?")) {
      calls.relayCalls += 1;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/api/relay/v2/tickets")) {
      return Response.json({ ticket: "ticket" });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  return { fetchMock, calls };
}

async function bootAccountAndOpen() {
  const { fetchMock, calls } = makeFetchMock({ workspaceEncrypted: false });
  window.NOTEES_CONFIG = { serverUrl: SERVER };
  vi.stubGlobal("fetch", fetchMock);
  render(<App />);

  fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
    target: { value: SERVER },
  });
  fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  expect(await screen.findByLabelText(/^email$/i)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: EMAIL } });
  fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: PASSWORD } });
  fireEvent.change(screen.getByLabelText(/^confirm password$/i), { target: { value: PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: /create account/i }));
  expect(await screen.findByText("Your workspaces")).toBeInTheDocument();

  fireEvent.click(await screen.findByRole("button", { name: "Open Plain" }));
  return { fetchMock, calls };
}

describe("plaintext open refusal (App level)", () => {
  it("a plaintext workspace (key route 404) refuses the open: the modal blocks, the ready shell never renders", async () => {
    const { calls } = await bootAccountAndOpen();
    // The refusal modal takes over the connecting screen…
    expect(await screen.findByText("Encrypt this workspace")).toBeInTheDocument();
    // …and the workspace never opens: no ready shell, no plaintext client.
    expect(screen.queryByText("PLAIN")).toBeNull();
    // Positive knowledge only: the refusal did exactly ONE key-route GET.
    expect(calls.keyGet).toBe(1);
    expect(calls.keyPut).toBe(0);
  });

  it("a keyed workspace opens normally — no refusal modal", async () => {
    const { fetchMock } = makeFetchMock({ workspaceEncrypted: true });
    window.NOTEES_CONFIG = { serverUrl: SERVER };
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);

    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: SERVER },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(await screen.findByLabelText(/^email$/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText(/^password$/i), { target: { value: PASSWORD } });
    fireEvent.change(screen.getByLabelText(/^confirm password$/i), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: /create account/i }));
    expect(await screen.findByText("Your workspaces")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Open Plain" }));
    // The ready shell names the workspace; no refusal modal exists.
    expect(await screen.findByText("PLAIN")).toBeInTheDocument();
    expect(screen.queryByText("Encrypt this workspace")).toBeNull();
  });

  it("Back returns to the workspace selector without opening anything", async () => {
    await bootAccountAndOpen();
    expect(await screen.findByText("Encrypt this workspace")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Your workspaces")).toBeInTheDocument();
    expect(screen.queryByText("Encrypt this workspace")).toBeNull();
  });

  it("Key this workspace PUTs the wrap, reconnects, and leaves the honest post-keying notice", async () => {
    const { fetchMock, calls } = await bootAccountAndOpen();
    expect(await screen.findByText("Encrypt this workspace")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Key this workspace" }));

    // The deliberate keying: exactly one PUT carries the wrap…
    await waitFor(() => expect(calls.keyPut).toBe(1));
    const putCall = fetchMock.mock.calls.find((call) => {
      const init = call[1] as RequestInit | undefined;
      return String(call[0]).endsWith(`/api/workspaces/${WS}/key`) && init?.method === "PUT";
    });
    expect(putCall).toBeDefined();
    const putBody = JSON.parse(String((putCall![1] as RequestInit).body)) as { wrappedKey: string };
    expect(putBody.wrappedKey).toMatch(/^[A-Za-z0-9_-]+$/);

    // …then the reconnect re-opens the workspace (the engine seals from here
    // on) and the honest post-keying notice takes over.
    expect(await screen.findByText(KEYED_COPY)).toBeInTheDocument();
    expect(screen.queryByText("Encrypt this workspace")).toBeNull();
    expect(await screen.findByText("PLAIN")).toBeInTheDocument();

    // Dismissal clears the notice. The in-process store banner (jsdom has no
    // Worker/OPFS) renders its own "Dismiss" — scope to this banner.
    const dismiss = document.querySelector(
      ".keyed-notice-banner .banner__dismiss",
    );
    expect(dismiss).not.toBeNull();
    fireEvent.click(dismiss!);
    expect(screen.queryByText(KEYED_COPY)).toBeNull();
  });
});

describe("plaintext resolution with an API-key session (resolver level)", () => {
  it("a listing row reporting encrypted: false resolves plaintext — the refusal, not a keyless open", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/workspaces") && method === "GET") {
        return Response.json({
          workspaces: [
            {
              id: WS,
              name: "Plain",
              role: "owner",
              createdAt: 1,
              envelopeCount: 0,
              latestSeq: 0,
              encrypted: false,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    // No master key in memory — the API-key session shape.
    const resolution = await resolveWorkspaceKey(SERVER, "nk-key", WS, {
      isOffline: false,
      credentialType: "apikey",
      label: "Plain",
    });

    expect(resolution).toEqual({ key: undefined, locked: false, plaintext: true });
  });
});
