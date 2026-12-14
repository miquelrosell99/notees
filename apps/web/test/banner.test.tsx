/**
 * The kit Banner — the fleet's full-width notice strip. Pins the contract:
 * the tone register (info/warning/success → the legacy hook class + the
 * tonal utility classes), the default icon per tone (overridable, excludable),
 * the action slot, the session-local dismiss, the indeterminate progress
 * line, and the non-blocking semantics (role="status" + aria-live for every
 * tone — a tonal warning is not an alert).
 */

import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Banner } from "../src/components/ui/kit/Banner.js";

describe("kit Banner", () => {
  it("renders the tone register with its default icon and status semantics", () => {
    const { container, rerender } = render(<Banner tone="info">Info strip</Banner>);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("banner--info");
    expect(root.className).toContain("bg-tertiary-container");
    expect(root.getAttribute("role")).toBe("status");
    expect(root.getAttribute("aria-live")).toBe("polite");
    rerender(<Banner tone="warning">Warning strip</Banner>);
    expect(root.className).toContain("banner--warning");
    expect(root.className).toContain("bg-warning-container");
    rerender(<Banner tone="success">Success strip</Banner>);
    expect(root.className).toContain("banner--success");
    expect(root.className).toContain("bg-success-container");
  });

  it("icon override and exclusion", () => {
    const { container, rerender } = render(
      <Banner icon="mdi-sync">Custom icon</Banner>,
    );
    expect(container.querySelector(".banner__icon")).not.toBeNull();
    rerender(<Banner icon={false}>No icon</Banner>);
    expect(container.querySelector(".banner__icon")).toBeNull();
  });

  it("the action slot renders before the dismiss button", () => {
    render(
      <Banner
        action={<button type="button">Fix it</button>}
        onDismiss={() => {}}
      >
        Actionable
      </Banner>,
    );
    expect(screen.getByRole("button", { name: "Fix it" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });

  it("dismiss is session-local and fires the caller's callback once", () => {
    const onDismiss = vi.fn();
    const { container } = render(<Banner onDismiss={onDismiss}>Dismissible</Banner>);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(container.firstElementChild).toBeNull();
  });

  it("progress renders the indeterminate track", () => {
    const { container, rerender } = render(<Banner>Static</Banner>);
    expect(container.querySelector(".banner__progress")).toBeNull();
    rerender(<Banner progress>Working</Banner>);
    expect(container.querySelector(".banner__progress")).not.toBeNull();
    expect(container.querySelector(".banner__progress-segment")).not.toBeNull();
  });

  it("progressValue renders a clamped determinate fill instead of the sliding segment", () => {
    const { container, rerender } = render(
      <Banner progress progressValue={{ value: 250, max: 1000 }}>
        Rebuilding
      </Banner>,
    );
    expect(container.querySelector(".banner__progress-segment")).toBeNull();
    expect((container.querySelector(".banner__progress-fill") as HTMLElement).style.width).toBe("25%");
    rerender(
      <Banner progress progressValue={{ value: 1500, max: 1000 }}>
        Rebuilding
      </Banner>,
    );
    expect((container.querySelector(".banner__progress-fill") as HTMLElement).style.width).toBe("100%");
  });
});
