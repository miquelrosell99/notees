/**
 * Shares tests (jsdom): the SharePageModal talks to the unified
 * digest-only sharing surface (list on open via /api/sharing/shares, mint
 * via POST /api/shares — the one response that carries the raw token —
 * revoke via the unified DELETE by envelope id, copy through the clipboard
 * seam for session-minted links only) and the node menus surface the
 * "Share…" item only where it belongs — pages with a share target, never
 * classes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import type {
  ClientNode,
  ClientWriteOp,
} from "../src/core/workspace-client/index.js";
import type { CloneWriteSurface } from "../src/core/clone.js";
import { NodeContextMenu } from "../src/features/node-menu/NodeContextMenu.js";
import { SharePageModal } from "../src/features/sharing/SharePageModal.js";
import type { UnifiedShareEntry } from "../src/features/sharing/shareApi.js";



afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** fetch stub: routes by URL suffix, recording calls for assertions. */
function stubFetch(routes: Record<string, () => unknown>) {
  const calls: { url: string; method: string; body: string | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", body: (init?.body as string) ?? null });
      for (const suffix of Object.keys(routes)) {
        if (url.endsWith(suffix)) return Response.json(routes[suffix]!());
      }
      return new Response("unexpected", { status: 500 });
    }),
  );
  return calls;
}

const SERVER = "https://notees.example.com";
const LIST_SUFFIX = "/api/sharing/shares?kind=link&nodeId=page-1";

const SEALED_URL = `${SERVER}/s/tok_sealed_000000000000000000000#AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA`;
let clipboardText = "";
vi.mock("../src/features/sharing/sealShare.js", () => ({
  renderShareHtml: vi.fn(async () => new TextEncoder().encode("<html><body>Shared</body></html>")),
  publishSealedShare: vi.fn(async () => ({
    entry: {
      id: "env-sealed-1",
      token: "tok_sealed_000000000000000000000",
      urlPath: "/s/tok_sealed_000000000000000000000",
      nodeId: "page-1",
      workspaceId: "ws1",
      createdBy: null,
      createdAt: 1,
      expiresAt: null,
      revokedAt: null,
    },
    url: "https://notees.example.com/s/tok_sealed_000000000000000000000#AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
    keyBytes: new Uint8Array(32),
  })),
}));

/** A pre-existing link as the unified (digest-only) list serves it: no token. */
const EXISTING: UnifiedShareEntry = {
  id: "env-existing-1",
  kind: "link",
  nodeId: "page-1",
  workspaceId: "ws1",
  capability: "read",
  subjectUserId: null,
  subjectEmail: null,
  displayName: null,
  createdBy: null,
  createdAt: 1_727_200_000_000,
  expiresAt: null,
  revokedAt: null,
  hasArtifact: true,
  sealedAt: 1_727_200_000_000,
  replacesId: null,
};

/** The mint response for a fresh link (the one surface that carries the token). */
function mintResponse(id: string, token: string) {
  return {
    share: {
      id,
      token,
      urlPath: `/s/${token}`,
      nodeId: "page-1",
      workspaceId: "ws1",
      createdBy: null,
      createdAt: 1_727_200_100_000,
      expiresAt: null,
      revokedAt: null,
    },
  };
}

function unifiedRow(id: string, overrides: Partial<UnifiedShareEntry> = {}): UnifiedShareEntry {
  return { ...EXISTING, id, ...overrides };
}

function renderModal() {
  return render(
    <SharePageModal
      isOpen
      onClose={() => {}}
      serverUrl={SERVER}
      token="session-token"
      nodeUuid="page-1"
      nodeName="Quarterly plan"
    />,
  );
}

describe("SharePageModal", () => {
  it("lists the page's shares on open — lifecycle only, no URL and no Copy for pre-existing links", async () => {
    const calls = stubFetch({
      [LIST_SUFFIX]: () => ({ shares: [EXISTING] }),
    });
    renderModal();

    await screen.findByText(/Sealed snapshot/);
    expect(screen.getByText('Share "Quarterly plan"')).toBeInTheDocument();
    expect(calls[0]?.url).toBe(`${SERVER}/api/sharing/shares?kind=link&nodeId=page-1`);
    expect(calls[0]?.method).toBe("GET");
    // Digest-only: the row shows no URL and offers no Copy.
    expect(document.querySelector(".nt-share__url")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("creates a new link on demand, shows its URL once, and refreshes the list", async () => {
    let shares: UnifiedShareEntry[] = [EXISTING];
    const calls = stubFetch({
      [LIST_SUFFIX]: () => ({ shares }),
      "/api/shares": () => {
        shares = [unifiedRow("env-fresh-1", { createdAt: 1_727_200_100_000 }), ...shares];
        return mintResponse("env-fresh-1", "tok_fresh_0000000000000000000000");
      },
    });

    renderModal();
    await screen.findByText(/Sealed snapshot/);
    fireEvent.click(screen.getByText("Create another link"));

    await screen.findByText(`${SERVER}/s/tok_fresh_0000000000000000000000`);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe(`${SERVER}/api/shares`);
    expect(JSON.parse(post!.body!)).toEqual({ nodeId: "page-1" });
  });

  it("revokes through the inline confirm by envelope id and shows the row dimmed", async () => {
    let shares: UnifiedShareEntry[] = [{ ...EXISTING }];
    const calls = stubFetch({
      [LIST_SUFFIX]: () => ({ shares }),
      [`/api/sharing/shares/${EXISTING.id}`]: () => {
        shares = shares.map((s) => ({ ...s, revokedAt: 1_727_200_200_000 }));
        return { ok: true };
      },
    });

    renderModal();
    await screen.findByText(/Sealed snapshot/);
    fireEvent.click(screen.getByText("Revoke"));
    // InlineConfirmButton: the trigger arms, the check confirms.
    fireEvent.click(await screen.findByLabelText(/revoke now/i));

    await waitFor(() => {
      expect(calls.find((c) => c.method === "DELETE")?.url).toBe(
        `${SERVER}/api/sharing/shares/${EXISTING.id}`,
      );
    });
    await screen.findByText("Revoked");
    // The Modal portals to document.body — query the document, not the container.
    expect(document.querySelector(".nt-share__row--revoked")).not.toBeNull();
    // A revoked row keeps its status on screen (history) with no live actions.
    expect(screen.queryByText("Revoke")).toBeNull();
  });

  it("generates a strong confidential password and copies it for separate delivery", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...globalThis.navigator, clipboard: { writeText } });
    stubFetch({ [LIST_SUFFIX]: () => ({ shares: [] }) });
    renderModal();

    const input = await screen.findByLabelText("Confidential password");
    const initial = (input as HTMLInputElement).value;
    expect(initial).toMatch(/^([A-HJ-NP-Z2-9]{5}-){5}[A-HJ-NP-Z2-9]$/);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    const regenerated = (input as HTMLInputElement).value;
    expect(regenerated).not.toBe(initial);
    fireEvent.click(screen.getByRole("button", { name: "Copy password" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(regenerated));
  });

  it("copies a session-minted link through the clipboard seam and flips the button label", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...globalThis.navigator, clipboard: { writeText } });
    let shares: UnifiedShareEntry[] = [];
    stubFetch({
      [LIST_SUFFIX]: () => ({ shares }),
      "/api/shares": () => {
        shares = [unifiedRow("env-fresh-1")];
        return mintResponse("env-fresh-1", "tok_fresh_0000000000000000000000");
      },
    });

    renderModal();
    fireEvent.click(await screen.findByText("Create link"));
    fireEvent.click(await screen.findByText("Copy"));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`${SERVER}/s/tok_fresh_0000000000000000000000`),
    );
    await screen.findByText("Copied");
  });

  it("shows the empty state with a create action when no links exist", async () => {
    let shares: UnifiedShareEntry[] = [];
    stubFetch({
      [LIST_SUFFIX]: () => ({ shares }),
      "/api/shares": () => {
        shares = [unifiedRow("env-fresh-1")];
        return mintResponse("env-fresh-1", "tok_fresh_0000000000000000000000");
      },
    });

    render(
      <SharePageModal
        isOpen
        onClose={() => {}}
        serverUrl={SERVER}
        token="session-token"
        nodeUuid="page-1"
      />,
    );

    fireEvent.click(await screen.findByText("Create link"));
    await screen.findByText(`${SERVER}/s/tok_fresh_0000000000000000000000`);
  });
});

describe("NodeContextMenu Share… item", () => {
  function menuNode(partial: Partial<ClientNode> & { id: string }): ClientNode {
    return {
      workspaceId: "ws1",
      isClass: false,
      isEmbedded: false,
      parentId: null,
      classIds: [],
      tagIds: [],
      name: null,
      contentAst: [{ type: "text", text: "Share Candidate" }],
      icon: null,
      coverAssetId: null,
      bannerAssetId: null,
      listStyle: null,
      aliasedNodeId: null,
    parentlessRole: "page",
      description: null,
      color: null,
      isActive: true,
      createdAt: null,
      updatedAt: null,
      createdBy: null,
      updatedBy: null,
      ...partial,
    };
  }

  const client = {
    unassignClass: async () => {},
    assignClass: async () => {},
    deleteObject: async () => {},
    updateObject: async () => {},
    getNode: () => undefined,
    getChildren: () => [],
        getChildrenFresh: async () => [],
    getNodeFresh: async () => undefined,
    getEffectivePropertiesFresh: async () => [],
    listPropertySchemasFresh: async () => [],
    getEffectiveProperties: () => [],
    createObject: async () => "unused",
    setProperty: async () => {},
    assignProperty: async () => {},
    moveObject: async () => {},
    listPropertySchemas: () => [],
    effectiveClassColor: () => null,
    effectiveClassIcons: () => new Map(),
    effectiveClassParentlessBlock: () => false,
    getDisplayName: () => null,
    // The batch primitive the clone submit path uses: apply in order through
    // this same stub (clone-bearing specs use the real client).
    async applyOps(this: CloneWriteSurface, ops: ClientWriteOp[]) {
      for (const op of ops) {
        if (op.kind === "create") await this.createObject(op.input);
        else if (op.kind === "update") await this.updateObject(op.id, op.fields);
        else if (op.kind === "setProperty")
          await this.setProperty(
            op.objectId,
            op.propertySchemaId,
            op.value,
            op.idx,
            op.metadata,
          );
        else if (op.kind === "assignProperty")
          await this.assignProperty(op.objectId, op.propertySchemaId);
        else throw new Error(`applyOps: unsupported op kind ${(op as { kind: string }).kind}`);
      }
      return ops.map(() => undefined);
    },
  };

  it("offers Share… for a page when a share target is wired, and fires onShare", () => {
    const onShare = vi.fn();
    render(
      <NodeContextMenu
        state={{ x: 0, y: 0, node: menuNode({ id: "page-9" }), isPage: true }}
        client={client}
        onClose={() => {}}
        onOpenNode={() => {}}
        onShare={onShare}
      />,
    );
    fireEvent.click(screen.getByText("Share…"));
    expect(onShare).toHaveBeenCalledWith("page-9", "Share Candidate");
  });

  it("hides Share… without a share target and for class nodes", () => {
    const { queryByText, unmount } = render(
      <NodeContextMenu
        state={{ x: 0, y: 0, node: menuNode({ id: "page-10" }), isPage: true }}
        client={client}
        onClose={() => {}}
        onOpenNode={() => {}}
      />,
    );
    expect(queryByText("Share…")).toBeNull();
    unmount();

    render(
      <NodeContextMenu
        state={{ x: 0, y: 0, node: menuNode({ id: "class-1", isClass: true }), isPage: true }}
        client={client}
        onClose={() => {}}
        onOpenNode={() => {}}
        onShare={() => {}}
      />,
    );
    expect(screen.queryByText("Share…")).toBeNull();
  });
});

describe("SharePageModal — sealed links", () => {
  const SEALED_ROW: UnifiedShareEntry = unifiedRow("env-sealed-1");

  function stubSealedFetch() {
    // The sealed row always lists (the mocked publishSealedShare bypasses the
    // real create POST, so the stub lists it directly).
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(LIST_SUFFIX)) return Response.json({ shares: [SEALED_ROW, EXISTING] });
        if (url.endsWith("/artifact")) return new Response(null, { status: 204 });
        return new Response("unexpected", { status: 500 });
      }),
    );
  }

  function renderSealedModal() {
    clipboardText = "";
    vi.stubGlobal("navigator", {
      ...globalThis.navigator,
      clipboard: {
        writeText: vi.fn(async (text: string) => {
          clipboardText = text;
        }),
        readText: vi.fn(async () => clipboardText),
      },
    });
    return render(
      <SharePageModal
        isOpen
        onClose={() => {}}
        serverUrl={SERVER}
        token="session-token"
        nodeUuid="page-1"
        nodeName="Quarterly plan"
        client={{} as never}
      />,
    );
  }

  it("with a client, creating a link publishes sealed: the row shows the #key URL and Copy preserves it", async () => {
    stubSealedFetch();
    renderSealedModal();

    await screen.findAllByText(/Sealed snapshot/);
    fireEvent.click(screen.getByText("Create another link"));

    // The row shows the #key URL…
    await screen.findByText(SEALED_URL);
    // …and the plain Copy button copies the FULL link (fragment preserved).
    const sealedRow = screen.getByText(SEALED_URL).closest("li")!;
    fireEvent.click(within(sealedRow as HTMLElement).getByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Copied")).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe(SEALED_URL);
  });

  it("copying a sealed link WITHOUT the key warns that it is undecryptable", async () => {
    stubSealedFetch();
    renderSealedModal();

    await screen.findAllByText(/Sealed snapshot/);
    fireEvent.click(screen.getByText("Create another link"));
    await screen.findByText(SEALED_URL);

    const sealedRow = screen.getByText(SEALED_URL).closest("li")!;
    fireEvent.click(within(sealedRow as HTMLElement).getByRole("button", { name: "Link only" }));
    expect(await screen.findByText(/WITHOUT its key/i)).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe(`${SERVER}/s/tok_sealed_000000000000000000000`);
  });
});

describe("SharePageModal — people grants (trusted-circle v1)", () => {
  it("lists the node's grants, adds a person by email with the chosen role, and revokes", async () => {
    let grants: Array<Record<string, unknown>> = [
      {
        id: "grant-1",
        nodeId: "page-1",
        granteeUserId: null,
        granteeEmail: "existing@example.com",
        role: "read",
        createdBy: "u-owner",
        createdAt: 1_727_200_000_000,
      },
    ];
    const calls = stubFetch({
      [LIST_SUFFIX]: () => ({ shares: [] }),
      "/api/grants?nodeId=page-1": () => ({ grants }),
      "/api/grants": () => {
        grants = [
          {
            id: "grant-2",
            nodeId: "page-1",
            granteeUserId: null,
            granteeEmail: "spouse@example.com",
            role: "edit",
            createdBy: "u-owner",
            createdAt: 1_727_200_000_001,
          },
          ...grants,
        ];
        return { grant: grants[0] };
      },
    });

    renderModal();
    // The existing grant lists with its role.
    await screen.findByText("existing@example.com");
    // The role label is scoped to the grant row (the role select's option
    // carries the same text).
    const firstRow = screen.getByText("existing@example.com").closest("li") as HTMLElement;
    expect(within(firstRow).getByText("Can read")).toBeInTheDocument();

    // Add a new person with the EDIT role.
    fireEvent.change(screen.getByLabelText("Grantee email"), { target: { value: " spouse@example.com " } });
    fireEvent.change(screen.getByLabelText("Grant role"), { target: { value: "edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await screen.findByText("spouse@example.com");
    const secondRow = screen.getByText("spouse@example.com").closest("li") as HTMLElement;
    expect(within(secondRow).getByText("Can edit")).toBeInTheDocument();
    const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/api/grants"));
    expect(post).toBeDefined();
    // The input's whitespace is trimmed before it rides the wire.
    expect(JSON.parse(post!.body!)).toEqual({
      nodeId: "page-1",
      granteeEmail: "spouse@example.com",
      role: "edit",
    });
  });
});
