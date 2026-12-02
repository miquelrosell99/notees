/**
 * builderSupport + the preservation law (the filters/queries proposal,
 * slice 2): the visual builder's versioned subset is explicit, an
 * unsupported stored AST is NEVER overwritten from the block builder (no
 * Apply write path — every condition is preserved), and the surface explains
 * why form editing is unavailable.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import type { ContentAst } from "@notees/protocol";
import type { QueryAst } from "@notees/query";
import { SYSTEM_CLASS_UUIDS } from "@notees/domain";

import { analyzeBuilderSupport } from "../src/features/collection/builderSupport.js";
import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { PageView } from "../src/ui/PageView.js";

// --- the analyzer units --------------------------------------------------------------

const BASE: QueryAst = {
  version: 2,
  scope: { type: "entire_workspace" },
  root: { type: "group", logic: "and", children: [] },
};

describe("analyzeBuilderSupport", () => {
  it("a bare condition group is editable", () => {
    expect(analyzeBuilderSupport(BASE)).toEqual({ editable: true });
  });

  it("every condition type stays editable (the row model covers the grammar)", () => {
    const ast: QueryAst = {
      ...BASE,
      root: {
        type: "group",
        logic: "and",
        children: [
          { type: "member", family: "childPath", op: "in", target: { mode: "self" } },
          { type: "content", op: "fts", value: "hello" },
          { type: "name", op: "eq", value: "exact" },
          { type: "property", schemaId: "0192f000-0000-7000-8000-0000000000c3", op: "between", from: 1, to: 2 },
          { type: "date", field: "created", op: "within", period: "today" },
          { type: "nodeField", field: "coverAsset", op: "exists" },
          { type: "not", child: { type: "group", logic: "or", children: [] } },
        ],
      },
    };
    expect(analyzeBuilderSupport(ast)).toEqual({ editable: true });
  });

  it("a non-workspace scope is unsupported, with the reason named", () => {
    const support = analyzeBuilderSupport({ ...BASE, scope: { type: "pages" } });
    expect(support.editable).toBe(false);
    if (!support.editable) {
      expect(support.reasons.join(" ")).toContain("pages scope");
    }
  });

  it("a sort is unsupported", () => {
    const support = analyzeBuilderSupport({ ...BASE, sort: [{ field: "name", dir: "asc" }] });
    expect(support.editable).toBe(false);
    if (!support.editable) expect(support.reasons.join(" ")).toContain("sort");
  });

  it("an aggregation is unsupported", () => {
    const support = analyzeBuilderSupport({
      ...BASE,
      aggregation: { dimensions: [], measures: [{ function: "count" }] },
    });
    expect(support.editable).toBe(false);
    if (!support.editable) expect(support.reasons.join(" ")).toContain("aggregation");
  });

  it("an invalid AST is unsupported and points at the raw register", () => {
    const support = analyzeBuilderSupport({ version: 1 });
    expect(support.editable).toBe(false);
    if (!support.editable) expect(support.reasons.join(" ")).toContain("raw register");
  });
});

// --- the preservation law on the query-node surface ---------------------------------------

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const QUERY_CLASS_ID = SYSTEM_CLASS_UUIDS.query;

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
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

function queryToken(queryAst: unknown): ContentAst {
  return [{ type: "query", queryAst }] as unknown as ContentAst;
}

function querySection(container: HTMLElement): HTMLElement {
  const section = container.querySelector(".nt-query-node");
  if (section === null) throw new Error("no query node section rendered");
  return section as HTMLElement;
}

function openBuilder(container: HTMLElement): HTMLElement {
  const section = querySection(container);
  fireEvent.click(within(section).getByRole("button", { name: "Structured filters" }));
  const panel = document.querySelector(".nt-node-collection-toolbar__panel");
  if (panel === null) throw new Error("no structured builder panel open");
  return panel as HTMLElement;
}

function addCondition(scope: HTMLElement, label: RegExp): void {
  fireEvent.click(within(scope).getByRole("button", { name: "Add condition" }));
  const menu = document.querySelector(".btn-panel") as HTMLElement;
  fireEvent.click(within(menu).getByRole("menuitem", { name: label }));
}

describe("the preservation law: an unsupported stored AST is never overwritten", () => {
  it("a sorted stored AST withholds Apply, explains why, and survives a composed draft untouched", async () => {
    const client = await seedClient();
    const city = await client.createClass("City");
    await client.createObject({ isEmbedded: false, name: "Paris", classIds: [city] });
    const host = await client.createObject({ isEmbedded: false, name: "Host" });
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
    const block = await client.createObject({
      parentId: host,
      classIds: [QUERY_CLASS_ID],
      contentAst: queryToken(sortedAst),
    });

    const { container } = render(<PageView client={client} pageId={host} />);
    await screen.findByText("Paris");

    // The explanation renders beside the toolbar, naming the sort.
    const note = querySection(container).querySelector(".nt-query-node__builder-note");
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain("sort");
    expect(note!.textContent).toContain("raw register");

    // Compose a draft: the Apply commit is NOT offered (no write path).
    const panel = openBuilder(container);
    addCondition(panel, /^Content/);
    fireEvent.change(within(panel).getByLabelText("Content"), { target: { value: "capital" } });
    expect(within(panel).queryByRole("button", { name: /Apply to/ })).toBeNull();

    // The stored AST is byte-identical — every condition (and the sort)
    // preserved.
    const token = client.getNode(block)!.contentAst[0] as unknown as { queryAst: QueryAst };
    expect(token.queryAst).toEqual(sortedAst);
  });

  it("an aggregated stored AST is refused the same way", async () => {
    const client = await seedClient();
    await client.createObject({ isEmbedded: false, name: "Paris" });
    const host = await client.createObject({ isEmbedded: false, name: "Host" });
    const aggregateAst: QueryAst = {
      version: 2,
      scope: { type: "entire_workspace" },
      root: { type: "group", logic: "and", children: [] },
      aggregation: { dimensions: [{ kind: "isClass" }], measures: [{ function: "count" }] },
    };
    await client.createObject({
      parentId: host,
      classIds: [QUERY_CLASS_ID],
      contentAst: queryToken(aggregateAst),
    });

    const { container } = render(<PageView client={client} pageId={host} />);
    // The aggregate grid renders counts, not rows — wait for the note itself.
    await waitFor(() => {
      expect(querySection(container).querySelector(".nt-query-node__builder-note")).not.toBeNull();
    });
    const note = querySection(container).querySelector(".nt-query-node__builder-note");
    expect(note!.textContent).toContain("aggregation");
  });

  it("a supported stored AST offers Apply and shows no note", async () => {
    const client = await seedClient();
    const city = await client.createClass("City");
    await client.createObject({ isEmbedded: false, name: "Paris", classIds: [city] });
    const host = await client.createObject({ isEmbedded: false, name: "Host" });
    await client.createObject({
      parentId: host,
      classIds: [QUERY_CLASS_ID],
      contentAst: queryToken({
        version: 2,
        scope: { type: "entire_workspace" },
        root: {
          type: "group",
          logic: "and",
          children: [{ type: "member", family: "class", op: "in", target: { mode: "ids", ids: [city] } }],
        },
      }),
    });

    const { container } = render(<PageView client={client} pageId={host} />);
    await screen.findByText("Paris");
    expect(querySection(container).querySelector(".nt-query-node__builder-note")).toBeNull();
    const panel = openBuilder(container);
    addCondition(panel, /^Content/);
    fireEvent.change(within(panel).getByLabelText("Content"), { target: { value: "capital" } });
    await act(async () => {
      expect(within(panel).getByRole("button", { name: "Apply to Default" })).not.toBeNull();
    });
  });
});
