/**
 * Query-builder acceptance probes (the filters/queries proposal's builder-
 * view slice) — the accessibility/state register of the visual builder,
 * honest about what jsdom can and cannot prove:
 *
 *  - KEYBOARD: jsdom synthesizes no click from Enter/Space on a native
 *    button, so the probes assert the PLATFORM contract (every actionable
 *    is a native button/input — Enter/Space activation is the browser's)
 *    plus the tab-order contract (no positive tabindex anywhere, so DOM
 *    order IS the tab order: head switches → condition rows → add
 *    affordance), and they drive the REAL keyboard path the add-condition
 *    panel implements (ArrowDown/Enter on the document) to build end to
 *    end. Escape rides the overlay stack's document listener — fully
 *    testable here.
 *  - ANNOUNCEMENTS: role="alert" on validation errors, role="status" on
 *    the note registers, and role="group" + aria-label on every condition
 *    row naming field/operator/value — all DOM attributes jsdom sees.
 *  - TRUNCATION: the full-text tooltip (title) is a DOM attribute; the
 *    ellipsis itself is CSS — the probe pins the stylesheet contract
 *    (overflow/text-overflow on the label rules), because jsdom computes
 *    no layout.
 *  - MOBILE: jsdom has no layout engine, so a pixel-true
 *    no-horizontal-scroll verdict needs a real browser; the probe renders
 *    at a narrow width to prove the surface composes, and pins the CSS
 *    wrapping contract (flex-wrap + min-width guards) in the stylesheets.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";

// The stylesheet contracts are read from source: the web build aliases
// node:fs to a browser shim and vitest's css pipeline stubs `.css?raw`
// imports, so the probe reaches the real fs through process.getBuiltinModule
// (Node 22 — untouched by the bundler aliases; test-only).
const nodeFs = (
  process as unknown as { getBuiltinModule(name: "fs"): typeof import("node:fs") }
).getBuiltinModule("fs");
const BUILDER_CSS = nodeFs.readFileSync(
  "src/features/collection/FilterBlockBuilder.css",
  "utf8",
);
const PAGE_CSS = nodeFs.readFileSync("src/ui/QueryBuilderPage.css", "utf8");

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import type { Condition, Group } from "@notees/query";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { FilterBlockBuilder } from "../src/features/collection/FilterBlockBuilder.js";
import { conditionSummary } from "../src/features/collection/filterBlockModel.js";
import type { BuilderFacts } from "../src/features/collection/builderFacts.js";
import { QueryBuilderPage } from "../src/ui/QueryBuilderPage.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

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

const EMPTY: Group = { type: "group", logic: "and", children: [] };

/** The builder under test, holding its own draft like the hosts do. */
function BuilderHarness({ client, initial = EMPTY }: { client: WorkspaceClient; initial?: Group }) {
  const [group, setGroup] = useState<Group>(initial);
  return <FilterBlockBuilder client={client} group={group} onChange={setGroup} />;
}

/** The builder's add menu → pick one entry by label (the menu portals to body). */
function addCondition(scope: HTMLElement, label: RegExp): void {
  fireEvent.click(within(scope).getByRole("button", { name: "Add condition" }));
  const menu = document.querySelector(".btn-panel") as HTMLElement;
  fireEvent.click(within(menu).getByRole("menuitem", { name: label }));
}

/** One stylesheet rule's body (the truncation/wrapping contract probes). */
function cssRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (match === null || match[1] === undefined) throw new Error(`no rule for ${selector}`);
  return match[1];
}

// --- keyboard-only building -----------------------------------------------------

describe("acceptance: keyboard-only building", () => {
  it("the whole build path rides native controls in a sane tab order", async () => {
    const client = await seedClient();
    const { container } = render(<BuilderHarness client={client} />);
    const builder = container.querySelector(".nt-fb") as HTMLElement;

    // Seed two rows so the order contract has substance.
    addCondition(builder, /^Content/);
    addCondition(builder, /^Cover/);

    const focusables = Array.from(
      builder.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href], [tabindex]"),
    ).filter((el) => el.tabIndex >= 0 && !el.hasAttribute("disabled"));
    expect(focusables.length).toBeGreaterThan(0);
    for (const el of focusables) {
      // No positive tabindex anywhere: DOM order IS the tab order.
      expect(el.tabIndex).toBeLessThanOrEqual(0);
      // Every actionable is a NATIVE control — Enter/Space activation is
      // the platform's (jsdom cannot synthesize it; a div-with-onClick
      // would strand keyboard users and this probe fails on one).
      expect(["BUTTON", "INPUT", "TEXTAREA", "SELECT"]).toContain(el.tagName);
    }
    // The head switches lead, the condition rows follow, the add
    // affordance trails — the visual register's order.
    const firstRowControl = focusables.findIndex((el) => el.closest(".nt-fb-block__row") !== null);
    const addIndex = focusables.findIndex((el) => el.textContent?.includes("Add condition"));
    const headIndex = focusables.findIndex((el) => el.closest(".nt-fb__head") !== null);
    expect(headIndex).toBe(0);
    expect(firstRowControl).toBeGreaterThan(headIndex);
    expect(addIndex).toBeGreaterThan(firstRowControl);
  });

  it("builds a condition end to end with the panel's real key path (arrows + Enter)", async () => {
    const client = await seedClient();
    const { container } = render(<BuilderHarness client={client} />);
    const builder = container.querySelector(".nt-fb") as HTMLElement;

    // Open the add menu and take the FIRST entry (Class) with Enter — the
    // panel's document-level keyboard contract, no pointer involved.
    fireEvent.click(within(builder).getByRole("button", { name: "Add condition" }));
    expect(document.querySelector(".btn-panel")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Enter" });
    expect(document.querySelector(".btn-panel")).toBeNull();
    expect(screen.getByRole("group", { name: "Class — contains no nodes picked yet" })).toBeInTheDocument();

    // ArrowDown moves the selection: the SECOND entry (Type) joins.
    fireEvent.click(within(builder).getByRole("button", { name: "Add condition" }));
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(screen.getByRole("group", { name: "Type — is a class" })).toBeInTheDocument();

    // DOM order mirrors the build order (the tab-order contract above).
    const rows = Array.from(builder.querySelectorAll(".nt-fb-block__row"));
    expect(rows[0]!.getAttribute("aria-label")).toContain("Class");
    expect(rows[1]!.getAttribute("aria-label")).toContain("Type");
  });

  it("Escape closes the add menu and the operator dropdown (the overlay stack)", async () => {
    const client = await seedClient();
    const { container } = render(<BuilderHarness client={client} />);
    const builder = container.querySelector(".nt-fb") as HTMLElement;
    addCondition(builder, /^Content/);

    // The add menu.
    fireEvent.click(within(builder).getByRole("button", { name: "Add condition" }));
    expect(document.querySelector(".btn-panel")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".btn-panel")).toBeNull();

    // The operator dropdown (the row's selection column).
    fireEvent.click(within(builder).getByLabelText("Operator"));
    expect(document.querySelector(".dropdown-menu--portal")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".dropdown-menu--portal")).toBeNull();
  });
});

// --- validation-error announcement ------------------------------------------------

describe("acceptance: validation-error announcement", () => {
  it("the raw register's apply failure is a role=alert, cleared by the next edit", async () => {
    const client = await seedClient();
    const { container } = render(<BuilderHarness client={client} />);
    const builder = container.querySelector(".nt-fb") as HTMLElement;

    fireEvent.click(within(builder).getByRole("radio", { name: "Raw AST" }));
    const editor = within(builder).getByLabelText("Query AST (JSON)");
    fireEvent.change(editor, { target: { value: "{not json" } });
    fireEvent.click(within(builder).getByRole("button", { name: "Apply" }));
    const alert = within(builder).getByRole("alert");
    expect(alert.textContent).toContain("Invalid JSON");

    // A schema-valid group applies: the alert clears…
    fireEvent.change(editor, {
      target: {
        value: JSON.stringify({
          type: "group",
          logic: "and",
          children: [{ type: "content", op: "contains", value: "hello" }],
        }),
      },
    });
    fireEvent.click(within(builder).getByRole("button", { name: "Apply" }));
    expect(within(builder).queryByRole("alert")).toBeNull();
    // …and back in the blocks view the applied row renders, announced.
    fireEvent.click(within(builder).getByRole("radio", { name: "Blocks" }));
    expect(screen.getByRole("group", { name: "Content — contains “hello”" })).toBeInTheDocument();
  });
});

// --- the empty-group state ----------------------------------------------------------

describe("acceptance: the empty-group state", () => {
  it("a fresh nested group names its emptiness (count + placeholder), the root stays bare", async () => {
    const client = await seedClient();
    const { container } = render(<BuilderHarness client={client} />);
    const builder = container.querySelector(".nt-fb") as HTMLElement;

    // The root is NOT a group: no placeholder there.
    expect(within(builder).queryByText("No conditions in this group")).toBeNull();

    addCondition(builder, /All of \(AND\)/);
    expect(within(builder).getByText("No conditions in this group")).toBeInTheDocument();
    expect(within(builder).getByText("Empty group")).toBeInTheDocument();
    // The way out is keyboard-reachable like everything else.
    const remove = within(builder).getByRole("button", { name: "Remove group" });
    expect(remove.tagName).toBe("BUTTON");
    fireEvent.click(remove);
    expect(within(builder).queryByText("No conditions in this group")).toBeNull();
  });
});

// --- long-label truncation: the row rides the compact register ----------------------

describe("acceptance: truncation on the compact row", () => {
  it("the row's type is an editable dropdown naming the family", async () => {
    const client = await seedClient();
    const { container } = render(<BuilderHarness client={client} />);
    const builder = container.querySelector(".nt-fb") as HTMLElement;
    addCondition(builder, /^Structural role/);
    // The owner ruling: the TYPE column is a real dropdown (the kind change
    // rebuilds the row) — a button with the listbox popup, naming the family.
    const type = within(builder).getByLabelText("Condition type");
    expect(type.getAttribute("aria-haspopup")).toBe("listbox");
    expect(type.textContent).toContain("Structural role");
  });

  it("the stylesheet pins the compact-row contract (jsdom computes no layout)", () => {
    // The row's dropdown triggers step the kit's min-h-touch floor down to
    // the row height — the type and operator columns align with the boxed
    // Input and the pills.
    const trigger = cssRule(BUILDER_CSS, ".nt-fb-block .select-trigger");
    expect(trigger).toContain("min-height: var(--height-md)");
    // The row contract: ONE visual line — nowrap, with the single designed
    // fallback at narrow containers (the value column drops to a full-width
    // second line, never a chaotic per-column wrap).
    const row = cssRule(BUILDER_CSS, ".nt-fb-block__row");
    expect(row).toContain("flex-wrap: nowrap");
    expect(BUILDER_CSS).toContain("@container (max-width: 28rem)");
    // The pill cluster's one-line contract + the explicit expansion.
    const cluster = cssRule(BUILDER_CSS, ".nt-fb-multipick");
    expect(cluster).toContain("flex-wrap: nowrap");
    expect(cluster).toContain("overflow: hidden");
    const expanded = cssRule(BUILDER_CSS, ".nt-fb-multipick--expanded");
    expect(expanded).toContain("flex-wrap: wrap");
    // The node-pick trigger's label truncates the same way.
    const nodepick = cssRule(BUILDER_CSS, ".nt-fb-nodepick__label");
    expect(nodepick).toContain("text-overflow: ellipsis");
    expect(nodepick).toContain("overflow: hidden");
  });
});

// --- screen-reader condition announcements ------------------------------------------

describe("acceptance: condition-row announcements (field/operator/value)", () => {
  it("every row is a labelled group; values resolve to names, not ids", async () => {
    const client = await seedClient();
    const city = await client.createClass("City");
    await client.createObject({ isEmbedded: false, name: "Paris", classIds: [city] });
    const { container } = render(<BuilderHarness client={client} />);
    const builder = container.querySelector(".nt-fb") as HTMLElement;

    addCondition(builder, /^Class/);
    fireEvent.click(within(builder).getByRole("button", { name: "Add class" }));
    fireEvent.change(screen.getByLabelText("Search..."), { target: { value: "City" } });
    fireEvent.click(
      document.querySelector(
        ".node-result-item:not(.node-result-item--create):not(.node-result-item--date)",
      )!,
    );
    expect(screen.getByRole("group", { name: "Class — contains City" })).toBeInTheDocument();

    addCondition(builder, /^Content/);
    fireEvent.change(within(builder).getByLabelText("Content"), { target: { value: "hello" } });
    expect(screen.getByRole("group", { name: "Content — contains “hello”" })).toBeInTheDocument();

    addCondition(builder, /^Cover/);
    expect(screen.getByRole("group", { name: "Cover — is set" })).toBeInTheDocument();
  });

  it("the summary names every family honestly (the pure register)", () => {
    const CLS = "0192f000-0000-7000-8000-0000000000a1";
    const SCHEMA = "0192f000-0000-7000-8000-0000000000c3";
    const facts: BuilderFacts = {
      classes: [],
      boundProperties: [
        { id: SCHEMA, name: "year", type: "number", options: null, targetClassFilter: null },
      ],
      numericProperties: [{ id: SCHEMA, name: "year", type: "number" }],
      classNames: new Map([[CLS, "City"]]),
      propertyNames: new Map([[SCHEMA, "year"]]),
    };
    const noNode = () => undefined;
    const cases: Array<[Condition, boolean, string]> = [
      [
        { type: "member", family: "class", op: "in", target: { mode: "ids", ids: [CLS] } },
        false,
        "Class — contains City",
      ],
      [
        { type: "member", family: "class", op: "not-in", target: { mode: "ids", ids: [CLS] } },
        false,
        "Class — does not contain City",
      ],
      [
        {
          type: "member",
          family: "links",
          op: "in",
          target: { mode: "query", root: { type: "group", logic: "and", children: [] } },
        },
        false,
        "Links — contains a nested query",
      ],
      [
        { type: "member", family: "parent", op: "in", target: { mode: "self" } },
        false,
        "Parent — is this page",
      ],
      [{ type: "content", op: "contains", value: "hello" }, true, "Content — does not contain “hello”"],
      [{ type: "content", op: "exists" }, false, "Content — is set"],
      [{ type: "content", op: "contains", value: "" }, false, "Content — contains no text yet"],
      [
        { type: "property", schemaId: SCHEMA, op: "between", from: 1900, to: 1950 },
        false,
        "Property year — is between 1900 and 1950",
      ],
      [{ type: "property", schemaId: SCHEMA, op: "gt", value: 1900 }, false, "Property year — > 1900"],
      [{ type: "property", schemaId: "", op: "eq", value: "" }, false, "Property (none picked) — is"],
      [{ type: "date", field: "created", op: "within", period: "this_week" }, false, "Created — is within this week"],
      [{ type: "date", field: "updated", op: "after", timestamp: "2026-01-01" }, false, "Edited — after 2026-01-01"],
      [{ type: "nodeField", field: "isClass", op: "eq", value: "true" }, false, "Type — is a class"],
      [{ type: "nodeField", field: "isEmbedded", op: "eq", value: "false" }, false, "Structural role — is page"],
      [{ type: "nodeField", field: "bannerAsset", op: "exists" }, true, "Banner — is not set"],
    ];
    for (const [condition, negated, expected] of cases) {
      expect(conditionSummary(condition, negated, facts, noNode)).toBe(expected);
    }
  });
});

// --- the mobile-viewport layout probe -------------------------------------------------

describe("acceptance: the narrow-viewport contract", () => {
  it("the surface composes at phone width (every control still renders)", async () => {
    const client = await seedClient();
    render(
      <div style={{ width: "360px" }}>
        <QueryBuilderPage client={client} onOpenNode={() => {}} />
      </div>,
    );
    // jsdom computes no layout — what this proves is the surface composes
    // whole at a narrow width (nothing conditional drops out); the wrapping
    // contract below is what keeps it scroll-free in a real browser.
    expect(screen.getByRole("button", { name: "Add condition" })).toBeInTheDocument();
    expect(screen.getByLabelText("Canonical query DSL")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy AST" })).toBeInTheDocument();
    expect(screen.getByText("Set a query to see results.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Results")).toBeInTheDocument());
  });

  it("the stylesheets pin the no-horizontal-scroll contract", () => {
    // The owner ruling: the row is ONE visual line — nowrap, the columns
    // shrink (type/operator truncate with the kit trigger's ellipsis, the
    // value column flexes and its pill cluster collapses behind a "+N"
    // pill) and the single designed fallback at narrow containers drops the
    // value column to a full-width second line. No horizontal scroll, ever.
    const row = cssRule(BUILDER_CSS, ".nt-fb-block__row");
    expect(row).toContain("flex-wrap: nowrap");
    expect(cssRule(BUILDER_CSS, ".nt-fb-block__type")).toContain("min-width: 0");
    expect(cssRule(BUILDER_CSS, ".nt-fb-block__operator")).toContain("min-width: 0");
    expect(cssRule(BUILDER_CSS, ".nt-fb-multipick")).toContain("overflow: hidden");
    expect(BUILDER_CSS).toContain("@container (max-width: 28rem)");
    expect(cssRule(BUILDER_CSS, ".nt-fb-group")).toContain("min-width: 0");
    // The page's own rows wrap; the content column caps by token, never by
    // a fixed width; the read-only AST wraps long lines instead of
    // scrolling sideways.
    expect(cssRule(PAGE_CSS, ".nt-qb__content")).toContain("max-width: var(--layout-size-13xl)");
    expect(cssRule(PAGE_CSS, ".nt-qb__dsl-row")).toContain("flex-wrap: wrap");
    expect(cssRule(PAGE_CSS, ".nt-qb__actions")).toContain("flex-wrap: wrap");
    expect(cssRule(PAGE_CSS, ".nt-qb__raw")).toContain("overflow-wrap: anywhere");
    expect(cssRule(PAGE_CSS, ".nt-qb__raw")).toContain("white-space: pre-wrap");
  });
});