/**
 * PB1 broken-mention rendering (2026-12-01): a mention whose target is
 * trashed or permanently deleted keeps its reference visible and honest —
 * the raw id (or the resolved name for a trashed target) with the broken
 * affordance, never a healthy-looking link and never a silently empty chip.
 * A missing target (no row at all) drops the navigation gesture; a trashed
 * one keeps it. Unwired projections (no resolveLinkState) render exactly
 * the pre-existing look.
 */

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";

import { InlineTokens } from "../src/ui/InlineTokens.js";

const TARGET_ID = "0192a000-0000-7000-8000-00000000dead";

describe("InlineTokens broken mentions (PB1)", () => {
  it("a missing target renders the raw id with the broken affordance and no navigation", () => {
    const onOpenNode = vi.fn();
    const { container } = render(
      <InlineTokens
        tokens={[{ type: "mention", targetNodeId: TARGET_ID, linkId: "link-1" }]}
        resolveName={() => null}
        resolveFullTitle={() => null}
        resolveLinkState={() => "missing"}
        onOpenNode={onOpenNode}
      />,
    );
    const broken = container.querySelector(".nt-link--broken")!;
    expect(broken).not.toBeNull();
    expect(broken.textContent).toBe(TARGET_ID);
    expect(broken.getAttribute("title")).toBe(TARGET_ID);
    // No navigation gesture: not a button, and clicking fires nothing.
    expect(container.querySelector("button")).toBeNull();
    fireEvent.click(broken);
    expect(onOpenNode).not.toHaveBeenCalled();
  });

  it("a trashed target keeps its resolved name and navigation, wearing the broken affordance", () => {
    const onOpenNode = vi.fn();
    const { container } = render(
      <InlineTokens
        tokens={[{ type: "mention", targetNodeId: TARGET_ID, linkId: "link-1" }]}
        resolveName={() => "Old page"}
        resolveFullTitle={() => "Old page"}
        resolveLinkState={() => "trashed"}
        onOpenNode={onOpenNode}
      />,
    );
    const chip = container.querySelector("button.nt-link.nt-link--broken")!;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toBe("Old page");
    // The raw id stays visible on the tooltip.
    expect(chip.getAttribute("title")).toBe(TARGET_ID);
    fireEvent.click(chip);
    expect(onOpenNode).toHaveBeenCalledWith(TARGET_ID);
  });

  it("a customLabel still wins on a missing target", () => {
    const { container } = render(
      <InlineTokens
        tokens={[{ type: "mention", targetNodeId: TARGET_ID, customLabel: "the Republic" }]}
        resolveName={() => null}
        resolveLinkState={() => "missing"}
      />,
    );
    const broken = container.querySelector(".nt-link--broken")!;
    expect(broken.textContent).toBe("the Republic");
    expect(broken.getAttribute("title")).toBe(TARGET_ID);
  });

  it("a live target renders the ordinary link; an unwired resolver never breaks", () => {
    const { container } = render(
      <InlineTokens
        tokens={[{ type: "mention", targetNodeId: TARGET_ID }]}
        resolveName={() => "Live page"}
        resolveLinkState={() => "live"}
        onOpenNode={() => {}}
      />,
    );
    expect(container.querySelector(".nt-link--broken")).toBeNull();
    expect(container.querySelector("button.nt-link")!.textContent).toBe("Live page");

    const unwired = render(
      <InlineTokens
        tokens={[{ type: "mention", targetNodeId: TARGET_ID }]}
        resolveName={() => "Live page"}
        onOpenNode={() => {}}
      />,
    );
    expect(unwired.container.querySelector(".nt-link--broken")).toBeNull();
  });
});
