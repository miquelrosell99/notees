/**
 * QueryBuilderPage — the routed visual builder (the filters/queries
 * proposal's builder-view slice) over the in-process WorkspaceClient +
 * MemoryRelay: the empty state, building a query through the add menu with
 * the canonical DSL serializing live, the run against the workspace, the
 * copy/download actions, and the deep-link seeds (?q= DSL, ?ast= JSON) —
 * including the preservation law on the link: an out-of-subset AST opens
 * the read-only register, never a lossy form. The routing seam (URL, tab
 * title, back/forward) lives in query-builder-routing.test.ts; the
 * accessibility/keyboard/state acceptance probes in
 * query-builder-acceptance.test.tsx.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import type { QueryAst } from "@notees/query";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { QueryBuilderPage } from "../src/ui/QueryBuilderPage.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (clients.length > 0) clients.pop()!.close();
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

/** A classed member the queries below match. */
async function seedCity(client: WorkspaceClient): Promise<string> {
  const city = await client.createClass("City");
  await client.createObject({ isEmbedded: false, name: "Paris", classIds: [city] });
  return city;
}

/** The builder's add menu → pick one entry by label (the menu portals to body). */
function addCondition(label: RegExp): void {
  fireEvent.click(screen.getByRole("button", { name: "Add condition" }));
  const menu = document.querySelector(".btn-panel") as HTMLElement;
  fireEvent.click(within(menu).getByRole("menuitem", { name: label }));
}

/** The canonical DSL field. */
function dslField(): HTMLInputElement {
  return screen.getByLabelText("Canonical query DSL") as HTMLInputElement;
}

/** Drive the pill-cluster picker: open "+ Add", search, pick the first result. */
function addNodeViaPicker(addLabel: string, query: string): void {
  fireEvent.click(screen.getByRole("button", { name: addLabel }));
  fireEvent.change(screen.getByLabelText("Search..."), { target: { value: query } });
  fireEvent.click(
    document.querySelector(
      ".node-result-item:not(.node-result-item--create):not(.node-result-item--date)",
    )!,
  );
}

describe("QueryBuilderPage — the empty draft", () => {
  it("boots with the unspecified-query state and disabled take-away actions", async () => {
    const client = await seedClient();
    render(<QueryBuilderPage client={client} onOpenNode={() => {}} />);
    // The empty match-all never runs — the honest empty state, not the graph.
    expect(screen.getByText("Set a query to see results.")).toBeInTheDocument();
    expect(dslField().value).toBe("");
    expect(screen.getByRole("button", { name: "Copy DSL" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Copy AST" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Download AST" })).toHaveProperty("disabled", true);
    // The builder is right there — no panel toggle on the standalone surface.
    expect(screen.getByRole("button", { name: "Add condition" })).toBeInTheDocument();
    // The host-less register: no Self target mode anywhere.
    expect(screen.queryByRole("radio", { name: /Self —/ })).toBeNull();
  });
});

describe("QueryBuilderPage — building, the live DSL, and the run", () => {
  it("a composed condition serializes live and runs against the workspace", async () => {
    const client = await seedClient();
    await seedCity(client);
    const onOpenNode = vi.fn();
    render(<QueryBuilderPage client={client} onOpenNode={onOpenNode} />);

    addCondition(/^Class/);
    // The half-typed row prunes out of the composed query: still unspecified.
    expect(screen.getByText("Set a query to see results.")).toBeInTheDocument();

    addNodeViaPicker("Add class", "City");
    // The canonical DSL rides the composed draft live.
    await waitFor(() => expect(dslField().value).toBe("class:City"));
    // …and the run answers: Paris lists, the count badge names it.
    await screen.findByText("Paris");
    expect(screen.getByText("1", { selector: ".nt-qb .badge, .nt-qb [class*='badge']" })).toBeInTheDocument();

    // A result row opens through the host's navigation funnel.
    fireEvent.click(screen.getByText("Paris"));
    await waitFor(() => expect(onOpenNode).toHaveBeenCalled());
  });

  it("content text composes into the DSL's bare-word form", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "The capital city" });
    render(<QueryBuilderPage client={client} onOpenNode={() => {}} />);
    addCondition(/^Content/);
    fireEvent.change(screen.getByLabelText("Content"), { target: { value: "capital" } });
    await waitFor(() => expect(dslField().value).toBe("capital"));
    await screen.findByText("The capital city");
  });

  it("a query the DSL cannot spell says so instead of approximating", async () => {
    const client = await seedClient();
    await seedCity(client);
    // In the builder's subset (it edits) but outside the DSL's (no date
    // spelling) — the deep link is the honest way to land such a draft.
    const ast: QueryAst = {
      version: 2,
      scope: { type: "entire_workspace" },
      root: {
        type: "group",
        logic: "and",
        children: [{ type: "date", field: "created", op: "after", timestamp: "2026-01-01" }],
      },
    };
    render(
      <QueryBuilderPage
        client={client}
        onOpenNode={() => {}}
        initialAst={JSON.stringify(ast)}
      />,
    );
    // The row edits (the builder's subset covers every condition type)…
    expect(screen.getByRole("group", { name: /^Created —/ })).toBeInTheDocument();
    // …but the DSL line refuses to approximate.
    expect(dslField().value).toBe("");
    expect(screen.getByText(/the DSL has no date-condition spelling/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy DSL" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Copy AST" })).toHaveProperty("disabled", false);
    // The query still runs.
    await screen.findByText("Paris");
  });
});

describe("QueryBuilderPage — the take-away actions", () => {
  it("Copy DSL / Copy AST write the clipboard and announce it", async () => {
    const client = await seedClient();
    await seedCity(client);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    render(<QueryBuilderPage client={client} onOpenNode={() => {}} />);
    addCondition(/^Class/);
    addNodeViaPicker("Add class", "City");
    await waitFor(() => expect(dslField().value).toBe("class:City"));

    fireEvent.click(screen.getByRole("button", { name: "Copy DSL" }));
    expect(writeText).toHaveBeenCalledWith("class:City");
    await screen.findByText("Query DSL copied to clipboard.");

    fireEvent.click(screen.getByRole("button", { name: "Copy AST" }));
    const astText = writeText.mock.calls.at(-1)![0] as string;
    const parsed = JSON.parse(astText) as QueryAst;
    expect(parsed.version).toBe(2);
    expect(parsed.root.children).toHaveLength(1);
    await screen.findByText("Query AST copied to clipboard.");
  });

  it("an unavailable clipboard is named, never a silent no-op", async () => {
    const client = await seedClient();
    await seedCity(client);
    // Force the no-clipboard environment (an earlier test defined the
    // property on the shared jsdom navigator).
    Object.defineProperty(window.navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    render(<QueryBuilderPage client={client} onOpenNode={() => {}} />);
    addCondition(/^Class/);
    addNodeViaPicker("Add class", "City");
    await waitFor(() => expect(dslField().value).toBe("class:City"));
    fireEvent.click(screen.getByRole("button", { name: "Copy DSL" }));
    await screen.findByText(/could not be copied/);
  });

  it("Download AST saves the composed query as JSON", async () => {
    const client = await seedClient();
    await seedCity(client);
    const createObjectURL = vi.fn(() => "blob:mock");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
    render(<QueryBuilderPage client={client} onOpenNode={() => {}} />);
    addCondition(/^Class/);
    addNodeViaPicker("Add class", "City");
    await waitFor(() => expect(dslField().value).toBe("class:City"));
    fireEvent.click(screen.getByRole("button", { name: "Download AST" }));
    expect(createObjectURL).toHaveBeenCalled();
    await screen.findByText(/downloaded as notees-query\.json/);
  });
});

describe("QueryBuilderPage — the deep-link seeds", () => {
  it("?q= parses the DSL into an editable draft", async () => {
    const client = await seedClient();
    await seedCity(client);
    render(<QueryBuilderPage client={client} onOpenNode={() => {}} initialDsl="class:City" />);
    // The row is there, announced with its resolved value…
    expect(screen.getByRole("group", { name: "Class — contains City" })).toBeInTheDocument();
    // …the DSL round-trips canonically…
    expect(dslField().value).toBe("class:City");
    // …and the run answers.
    await screen.findByText("Paris");
  });

  it("an unparseable ?q= fails loud and starts empty — the seed is never half-applied", async () => {
    const client = await seedClient();
    render(
      <QueryBuilderPage client={client} onOpenNode={() => {}} initialDsl="class:NoSuchClass" />,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("did not parse");
    expect(screen.getByText("Set a query to see results.")).toBeInTheDocument();
  });

  it("an in-subset ?ast= opens as an editable draft", async () => {
    const client = await seedClient();
    const city = await seedCity(client);
    const ast: QueryAst = {
      version: 2,
      scope: { type: "entire_workspace" },
      root: {
        type: "group",
        logic: "and",
        children: [{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [city] } }],
      },
    };
    render(
      <QueryBuilderPage client={client} onOpenNode={() => {}} initialAst={JSON.stringify(ast)} />,
    );
    expect(screen.getByRole("group", { name: "Class — contains City" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add condition" })).toBeInTheDocument();
    await screen.findByText("Paris");
  });

  it("an invalid-JSON ?ast= fails loud and starts empty", async () => {
    const client = await seedClient();
    render(
      <QueryBuilderPage client={client} onOpenNode={() => {}} initialAst="{not json" />,
    );
    expect(screen.getByRole("alert").textContent).toContain("not valid JSON");
    expect(screen.getByText("Set a query to see results.")).toBeInTheDocument();
  });

  it("an out-of-subset ?ast= opens the read-only register — never a lossy form", async () => {
    const client = await seedClient();
    const city = await seedCity(client);
    const sortedAst: QueryAst = {
      version: 2,
      scope: { type: "entire_workspace" },
      root: {
        type: "group",
        logic: "and",
        children: [{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [city] } }],
      },
      sort: [{ field: "name", dir: "asc" }],
    };
    render(
      <QueryBuilderPage
        client={client}
        onOpenNode={() => {}}
        initialAst={JSON.stringify(sortedAst)}
      />,
    );
    // The explanation names the sort; NO builder form renders.
    const note = screen.getByText(/can’t edit this query without losing conditions/);
    expect(note.textContent).toContain("sort");
    expect(screen.queryByRole("button", { name: "Add condition" })).toBeNull();
    // The verbatim AST is on screen…
    const raw = screen.getByLabelText("Query AST (read-only)");
    expect(raw.textContent).toContain('"sort"');
    // …the query still runs…
    await screen.findByText("Paris");
    // …and the take-away actions carry it untouched.
    expect(screen.getByRole("button", { name: "Copy AST" })).toHaveProperty("disabled", false);
    // "Start a new query" leaves the read-only register for an empty draft.
    fireEvent.click(screen.getByRole("button", { name: "Start a new query" }));
    expect(screen.getByRole("button", { name: "Add condition" })).toBeInTheDocument();
    expect(screen.getByText("Set a query to see results.")).toBeInTheDocument();
  });
});