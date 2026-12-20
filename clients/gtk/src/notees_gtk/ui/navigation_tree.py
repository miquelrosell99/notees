"""Document-role filtering and authored sibling order for page navigation."""

from __future__ import annotations

from collections.abc import Mapping, Sequence

from notees_gtk.data.store import NodeRow
from notees_gtk.ui.tag_ops import ExtendsMap, renders_with_document_chrome

__all__ = ["navigation_rows", "ordered_navigation_siblings"]


def navigation_rows(rows: Sequence[NodeRow], extends: ExtendsMap) -> list[NodeRow]:
    """Keep document-chrome pages, excluding classes and every block role."""
    by_id = {row.id: row for row in rows}
    return [row for row in rows if renders_with_document_chrome(row, by_id, extends)]


def ordered_navigation_siblings(rows: Sequence[NodeRow], positions: Mapping[str, str]) -> list[NodeRow]:
    """Order siblings by their stored child position, then title and id."""
    return sorted(
        rows,
        key=lambda row: (
            row.id not in positions,
            positions.get(row.id, ""),
            row.content_plain.casefold(),
            row.id,
        ),
    )
