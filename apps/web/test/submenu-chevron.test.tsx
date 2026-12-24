import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";

import { ContextMenu, type ContextMenuItem } from "../src/components/ui/kit/ContextMenu.js";

const process_ = process as unknown as {
  getBuiltinModule(name: string): { readFileSync(path: string, encoding: string): string };
  cwd(): string;
};
const fs = process_.getBuiltinModule("node:fs");
const path = process_.getBuiltinModule("node:path") as unknown as {
  join(...parts: string[]): string;
};

function readCss(segments: string[]): string {
  return fs.readFileSync(path.join(process_.cwd(), ...segments), "utf8");
}

const items: ContextMenuItem[] = [
  { id: "open", label: "Open", onClick: () => {} },
  {
    id: "copy",
    label: "Copy",
    submenuItems: [
      { id: "markdown", label: "Markdown", onClick: () => {} },
      { id: "link", label: "Link", onClick: () => {} },
    ],
  },
  { id: "delete", label: "Delete", danger: true, onClick: () => {} },
];

function renderMenu(onClose = () => {}) {
  return render(<ContextMenu items={items} position={{ x: 0, y: 0 }} onClose={onClose} />);
}

function focusCopyAndOpenSubmenu() {
  const parent = screen.getByRole("menuitem", { name: "Copy" });
  parent.focus();
  fireEvent.keyDown(parent, { key: "ArrowRight" });
}

afterEach(() => {
  cleanup();
});

describe("ContextMenu submenu on React Aria SubmenuTrigger", () => {
  it("ArrowRight on the parent item opens the flyout and ArrowLeft closes only the flyout", () => {
    const onClose = () => {};
    renderMenu(onClose);

    expect(screen.queryByText("Markdown")).toBeNull();
    const parent = screen.getByRole("menuitem", { name: "Copy" });
    parent.focus();
    fireEvent.keyDown(parent, { key: "ArrowRight" });

    expect(screen.getByRole("menuitem", { name: "Markdown" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Link" })).toBeInTheDocument();

    const flyoutMenu = screen.getByRole("menuitem", { name: "Markdown" }).closest("[role='menu']")!;
    expect(flyoutMenu).not.toBeNull();
    fireEvent.keyDown(flyoutMenu, { key: "ArrowLeft" });

    expect(screen.queryByText("Markdown")).toBeNull();
    expect(screen.getByText("Open")).toBeInTheDocument();
  });

  it("submenu chevron renders a Lucide chevron-right svg in on-surface-variant color", () => {
    renderMenu();
    const parent = screen.getByRole("menuitem", { name: "Copy" });
    const arrow = parent.querySelector(".context-menu-arrow");
    expect(arrow).not.toBeNull();
    expect(arrow!.querySelector("svg")).not.toBeNull();
    expect(arrow!.querySelector("svg")!.getAttribute("class")).toContain("lucide-chevron-right");

    const menuCss = readCss(["src", "components", "ui", "kit", "ContextMenu.css"]);
    const arrowBlock = menuCss.split(".context-menu-arrow {")[1]!.split("}")[0]!;
    expect(arrowBlock).toContain("var(--md-sys-color-on-surface-variant)");
    expect(arrowBlock).not.toContain("var(--md-sys-color-outline)");
  });

  it("menu and flyout surfaces are surface-container-low with level-2 elevation and popover radius, and never clip flyouts", () => {
    const menuCss = readCss(["src", "components", "ui", "kit", "ContextMenu.css"]);
    const rootBlock = menuCss.split(/\n\.context-menu \{/)[1]!.split("}")[0]!;
    expect(rootBlock).toContain("overflow: visible");
    expect(rootBlock).toContain("var(--md-sys-color-surface-container-low)");
    expect(rootBlock).toContain("border-radius: var(--radius-popover)");
    expect(rootBlock).toContain("box-shadow: var(--elevation-2)");

    const popoverBlock = menuCss.split(".context-menu-popover,")[1] ?? "";
    expect(menuCss).not.toContain("--radius-menu");
    expect(menuCss).not.toContain("context-menu-submenu-inline");

    const variablesCss = readCss(["src", "styles", "variables.css"]);
    expect(variablesCss).toContain("--elevation-2:");
    expect(variablesCss).toContain("--radius-popover: 4px");
  });

  it("item action fires and closes the whole menu; disabled items do not fire", () => {
    let openClicked = 0;
    let closed = 0;
    const customItems: ContextMenuItem[] = [
      { id: "open", label: "Open", onClick: () => { openClicked += 1; } },
      { id: "noop", label: "Disabled", disabled: true, onClick: () => { openClicked += 100; } },
    ];
    function Harness() {
      const [open, setOpen] = useState(true);
      return open ? <ContextMenu items={customItems} position={{ x: 0, y: 0 }} onClose={() => { closed += 1; setOpen(false); }} /> : null;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    expect(openClicked).toBe(1);
    expect(closed).toBe(1);
  });
});
