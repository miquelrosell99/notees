"""Shared searchable, openable native collection hub."""

from __future__ import annotations

from collections.abc import Callable, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Gtk

from notees_gtk.ui.collection_model import CollectionItem, filter_items
from notees_gtk.ui.icons import native_icon_name

__all__ = ["CollectionHubView"]


class CollectionHubView(Gtk.Box):
    """A searchable list of pages, classes, journals, or other nodes."""

    def __init__(
        self,
        title: str,
        *,
        on_open: Callable[[str], None],
        on_create: Callable[[], None] | None = None,
        empty_text: str,
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        self._on_open = on_open
        self._empty_text = empty_text
        self._items: list[CollectionItem] = []

        header = Gtk.Box(spacing=12)
        title_label = Gtk.Label(label=title, xalign=0, hexpand=True)
        title_label.add_css_class("title-2")
        header.append(title_label)
        if on_create is not None:
            create = Gtk.Button(label="New", tooltip_text=f"Create in {title}")
            create.add_css_class("suggested-action")
            create.connect("clicked", lambda *_args: on_create())
            header.append(create)
        self.append(header)

        self._search = Gtk.SearchEntry(placeholder_text=f"Filter {title.lower()}", hexpand=True)
        self._search.connect("search-changed", self._on_search_changed)
        self.append(self._search)
        self._empty = Gtk.Label(label=empty_text, xalign=0.5, vexpand=True, wrap=True)
        self._empty.add_css_class("dim-label")
        self.append(self._empty)
        self._list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE, hexpand=True, vexpand=True)
        self._list.set_activate_on_single_click(True)
        self._list.connect("row-activated", self._on_row_activated)
        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True, child=self._list)
        self.append(scrolled)

    def show_items(self, items: Sequence[CollectionItem]) -> None:
        """Replace the collection while preserving its current filter."""
        self._items = list(items)
        self._render()

    def _on_search_changed(self, _entry: Gtk.SearchEntry) -> None:
        self._render()

    def _render(self) -> None:
        while child := self._list.get_first_child():
            self._list.remove(child)
        visible = filter_items(self._items, self._search.get_text())
        for item in visible:
            row = Gtk.ListBoxRow()
            row.item_id = item.id  # type: ignore[attr-defined]
            box = Gtk.Box(spacing=12, margin_start=6, margin_end=6, margin_top=9, margin_bottom=9)
            box.append(Gtk.Image(icon_name=native_icon_name(item.icon)))
            labels = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, hexpand=True)
            title = Gtk.Label(label=item.title, xalign=0, ellipsize=2)
            labels.append(title)
            if item.subtitle:
                subtitle = Gtk.Label(label=item.subtitle, xalign=0)
                subtitle.add_css_class("dim-label")
                labels.append(subtitle)
            box.append(labels)
            row.set_child(box)
            self._list.append(row)
        self._empty.set_visible(not visible)
        self._list.set_visible(bool(visible))

    def _on_row_activated(self, _list: Gtk.ListBox, row: Gtk.ListBoxRow) -> None:
        self._on_open(str(row.item_id))
