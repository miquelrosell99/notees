/**
 * Typed-link target resolution (SCHEMA.md, decided 2026-12-02): the verb
 * editor lists the mark's recorded candidateSpans nearest-first, every
 * candidate requires explicit confirmation, a missing target renders broken
 * but stays confirmable, zero candidates falls back to explicit selection,
 * and a free verb cannot resolve (bind first). Confirmation lowers to an
 * ordinary property write over the bound verb schema — the mark and its
 * recorded candidates are never rewritten.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import type { ContentAst } from "@notees/protocol";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import {
  LinkEditModal,
  LinkEditModalHost,
  useLinkEditModalOpener,
  type LinkEditTarget,
} from "../src/ui/editor-popups/LinkEditModal.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  vi.restoreAllMocks();
  localStorage.clear();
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

interface Seeded {
  client: WorkspaceClient;
  blockId: string;
  schemaId: string;
  alphaId: string;
  betaId: string;
}

async function seedMark(options: { candidates?: string[]; freeVerb?: boolean } = {}): Promise<Seeded> {
  const client = await seedClient();
  const schemaId = await client.createPropertySchema({
    name: "cites",
    type: "object",
    multi: true,
    targetClassFilter: [],
  });
  const alphaId = await client.createObject({ isEmbedded: false, name: "Alpha" });
  const betaId = await client.createObject({ isEmbedded: false, name: "Beta" });
  const pageId = await client.createObject({ isEmbedded: false, name: "Home" });
  const candidates = options.candidates ?? [alphaId, betaId];
  const blockId = await client.createObject({
    parentId: pageId,
    contentAst: [
      {
        type: "typed_link",
        verb: options.freeVerb === true ? "nuances" : { propertySchemaId: schemaId },
        text: "Smith",
        metadata: { candidateSpans: candidates },
      },
      { type: "text", text: " argues" },
    ] as unknown as ContentAst,
  });
  return { client, blockId, schemaId, alphaId, betaId };
}

function renderModal(seeded: Seeded, overrides: Record<string, unknown> = {}) {
  const onSave = vi.fn();
  render(
    <LinkEditModal
      isOpen
      client={seeded.client}
      initialMode="verb"
      currentVerb={overrides.currentVerb as string ?? "cites"}
      currentLocator=""
      currentCandidates={overrides.currentCandidates as string[] ?? [seeded.alphaId, seeded.betaId]}
      onSave={onSave}
      onClose={() => {}}
      {...overrides}
    />,
  );
  return onSave;
}

describe("LinkEditModal verb-mode target resolution", () => {
  it("lists the recorded candidates nearest-first and confirms one", async () => {
    const seeded = await seedMark();
    const onSave = renderModal(seeded);
    const names = screen.getAllByText(/^(Alpha|Beta)$/).map((el) => el.textContent);
    expect(names).toEqual(["Alpha", "Beta"]);
    fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]!);
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "verb",
        verb: { propertySchemaId: seeded.schemaId },
        resolvedTargetId: seeded.alphaId,
      }),
    );
  });

  it("a free verb cannot resolve — the bind-first hint shows, no candidates", async () => {
    const seeded = await seedMark({ freeVerb: true });
    renderModal(seeded, { currentVerb: "nuances" });
    expect(
      screen.getByText("Bind the verb to a property to resolve its target."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  });

  it("zero candidates falls back honestly to explicit selection", async () => {
    const seeded = await seedMark({ candidates: [] });
    renderModal(seeded, { currentCandidates: [] });
    expect(screen.getByText(/No recorded candidates for this mark/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose another node…" })).toBeTruthy();
  });

  it("a missing candidate renders the raw id with the broken marker and stays confirmable", async () => {
    const seeded = await seedMark();
    const ghost = "0192a000-0000-7000-8000-00000000dead";
    const onSave = renderModal(seeded, { currentCandidates: [ghost] });
    expect(screen.getByText(`${ghost} (missing)`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ resolvedTargetId: ghost }));
  });
});

function HostOpener({ target }: { target: LinkEditTarget }) {
  const open = useLinkEditModalOpener();
  return (
    <button type="button" data-testid="open-editor" onClick={() => open(target)}>
      open
    </button>
  );
}

describe("LinkEditModalHost resolution write", () => {
  it("confirming writes the property value and never rewrites the mark", async () => {
    const seeded = await seedMark();
    const before = seeded.client.getNode(seeded.blockId)?.contentAst;
    render(
      <LinkEditModalHost client={seeded.client}>
        <HostOpener
          target={{
            kind: "verb",
            blockId: seeded.blockId,
            tokenIndex: 0,
            insertAt: null,
            initialVerb: "cites",
            initialLocator: "",
          }}
        />
      </LinkEditModalHost>,
    );
    fireEvent.click(screen.getByTestId("open-editor"));
    fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]!);
    await waitFor(() => {
      const rows = seeded.client
        .getEffectiveProperties(seeded.blockId)
        .filter((row) => row.propertySchemaId === seeded.schemaId && row.source === "authored");
      expect(rows.length).toBe(1);
      expect(rows[0]!.value).toEqual({ nodeId: seeded.alphaId });
    });
    // The mark — text, verb, and the recorded candidateSpans — is untouched.
    expect(seeded.client.getNode(seeded.blockId)?.contentAst).toEqual(before);
  });

  it("confirming a target the block already carries is an honest no-op", async () => {
    const seeded = await seedMark();
    await seeded.client.setProperty(seeded.blockId, seeded.schemaId, { nodeId: seeded.alphaId }, 0);
    render(
      <LinkEditModalHost client={seeded.client}>
        <HostOpener
          target={{
            kind: "verb",
            blockId: seeded.blockId,
            tokenIndex: 0,
            insertAt: null,
            initialVerb: "cites",
            initialLocator: "",
          }}
        />
      </LinkEditModalHost>,
    );
    fireEvent.click(screen.getByTestId("open-editor"));
    fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]!);
    // The duplicate guard is synchronous — the authored set stays at one row.
    const rows = seeded.client
      .getEffectiveProperties(seeded.blockId)
      .filter((row) => row.propertySchemaId === seeded.schemaId && row.source === "authored");
    expect(rows.length).toBe(1);
    expect(rows[0]!.value).toEqual({ nodeId: seeded.alphaId });
  });
});
