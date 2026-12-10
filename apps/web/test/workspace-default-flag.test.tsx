/**
 * The default-workspace flag: a per-account UI pref (`defaultWorkspaceId` in
 * the /me/prefs blob) set from the workspace card's context menu, shown as a
 * Default pill next to the card name, and — on the launch mount only —
 * auto-entering the workspace instead of showing the grid.
 *
 * Regression pins:
 *  - the card matching the pref renders the Default pill, the others don't;
 *  - the context menu toggles Set as default / Remove default and the merged
 *    prefs blob carries the id (or "" on removal) through PUT /api/me/prefs;
 *  - launch auto-enter fires exactly once, only with the autoEnterDefault
 *    mount, only when the default is listed — the switcher's manager mount
 *    never auto-enters.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { WorkspacesView } from "../src/features/workspaces/WorkspacesView.js";

const SERVER = "https://notees.example.com";
const TOKEN = "session-token";

const WS_DEFAULT = {
  id: "11111111-2222-4333-8444-555555555555",
  name: "Notas",
  role: "owner",
  createdAt: "2026-12-01T00:00:00.000Z",
  envelopeCount: 1284649,
};
const WS_OTHER = {
  id: "99999999-8888-4777-8666-555555555555",
  name: "Probes",
  role: "owner",
  createdAt: "2026-12-02T00:00:00.000Z",
  envelopeCount: 12,
};

interface PrefsScenario {
  /** The defaultWorkspaceId the GET /me/prefs blob carries. */
  defaultId: string;
}

function prefsBlob(defaultWorkspaceId: string): string {
  return JSON.stringify({
    v: 1,
    favorites: [],
    recents: [],
    cardsAlgorithm: "fsrs",
    defaultWorkspaceId,
    adsApiToken: "",
  });
}

function makeFetch(scenario: PrefsScenario, puts: string[] = []) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/workspaces") && method === "GET") {
      return Response.json({ workspaces: [WS_DEFAULT, WS_OTHER] });
    }
    if (url.endsWith("/api/me/prefs") && method === "GET") {
      return Response.json({ blob: prefsBlob(scenario.defaultId) });
    }
    if (url.endsWith("/api/me/prefs") && method === "PUT") {
      puts.push((init?.body as string | undefined) ?? "");
      const body = JSON.parse((init?.body as string | undefined) ?? "{}") as { blob: string };
      return Response.json({ blob: body.blob });
    }
    return new Response("unexpected", { status: 500 });
  });
}

function putBlob(puts: string[]): { defaultWorkspaceId?: string } {
  const last = puts[puts.length - 1];
  expect(last).toBeDefined();
  const body = JSON.parse(last!) as { blob: string };
  return JSON.parse(body.blob) as { defaultWorkspaceId?: string };
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("default-workspace flag", () => {
  it("the pref's workspace renders the Default pill; the other cards don't", async () => {
    vi.stubGlobal("fetch", makeFetch({ defaultId: WS_DEFAULT.id }));
    render(
      <WorkspacesView
        serverUrl={SERVER}
        credential={TOKEN}
        user={null}
        activeWorkspaceId={null}
        onEnter={vi.fn()}
      />,
    );
    expect(await screen.findByText("Default")).toBeInTheDocument();
    // Exactly one Default pill across the two cards.
    expect(screen.getAllByText("Default")).toHaveLength(1);
  });

  it("Set as default merges the id into the prefs blob; Remove default clears it", async () => {
    const puts: string[] = [];
    vi.stubGlobal("fetch", makeFetch({ defaultId: "" }, puts));
    render(
      <WorkspacesView
        serverUrl={SERVER}
        credential={TOKEN}
        user={null}
        activeWorkspaceId={null}
        onEnter={vi.fn()}
      />,
    );
    // Open the actions menu on the non-default card.
    fireEvent.click(await screen.findByRole("button", { name: `Actions for ${WS_OTHER.name}` }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Set as default" }));
    await waitFor(() => expect(putBlob(puts).defaultWorkspaceId).toBe(WS_OTHER.id));
    // The pill moved to the newly flagged card.
    await screen.findByText("Default");
    const pill = screen.getByText("Default").closest(".workspace-management__pill--default");
    expect(pill?.closest(".workspace-management__card")?.textContent).toContain(WS_OTHER.name);

    // Toggle back off through the same menu.
    fireEvent.click(screen.getByRole("button", { name: `Actions for ${WS_OTHER.name}` }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove default" }));
    await waitFor(() => expect(putBlob(puts).defaultWorkspaceId).toBe(""));
  });

  it("launch mount auto-enters the default workspace exactly once", async () => {
    vi.stubGlobal("fetch", makeFetch({ defaultId: WS_DEFAULT.id }));
    const onEnter = vi.fn();
    render(
      <WorkspacesView
        serverUrl={SERVER}
        credential={TOKEN}
        user={null}
        activeWorkspaceId={null}
        autoEnterDefault
        onEnter={onEnter}
      />,
    );
    await waitFor(() =>
      expect(onEnter).toHaveBeenCalledTimes(1),
    );
    expect(onEnter).toHaveBeenCalledWith(WS_DEFAULT.id, WS_DEFAULT.name);
  });

  it("the switcher's manager mount (autoEnterDefault off) never auto-enters", async () => {
    vi.stubGlobal("fetch", makeFetch({ defaultId: WS_DEFAULT.id }));
    const onEnter = vi.fn();
    render(
      <WorkspacesView
        serverUrl={SERVER}
        credential={TOKEN}
        user={null}
        activeWorkspaceId={WS_OTHER.id}
        onEnter={onEnter}
      />,
    );
    await screen.findByText("Default");
    expect(onEnter).not.toHaveBeenCalled();
  });

  it("a default that is not in the list never auto-enters", async () => {
    vi.stubGlobal("fetch", makeFetch({ defaultId: "00000000-0000-4000-8000-000000000000" }));
    const onEnter = vi.fn();
    render(
      <WorkspacesView
        serverUrl={SERVER}
        credential={TOKEN}
        user={null}
        activeWorkspaceId={null}
        autoEnterDefault
        onEnter={onEnter}
      />,
    );
    await screen.findByText(WS_DEFAULT.name);
    expect(onEnter).not.toHaveBeenCalled();
  });
});
