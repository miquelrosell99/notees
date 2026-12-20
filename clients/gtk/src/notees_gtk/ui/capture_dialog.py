"""Searchable native picker for inline mentions, tags, and classes."""

from __future__ import annotations

from collections.abc import Callable, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk, Pango

__all__ = ["CaptureCandidate", "NodeCaptureDialog"]


class CaptureCandidate:
    """One node id and its current display label."""

    def __init__(self, node_id: str, label: str) -> None:
        self.id = node_id
        self.label = label


class NodeCaptureDialog(Adw.Dialog):
    """Pick a capture target and an explicit insertion/membership action."""

    def __init__(
        self,
        *,
        kind: str,
        candidates: Sequence[CaptureCandidate],
        on_pick: Callable[[str, str], None],
    ) -> None:
        titles = {"mention": "Insert mention", "tag": "Assign tag", "class": "Class capture"}
        super().__init__(title=titles[kind], content_width=420, content_height=440)
        self._kind = kind
        self._candidates = list(candidates)
        self._visible: list[CaptureCandidate] = []
        self._on_pick = on_pick

        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        self.set_child(body)
        self._search = Gtk.SearchEntry(placeholder_text=f"Search {kind} targets", hexpand=True)
        self._search.connect("search-changed", self._render)
        body.append(self._search)
        self._list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE, vexpand=True)
        self._list.add_css_class("navigation-sidebar")
        self._list.connect("row-selected", self._selection_changed)
        self._list.connect("row-activated", self._activated)
        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True, child=self._list)
        body.append(scrolled)
        self._empty = Gtk.Label(label="No matching targets", visible=False)
        self._empty.add_css_class("dim-label")
        body.append(self._empty)
        buttons = Gtk.Box(spacing=8, halign=Gtk.Align.END)
        cancel = Gtk.Button(label="Cancel")
        cancel.connect("clicked", lambda *_args: self.close())
        buttons.append(cancel)
        if kind == "class":
            self._assign_button = Gtk.Button(label="Assign class")
            self._assign_button.connect("clicked", self._pick, "assign")
            buttons.append(self._assign_button)
        action = {"mention": "Insert mention", "tag": "Assign tag", "class": "Insert class link"}[kind]
        self._insert_button = Gtk.Button(label=action, css_classes=["suggested-action"])
        self._insert_button.connect("clicked", self._pick, "insert" if kind != "tag" else "assign")
        buttons.append(self._insert_button)
        body.append(buttons)
        self._render(self._search)
        self._search.grab_focus()

    def _render(self, entry: Gtk.SearchEntry) -> None:
        query = entry.get_text().strip().casefold()
        self._visible = [candidate for candidate in self._candidates if query in candidate.label.casefold()]
        while child := self._list.get_first_child():
            self._list.remove(child)
        for candidate in self._visible:
            row = Gtk.ListBoxRow()
            label = Gtk.Label(label=candidate.label, xalign=0, ellipsize=Pango.EllipsizeMode.END, margin_start=6, margin_end=6, margin_top=8, margin_bottom=8)
            row.set_child(label)
            self._list.append(row)
        self._empty.set_visible(not self._visible)
        self._insert_button.set_sensitive(bool(self._visible))
        if self._kind == "class":
            self._assign_button.set_sensitive(bool(self._visible))
        if self._visible:
            self._list.select_row(self._list.get_row_at_index(0))

    def _selected(self) -> CaptureCandidate | None:
        row = self._list.get_selected_row()
        if row is None:
            return None
        index = row.get_index()
        return self._visible[index] if 0 <= index < len(self._visible) else None

    def _selection_changed(self, _list: Gtk.ListBox, row: Gtk.ListBoxRow | None) -> None:
        enabled = row is not None
        self._insert_button.set_sensitive(enabled)
        if self._kind == "class":
            self._assign_button.set_sensitive(enabled)

    def _activated(self, _list: Gtk.ListBox, _row: Gtk.ListBoxRow) -> None:
        self._commit("insert" if self._kind != "class" else "assign")

    def _pick(self, _button: Gtk.Button, action: str) -> None:
        self._commit(action)

    def _commit(self, action: str) -> None:
        selected = self._selected()
        if selected is None:
            return
        self.close()
        self._on_pick(selected.id, action)
