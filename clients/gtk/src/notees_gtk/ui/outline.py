"""Headless recursive-outline reads and non-destructive plaintext edits."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any

from notees_gtk.core.protocol.content import parse_content_ast, tokens_from_plaintext
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.data.store import NodeRow

__all__ = ["OutlineEntry", "embedded_outline", "plaintext_tokens", "split_plaintext"]


@dataclass(frozen=True)
class OutlineEntry:
    """One embedded block in document order."""

    row: NodeRow
    depth: int
    cycle: bool = False


def embedded_outline(children: Callable[[str], Sequence[NodeRow]], root_id: str) -> list[OutlineEntry]:
    """Flatten the root's embedded descendants in child-position order.

    Standalone children belong to navigation, not the parent's body. A cycle
    marker remains visible when corrupt derived state closes a parent loop;
    recursion stops at that edge.
    """
    entries: list[OutlineEntry] = []

    def walk(parent_id: str, depth: int, path: frozenset[str]) -> None:
        for row in children(parent_id):
            if not row.is_embedded or system_class_uuid("comment") in row.class_ids:
                continue
            cycle = row.id in path
            entries.append(OutlineEntry(row=row, depth=depth, cycle=cycle))
            if not cycle:
                walk(row.id, depth + 1, path | {row.id})

    walk(root_id, 0, frozenset({root_id}))
    return entries


def plaintext_tokens(content: str | Sequence[Any] | None, text: str) -> list[dict[str, Any]]:
    """Map an edited buffer back to tokens only when that conversion is lossless."""
    tokens = parse_content_ast(content)
    for token in tokens:
        if not isinstance(token, dict) or token.get("type") not in {"text", "hard_break"}:
            raise ValueError("rich content cannot be replaced by a plaintext buffer")
        if token.get("type") == "text" and token.get("marks"):
            raise ValueError("rich content cannot be replaced by a plaintext buffer")
    return tokens_from_plaintext(text)


def split_plaintext(text: str, cursor: int) -> tuple[str, str]:
    """Split at a character offset, preserving both sides verbatim."""
    if not 0 <= cursor <= len(text):
        raise ValueError("cursor is outside the text buffer")
    return text[:cursor].rstrip("\n"), text[cursor:].lstrip("\n")
