"""Heading-only table-of-contents projection over the recursive outline."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from notees_gtk.core.protocol.content import parse_content_ast, plaintext_excerpt
from notees_gtk.ui.outline import OutlineEntry

__all__ = ["TocEntry", "toc_entries"]


@dataclass(frozen=True)
class TocEntry:
    node_id: str
    title: str
    depth: int


def toc_entries(outline: Sequence[OutlineEntry]) -> list[TocEntry]:
    """Keep heading tokens with their one-level outline ancestry."""
    entries: list[TocEntry] = []
    for entry in outline:
        for token in parse_content_ast(entry.row.content):
            if token.get("type") != "heading":
                continue
            title = plaintext_excerpt(token.get("children") or []) or "Untitled"
            entries.append(TocEntry(node_id=entry.row.id, title=title, depth=entry.depth))
    return entries
