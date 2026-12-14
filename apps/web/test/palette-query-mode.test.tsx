/**
 * Command palette `?` query mode — jsdom over the in-process client:
 *
 *  - a leading `?` swaps the results for a live query-language run: the DSL
 *    parses against the workspace and the hits render as the Query section
 *    (non-members stay out, the search sections step aside);
 *  - a parse error renders as the list's alert line instead of rows;
 *  - the query's set doubles as the batch-verb subject set — the bulk-write
 *    rows name the query's count.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { fireEvent, render, screen } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { EMPTY_UNDO_STATE } from "../src/core/undo-journal.js";
import { CommandPalette } from "../src/features/command-palette/CommandPalette.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
  localStorage.clear();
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

/** The class-create applier quirk: titles land through object.update. */
async function createTitledClass(client: WorkspaceClient, title: string): Promise<string> {
  const id = await client.createClass(title);
  await client.updateObject(id, { contentAst: [{ type: "text", text: title }] });
  return id;
}

async function seedWorld(): Promise<{ client: WorkspaceClient; duneId: string }> {
  const client = await seedClient();
  const fictionId = await createTitledClass(client, "Fiction");
  const duneId = await client.createObject({
    isEmbedded: false,
    name: "Dune",
    classIds: [fictionId],
  });
  await client.createObject({ isEmbedded: false, name: "Tulip Catalog" });
  return { client, duneId };
}

function renderPalette(client: WorkspaceClient) {
  const opened: string[] = [];
  render(
    <CommandPalette
      client={client}
      open
      onRequestOpen={() => {}}
      onClose={() => {}}
      onOpenNode={(id) => opened.push(id)}
      onNewPage={() => {}}
      onSignOut={() => {}}
      undoState={EMPTY_UNDO_STATE}
      onUndo={() => {}}
      onRedo={() => {}}
      cacheVersion={0}
    />,
  );
  return { opened };
}

const typeInPalette = (text: string): void => {
  fireEvent.change(screen.getByLabelText("Command palette search"), { target: { value: text } });
};

describe("CommandPalette `?` query mode", () => {
  it("runs the DSL live: the Query section lists the members and nothing else", async () => {
    const { client } = await seedWorld();
    renderPalette(client);
    typeInPalette("?class:Fiction");
    expect(await screen.findByText("Query", {}, { timeout: 3000 })).not.toBeNull();
    expect(screen.getByText("Dune")).not.toBeNull();
    expect(screen.queryByText("Tulip Catalog")).toBeNull();
    // The search sections stepped aside.
    expect(screen.queryByText("Pages")).toBeNull();
    expect(screen.queryByText("Content")).toBeNull();
  });

  it("the query's set arms the batch verbs with its count", async () => {
    const { client } = await seedWorld();
    renderPalette(client);
    typeInPalette("?class:Fiction");
    expect(
      await screen.findByText("Assign class… to 1 results", {}, { timeout: 3000 }),
    ).not.toBeNull();
  });

  it("a parse error renders as the alert line", async () => {
    const { client } = await seedWorld();
    renderPalette(client);
    typeInPalette("?class:");
    expect(
      await screen.findByText(/^Query error:/, {}, { timeout: 3000 }),
    ).not.toBeNull();
  });
});
