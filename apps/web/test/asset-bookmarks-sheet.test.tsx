/**
 * AssetBookmarksSheet: the player's marker editor. Renames compose update
 * ops, removals compose delete ops, untouched markers compose nothing —
 * and the whole edit lands as ONE applyOps batch (markers stay ordinary
 * editable content).
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import type { AnyClient } from "../src/features/metadata/shared.js";
import {
  AssetBookmarksSheet,
  type EditableBookmark,
} from "../src/features/record/AssetBookmarksSheet.js";

const BOOKMARKS: EditableBookmark[] = [
  { blockId: "block-1", seconds: 34, label: "Key point" },
  { blockId: "block-2", seconds: 95 },
];

function renderSheet(
  bookmarks: EditableBookmark[],
  onClose: () => void = () => {},
) {
  const applyOps = vi.fn<AnyClient["applyOps"]>().mockResolvedValue(undefined);
  render(
    <AssetBookmarksSheet
      client={{ applyOps }}
      bookmarks={bookmarks}
      onClose={onClose}
    />,
  );
  return applyOps;
}

describe("AssetBookmarksSheet", () => {
  it("renames a marker into a single update op and deletes into a delete op — one batch", async () => {
    const applyOps = renderSheet(BOOKMARKS);

    fireEvent.change(
      screen.getByLabelText("Marker label at 0:34"),
      { target: { value: "Revised" } },
    );
    // The second row's delete (both rows carry the same aria-label).
    fireEvent.click(
      screen.getAllByRole("button", { name: "Delete marker" })[1],
    );
    fireEvent.click(screen.getByRole("button", { name: "Save markers" }));

    await vi.waitFor(() => expect(applyOps).toHaveBeenCalledTimes(1));
    expect(applyOps).toHaveBeenCalledWith(
      [
        {
          kind: "update",
          id: "block-1",
          fields: {
            contentAst: [{ type: "text", text: "⚑ 0:34 Revised" }],
          },
        },
        { kind: "delete", id: "block-2" },
      ],
      { verb: "edit markers" },
    );
  });

  it("clears a label by emptying the field (the flag convention survives)", async () => {
    const applyOps = renderSheet(BOOKMARKS);

    fireEvent.change(
      screen.getByLabelText("Marker label at 0:34"),
      { target: { value: "  " } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save markers" }));

    await vi.waitFor(() => expect(applyOps).toHaveBeenCalledTimes(1));
    expect(applyOps).toHaveBeenCalledWith(
      [
        {
          kind: "update",
          id: "block-1",
          fields: { contentAst: [{ type: "text", text: "⚑ 0:34" }] },
        },
      ],
      { verb: "edit markers" },
    );
  });

  it("sends no ops when nothing changed and still closes", async () => {
    const onClose = vi.fn();
    const applyOps = renderSheet(BOOKMARKS, onClose);

    fireEvent.click(screen.getByRole("button", { name: "Save markers" }));

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(applyOps).not.toHaveBeenCalled();
  });

  it("a removed marker can be restored before saving — the batch is empty again", async () => {
    const onClose = vi.fn();
    const applyOps = renderSheet(BOOKMARKS, onClose);

    fireEvent.click(
      screen.getAllByRole("button", { name: "Delete marker" })[1],
    );
    fireEvent.click(
      screen.getAllByRole("button", { name: "Restore marker" })[0],
    );
    fireEvent.click(screen.getByRole("button", { name: "Save markers" }));

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(applyOps).not.toHaveBeenCalled();
  });
});
