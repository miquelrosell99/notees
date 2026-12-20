"""Reusable Sources, Contacts, and Assets library hub."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

__all__ = ["LibraryHubView", "LibraryItem"]


@dataclass(frozen=True)
class LibraryItem:
    id: str
    title: str
    subtitle: str = ""
    kind: str = ""
    action_id: str = ""


class LibraryHubView(Gtk.Box):
    """Searchable, facet-filtered collection with real row actions."""

    def __init__(
        self,
        title: str,
        *,
        on_open: Callable[[str], None],
        on_create: Callable[[], None] | None = None,
        on_export: Callable[[], None] | None = None,
        on_import: Callable[[], None] | None = None,
        on_action: Callable[[str, str], None] | None = None,
        on_delete: Callable[[str], None] | None = None,
        action_label: str = "Open",
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=18, margin_end=18)
        self._on_open = on_open
        self._on_action = on_action
        self._on_delete = on_delete
        self._action_label = action_label
        self._items: list[LibraryItem] = []
        self._kind = ""
        header = Gtk.Box(spacing=8)
        self.append(header)
        title_label = Gtk.Label(label=title, xalign=0, hexpand=True)
        title_label.add_css_class("title-2")
        header.append(title_label)
        if on_import is not None:
            import_button = Gtk.Button(label="Import")
            import_button.connect("clicked", lambda _button: on_import())
            header.append(import_button)
        if on_export is not None:
            export = Gtk.Button(label="Export")
            export.connect("clicked", lambda _button: on_export())
            header.append(export)
        if on_create is not None:
            create = Gtk.Button(label="New")
            create.add_css_class("suggested-action")
            create.connect("clicked", lambda _button: on_create())
            header.append(create)
        self._search = Gtk.SearchEntry(placeholder_text=f"Filter {title.lower()}")
        self._search.connect("search-changed", lambda _entry: self._render())
        self.append(self._search)
        self._facets = Adw.ExpanderRow(title="All types", subtitle="Filter by type")
        self.append(self._facets)
        self._list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        self.append(self._list)

    def show_items(self, items: Sequence[LibraryItem]) -> None:
        self._items = list(items)
        self.remove(self._facets)
        self._facets = Adw.ExpanderRow(title="All types", subtitle="Filter by type")
        self.insert_child_after(self._facets, self._search)
        kinds = sorted({item.kind for item in self._items if item.kind})
        for kind in kinds:
            row = Adw.ActionRow(title=kind)
            button = Gtk.Button(label="Filter", valign=Gtk.Align.CENTER)
            button.connect("clicked", lambda _button, target=kind: self._set_kind(target))
            row.add_suffix(button)
            self._facets.add_row(row)
        self._render()

    def _set_kind(self, kind: str) -> None:
        self._kind = kind
        self._facets.set_title(kind)
        self._render()

    def _render(self) -> None:
        while child := self._list.get_first_child():
            self._list.remove(child)
        query = self._search.get_text().strip().casefold()
        items = [
            item
            for item in self._items
            if (not self._kind or item.kind == self._kind)
            and (not query or query in item.title.casefold() or query in item.subtitle.casefold() or query in item.kind.casefold())
        ]
        if not items:
            self._list.append(Adw.ActionRow(title="No matching items"))
            return
        for item in items:
            row = Adw.ActionRow(title=item.title, subtitle=item.subtitle)
            open_button = Gtk.Button(label="Open", valign=Gtk.Align.CENTER)
            open_button.connect("clicked", lambda _button, node_id=item.id: self._on_open(node_id))
            row.add_suffix(open_button)
            if self._on_action is not None and item.action_id:
                action = Gtk.Button(label=self._action_label, valign=Gtk.Align.CENTER)
                action.connect("clicked", lambda _button, node_id=item.id, action_id=item.action_id: self._on_action(node_id, action_id))
                row.add_suffix(action)
            if self._on_delete is not None:
                delete = Gtk.Button(label="Delete", valign=Gtk.Align.CENTER)
                delete.add_css_class("destructive-action")
                delete.connect("clicked", lambda _button, node_id=item.id: self._on_delete(node_id))
                row.add_suffix(delete)
            self._list.append(row)
