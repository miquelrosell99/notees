/**
 * App smoke tests: the boot form shows the server URL field with Continue +
 * "Work offline" (no API key / workspace UUID prompts — accounts replaced
 * them), the server-info probe picks the setup vs login screen, and the
 * server URL is remembered.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { importWorkspaceKey } from "@notees/protocol";

import { clearCryptoCustody } from "../src/core/crypto-custody.js";
import { setWorkspaceKeyStoreForTests } from "../src/core/master-key-storage.js";
import { App } from "../src/ui/App.js";
import { navFromPath, pathForNav } from "../src/ui/app/routing.js";
import { TEST_WORKSPACE_KEY_BYTES } from "./seal.js";

// connect() boots the in-process sql.js store; emscripten takes its NODE
// loader under jsdom (process is defined) and fs-opens the wasm path that
// vite's `?url` import resolves to. Point the import at the real file so the
// client reaches the (stubbed) sync layer instead of aborting.
vi.mock("sql.js/dist/sql-wasm.wasm?url", () => ({
  default: `${process.cwd()}/node_modules/sql.js/dist/sql-wasm.wasm`,
}));

function seedWs1Custody(): void {
  setWorkspaceKeyStoreForTests({
    store: async () => {},
    load: async (workspaceId) =>
      workspaceId === "ws1" ? { key: await importWorkspaceKey(TEST_WORKSPACE_KEY_BYTES) } : null,
    delete: async () => {},
  });
}

afterEach(() => {
  clearCryptoCustody();
  setWorkspaceKeyStoreForTests(null);
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("App boot", () => {
  it("shows the server form with Continue and Work offline on first load", () => {
    render(<App />);
    expect(screen.getByRole("textbox", { name: /server url/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /work offline/i })).toBeInTheDocument();
    // No raw-credential prompts.
    expect(screen.queryByLabelText(/api key/i)).toBeNull();
    expect(screen.queryByLabelText(/workspace id/i)).toBeNull();
  });

  it("remembers a previously entered server URL", () => {
    localStorage.setItem("notees.serverUrl", "https://notees.example.com");
    render(<App />);
    expect(screen.getByRole("textbox", { name: /server url/i })).toHaveValue(
      "https://notees.example.com",
    );
  });

  it("server-info with setupRequired shows the initial-setup screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/server-info")) {
          return Response.json({ setupRequired: true, version: "test", name: "notees-server" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    render(<App />);
    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: "https://notees.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(await screen.findByText(/initial setup/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create account/i })).toBeInTheDocument();
  });

  it("server-info without setupRequired shows the login screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/server-info")) {
          return Response.json({ setupRequired: false, version: "test", name: "notees-server" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    render(<App />);
    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: "https://notees.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(await screen.findByRole("button", { name: /^sign in$/i })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /email/i })).toBeInTheDocument();
  });

  it("login screen hides the signup link when the server does not advertise it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/server-info")) {
          return Response.json({
            setupRequired: false,
            signupEnabled: false,
            version: "test",
            name: "notees-server",
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    render(<App />);
    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: "https://notees.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(await screen.findByRole("button", { name: /^sign in$/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^create one$/i })).toBeNull();
  });

  it("signupEnabled opens the signup screen from the login link and back again", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/server-info")) {
          return Response.json({
            setupRequired: false,
            signupEnabled: true,
            version: "test",
            name: "notees-server",
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    render(<App />);
    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: "https://notees.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(await screen.findByRole("button", { name: /^sign in$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^create one$/i }));
    expect(await screen.findByText(/create an account on this server/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/confirm password/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^create account$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /back to sign in/i }));
    expect(await screen.findByRole("button", { name: /^sign in$/i })).toBeInTheDocument();
  });

  it("a probe failure surfaces as an error, not a silent hang", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 502 })),
    );
    render(<App />);
    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: "https://down.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    await waitFor(() => expect(screen.getByText(/HTTP 502/i)).toBeInTheDocument());
  });

  it("an unreachable URL shows the error plus a suggestion — and never silently re-routes", async () => {
    const origin = location.origin;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith(origin)) {
        return Response.json({ setupRequired: false, version: "test", name: "notees-server" });
      }
      // Anything else: network-level failure (TypeError, no status).
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    fireEvent.change(screen.getByRole("textbox", { name: /server url/i }), {
      target: { value: "https://down.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));

    // Error + hint surface…
    await waitFor(() =>
      expect(screen.getByText(/could not reach a sync server/i)).toBeInTheDocument(),
    );
    // …along with the suggestion button…
    const suggestion = screen.getByRole("button", { name: `Try ${origin} instead` });
    expect(suggestion).toBeInTheDocument();
    // …but nothing connected on its own: the guess was never probed while
    // untouched, and the form is still in the server phase.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^sign in$/i })).toBeNull();

    // Clicking the suggestion is the only path to it: field updates, probe
    // runs, and the flow advances to the login screen.
    fireEvent.click(suggestion);
    expect(await screen.findByRole("button", { name: /^sign in$/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("textbox", { name: /server url/i })).toHaveValue(origin);
  });
});

describe("session resume", () => {
  const ME = {
    id: "u1",
    email: "ada@example.com",
    displayName: "Ada",
    name: "Ada",
    surnames: null,
    avatarUrl: null,
    isAdmin: false,
  };

  function rememberSession(): void {
    localStorage.setItem("notees.serverUrl", "https://notees.example.com");
    localStorage.setItem("notees.sessionToken", "session-token");
    localStorage.setItem("notees.workspaceId", "ws1");
  }

  it("reload on /workspaces lands on the workspace manager, not the app shell", async () => {
    rememberSession();
    window.history.pushState({}, "", "/workspaces");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/workspaces")) {
        return Response.json({
          workspaces: [
            { id: "ws1", name: "Garden", role: "owner", createdAt: 1, envelopeCount: 0, latestSeq: 0 },
          ],
        });
      }
      if (url.endsWith("/api/auth/me")) {
        return Response.json(ME);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    // The manager renders (welcome heading + the workspace card)…
    expect(await screen.findByText("Your workspaces")).toBeInTheDocument();
    expect(await screen.findByText("Garden")).toBeInTheDocument();
    // …without connecting into the remembered workspace (no relay traffic)…
    const calls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(calls.some((url) => url.includes("/api/relay/"))).toBe(false);
    // …and the URL stays on /workspaces.
    expect(window.location.pathname).toBe("/workspaces");
    window.history.pushState({}, "", "/");
  });

  it("reload on /workspaces before any workspace is entered still resumes (session persisted at the manager)", async () => {
    // Fresh login: enterWorkspaces persisted serverUrl+sessionToken, but no
    // workspaceId exists yet — the manager must still come back on reload.
    localStorage.setItem("notees.serverUrl", "https://notees.example.com");
    localStorage.setItem("notees.sessionToken", "session-token");
    window.history.pushState({}, "", "/workspaces");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/workspaces")) {
          return Response.json({ workspaces: [] });
        }
        if (url.endsWith("/api/auth/me")) {
          return Response.json(ME);
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    render(<App />);
    expect(await screen.findByText(/create your first workspace/i)).toBeInTheDocument();
    expect(window.location.pathname).toBe("/workspaces");
    window.history.pushState({}, "", "/");
  });

  it("a deep link opens the remembered workspace (retired the server location route)", async () => {
    rememberSession();
    const nodeId = "11111111-2222-4333-8444-555555555555";
    window.history.pushState({}, "", `/${nodeId}`);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/workspaces")) {
        return Response.json({
          workspaces: [
            { id: "ws1", name: "Garden", role: "owner", createdAt: 1, envelopeCount: 0, latestSeq: 0 },
            { id: "ws2", name: "Orchard", role: "owner", createdAt: 2, envelopeCount: 0, latestSeq: 0 },
          ],
        });
      }
      if (url.endsWith("/api/auth/me")) {
        return Response.json(ME);
      }
      // The server serves no content reads anymore: no location call is made.
      return new Response("unreachable", { status: 502 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    // connect() persists the workspace id before the (failing) sync: the
    // deep link no longer reroutes — the remembered workspace opens.
    await waitFor(() =>
      expect(localStorage.getItem("notees.workspaceId")).toBe("ws1"),
    );
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/location")),
    ).toBe(false);
  });

  it("an unknown deep-link node falls back to the remembered workspace", async () => {
    rememberSession();
    window.history.pushState({}, "", "/11111111-2222-4333-8444-555555555555");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/workspaces")) {
          return Response.json({
            workspaces: [
              { id: "ws1", name: "Garden", role: "owner", createdAt: 1, envelopeCount: 0, latestSeq: 0 },
            ],
          });
        }
        if (url.endsWith("/api/auth/me")) {
          return Response.json(ME);
        }
        if (url.endsWith("/api/nodes/11111111-2222-4333-8444-555555555555/location")) {
          return new Response("not found", { status: 404 });
        }
        return new Response("unreachable", { status: 502 });
      }),
    );
    render(<App />);
    await waitFor(() =>
      expect(localStorage.getItem("notees.workspaceId")).toBe("ws1"),
    );
  });

  it("an expired session on /workspaces lands on the server form", async () => {
    rememberSession();
    window.history.pushState({}, "", "/workspaces");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/workspaces") || url.endsWith("/api/auth/me")) {
          return new Response("unauthorized", { status: 401 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    render(<App />);
    // The failed validation clears the credential and offers the server form.
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: /server url/i })).toBeInTheDocument(),
    );
    expect(screen.queryByText("Your workspaces")).toBeNull();
    window.history.pushState({}, "", "/");
  });

  it("an unreachable server keeps the credential and opens the remembered workspace locally", async () => {
    rememberSession();
    seedWs1Custody();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/workspaces") || url.endsWith("/api/auth/me")) {
          // Server down: network-level failure, no status.
          throw new TypeError("Failed to fetch");
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    render(<App />);
    // The shell boots from the local store (in-process under jsdom)…
    await waitFor(() => expect(screen.getByText(/running in-process/i)).toBeInTheDocument());
    // …the credential and workspace survive the outage…
    expect(localStorage.getItem("notees.sessionToken")).toBe("session-token");
    expect(localStorage.getItem("notees.workspaceId")).toBe("ws1");
    // …the server form never appears…
    expect(screen.queryByRole("textbox", { name: /server url/i })).toBeNull();
    // …the avatar sync badge carries the outage state (the retired banner's
    // replacement — badge only until the risk gate trips), and the
    // backend-down lock stays out of the way inside the grace window.
    await waitFor(() =>
      expect(screen.getByText("Sync: error")).toBeInTheDocument(),
    );
    expect(screen.queryByText("Backend is unreachable")).toBeNull();
  });

  it("an unreachable server with no remembered workspace keeps the credential on the server form", async () => {
    localStorage.setItem("notees.serverUrl", "https://notees.example.com");
    localStorage.setItem("notees.sessionToken", "session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    render(<App />);
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: /server url/i })).toBeInTheDocument(),
    );
    expect(localStorage.getItem("notees.sessionToken")).toBe("session-token");
  });

  it("the switcher and manager fall back to the device-local registry when the server is down", async () => {
    rememberSession();
    seedWs1Custody();
    // The device-local registry: both workspaces are remembered, but only
    // ws1 has a synced copy on this device.
    localStorage.setItem(
      "notees.workspaces",
      JSON.stringify([
        { id: "ws1", name: "Garden", role: "owner", createdAt: 1, envelopeCount: 0, latestSeq: 0 },
        { id: "ws2", name: "Orchard", role: "owner", createdAt: 2, envelopeCount: 0, latestSeq: 0 },
      ]),
    );
    localStorage.setItem("notees.localWorkspaces", JSON.stringify(["ws1"]));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    render(<App />);
    await waitFor(() => expect(screen.getByText(/running in-process/i)).toBeInTheDocument());

    // The switcher opens on the local copy; the row without a local copy
    // stays visible but muted and inert, under an explicit offline caption…
    fireEvent.click(screen.getByRole("button", { name: /^garden/i }));
    expect(await screen.findByText("Garden")).toBeInTheDocument();
    expect(
      screen.getByText(/offline — workspaces without a copy on this device/i),
    ).toBeInTheDocument();
    // (The item carries role="option" inside the listbox, so query that.)
    const orchardRow = screen.getByRole("option", { name: "Orchard" });
    expect(orchardRow).toBeDisabled();
    expect(orchardRow).toHaveClass("workspace-switcher__item--unavailable");
    expect(orchardRow.title).toMatch(/not available offline/i);
    // …and server-only affordances stay hidden.
    expect(screen.queryByRole("button", { name: /garden settings/i })).toBeNull();

    // The manager falls back the same way: read-only, create hidden, the
    // non-local card muted with an honest "not on this device" line.
    fireEvent.click(screen.getByRole("button", { name: /manage workspaces/i }));
    expect(
      await screen.findByText(/cloud-tagged workspaces have no copy on this device/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Garden")).toBeInTheDocument();
    expect(screen.getByText("Orchard")).toBeInTheDocument();
    expect(screen.getByText(/not on this device — open once while online/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /open orchard/i })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /create workspace/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /actions for garden/i })).toBeNull();
  });
});

describe("hub URL routes", () => {
  it("maps hub paths to nav keys (with the /journals alias)", () => {
    expect(navFromPath("/journal")).toBe("journal");
    expect(navFromPath("/journals")).toBe("journal");
    expect(navFromPath("/inbox")).toBe("inbox");
    expect(navFromPath("/pages")).toBe("pages");
    expect(navFromPath("/classes")).toBe("classes");
    expect(navFromPath("/whiteboards")).toBe("whiteboards");
    expect(navFromPath("/tasks")).toBe("tasks");
    expect(navFromPath("/tasks/")).toBe("tasks");
    expect(navFromPath("/")).toBeNull();
    expect(navFromPath("/workspaces")).toBeNull();
    expect(navFromPath("/settings/sync")).toBeNull();
    expect(navFromPath("/11111111-2222-4333-8444-555555555555")).toBeNull();
  });

  it("round-trips nav keys through canonical paths", () => {
    for (const nav of ["journal", "inbox", "pages", "classes", "whiteboards", "tasks"] as const) {
      expect(navFromPath(pathForNav(nav))).toBe(nav);
    }
  });
});
