"""Headless filtering and presentation records for native collection hubs."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass

from notees_gtk.core.protocol.dates import parse_date_node_id
from notees_gtk.core.protocol.features import SYSTEM_PAGE_INBOX
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.tag_ops import ExtendsMap, renders_with_document_chrome
from notees_gtk.ui.tree import node_display_name

__all__ = ["CollectionItem", "class_items", "filter_items", "journal_items", "page_items"]


@dataclass(frozen=True)
class CollectionItem:
    """One openable collection row."""

    id: str
    title: str
    subtitle: str = ""
    icon: str | None = None


def page_items(
    rows: Sequence[NodeRow],
    by_id: Mapping[str, NodeRow],
    extends: ExtendsMap,
    label_for: Callable[[NodeRow], str] = node_display_name,
) -> list[CollectionItem]:
    """Document-chrome user pages, excluding Inbox and date chains."""
    items = [
        CollectionItem(id=row.id, title=label_for(row), icon=row.icon)
        for row in rows
        if row.id != SYSTEM_PAGE_INBOX and parse_date_node_id(row.id) is None and renders_with_document_chrome(row, by_id, extends)
    ]
    return sorted(items, key=lambda item: (item.title.casefold(), item.id))


def class_items(rows: Sequence[NodeRow]) -> list[CollectionItem]:
    """All class definitions, including system classes, alphabetically."""
    items = [CollectionItem(id=row.id, title=node_display_name(row), icon=row.icon) for row in rows if row.is_class]
    return sorted(items, key=lambda item: (item.title.casefold(), item.id))


def journal_items(rows: Sequence[NodeRow]) -> list[CollectionItem]:
    """Date-chain day pages, newest first."""
    items = [
        CollectionItem(id=row.id, title=node_display_name(row), icon=row.icon)
        for row in rows
        if (parsed := parse_date_node_id(row.id)) is not None and parsed["precision"] == "day"
    ]
    return sorted(items, key=lambda item: item.id, reverse=True)


def filter_items(items: Sequence[CollectionItem], query: str) -> list[CollectionItem]:
    """Case-folded title/subtitle substring filter."""
    needle = query.strip().casefold()
    if not needle:
        return list(items)
    return [item for item in items if needle in item.title.casefold() or needle in item.subtitle.casefold()]
