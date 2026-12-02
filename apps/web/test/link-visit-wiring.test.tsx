/**
 * Link-visit wiring: clicking a linkId-bearing mention records one visit in
 * the device-local overlay (SCHEMA.md "Link analytics"); anonymous mentions
 * navigate without recording.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";

import { configureLinkVisits, getLinkVisitStats } from "../src/core/link-visits.js";
import { InlineTokens } from "../src/ui/InlineTokens.js";

const WS = "01933f6a-0000-7000-8000-0000000000cc";
const TARGET_ID = "01933f6a-0000-7000-8000-0000000000d1";
const LINK_ID = "01933f6a-0000-7000-8000-0000000000d2";

beforeEach(() => {
  localStorage.clear();
  configureLinkVisits(WS);
});

describe("mention click → link-visit overlay", () => {
  it("records one visit for a linkId-bearing mention and still navigates", () => {
    const onOpenNode = vi.fn();
    const { container } = render(
      <InlineTokens
        tokens={[{ type: "mention", targetNodeId: TARGET_ID, linkId: LINK_ID }]}
        resolveFullTitle={() => "Target"}
        onOpenNode={onOpenNode}
      />,
    );
    fireEvent.click(container.querySelector("button.nt-link")!);
    expect(onOpenNode).toHaveBeenCalledWith(TARGET_ID);
    expect(getLinkVisitStats(LINK_ID)?.count).toBe(1);
  });

  it("an anonymous mention navigates without recording anything", () => {
    const onOpenNode = vi.fn();
    const { container } = render(
      <InlineTokens
        tokens={[{ type: "mention", targetNodeId: TARGET_ID }]}
        resolveFullTitle={() => "Target"}
        onOpenNode={onOpenNode}
      />,
    );
    fireEvent.click(container.querySelector("button.nt-link")!);
    expect(onOpenNode).toHaveBeenCalledWith(TARGET_ID);
    expect(localStorage.getItem(`notees.linkVisits.v1.${WS}`)).toBeNull();
  });
});
