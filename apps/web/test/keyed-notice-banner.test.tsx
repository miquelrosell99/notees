/**
 * KeyedNoticeBanner (kit) — the post-keying honest notice.
 *
 * The banner's warning ancestor (NotEncryptedBanner) is retired with the
 * plaintext-open ruling: a workspace whose key route answers 404 never opens
 * (the KeyWorkspaceModal blocks instead), so nothing needs an in-app
 * not-encrypted warning. What survives is the honest post-keying notice —
 * "New content is encrypted. Content written before keying is not." — an
 * informational, dismissible bar the App renders after the
 * key-this-workspace action lands (gated to the workspace it names).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { KeyedNoticeBanner } from "../src/components/ui/kit/KeyedNoticeBanner.js";
import { clearCryptoCustody } from "../src/core/crypto-custody.js";

const KEYED_COPY = "New content is encrypted. Content written before keying is not.";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  delete window.NOTEES_CONFIG;
  clearCryptoCustody();
});

describe("KeyedNoticeBanner (kit)", () => {
  it("renders the honest post-keying copy with a Dismiss action", () => {
    render(<KeyedNoticeBanner onDismiss={() => {}} />);
    expect(screen.getByText(KEYED_COPY)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("dismissal is session-local state — the banner unmounts, nothing persists", () => {
    const { container } = render(<KeyedNoticeBanner onDismiss={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(container).toBeEmptyDOMElement();
    // Never persisted: the next mount shows it again.
    const again = render(<KeyedNoticeBanner onDismiss={() => {}} />);
    expect(again.container).not.toBeEmptyDOMElement();
  });

  it("dismissal clears the caller's notice too (the App's keyedNoticeFor)", () => {
    const onDismiss = vi.fn();
    render(<KeyedNoticeBanner onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
