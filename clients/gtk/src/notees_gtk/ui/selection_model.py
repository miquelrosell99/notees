"""Ordered block selection and sibling-move planning."""

from __future__ import annotations

from collections.abc import Sequence

__all__ = ["SelectionStack", "selection_move_anchors"]


class SelectionStack:
    """Selection in click order with no duplicates."""

    def __init__(self) -> None:
        self._ids: list[str] = []

    @property
    def ids(self) -> tuple[str, ...]:
        return tuple(self._ids)

    def toggle(self, node_id: str, selected: bool) -> None:
        if selected and node_id not in self._ids:
            self._ids.append(node_id)
        elif not selected and node_id in self._ids:
            self._ids.remove(node_id)

    def clear(self) -> None:
        self._ids.clear()


def selection_move_anchors(
    sibling_ids: Sequence[str], selected_ids: Sequence[str], *, above: bool
) -> list[tuple[str, str | None, str | None]]:
    """Return ``(node, before, after)`` moves for a same-parent selection."""
    selected = set(selected_ids)
    indices = [index for index, node_id in enumerate(sibling_ids) if node_id in selected]
    moves: list[tuple[str, str | None, str | None]] = []
    if above:
        for index in indices:
            if index > 0 and sibling_ids[index - 1] not in selected:
                moves.append((sibling_ids[index], sibling_ids[index - 1], None))
        return moves
    for index in reversed(indices):
        if index + 1 < len(sibling_ids) and sibling_ids[index + 1] not in selected:
            moves.append((sibling_ids[index], None, sibling_ids[index + 1]))
    return moves
