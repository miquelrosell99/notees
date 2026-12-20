"""Unified searchable command and node palette."""

from __future__ import annotations

from collections.abc import Callable, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk, Pango

from notees_gtk.ui.command_palette_model import PaletteCommand, PaletteNode, PaletteResult, rank_palette_results

__all__ = ["CommandPaletteDialog"]


class CommandPaletteDialog(Adw.Dialog):
    """Run commands and open nodes from one keyboard-first surface."""

    def __init__(
        self,
        *,
        commands: Sequence[PaletteCommand],
        nodes: Sequence[PaletteNode],
        on_command: Callable[[str], None],
        on_node: Callable[[str], None],
    ) -> None:
        super().__init__(title="Command palette", content_width=560, content_height=520)
        self._commands = list(commands)
        self._nodes = list(nodes)
        self._on_command = on_command
        self._on_node = on_node
        self._results: tuple[PaletteResult, ...] = ()
        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        self.set_child(body)
        self._search = Gtk.SearchEntry(placeholder_text="Run a command or open a node", hexpand=True)
        self._search.connect("search-changed", self._render)
        self._search.connect("activate", self._activate_first)
        body.append(self._search)
        self._list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE, vexpand=True)
        self._list.add_css_class("navigation-sidebar")
        self._list.connect("row-activated", self._activated)
        body.append(Gtk.ScrolledWindow(hexpand=True, vexpand=True, child=self._list))
        self._render(self._search)
        self._search.grab_focus()

    def _render(self, entry: Gtk.SearchEntry) -> None:
        self._results = rank_palette_results(self._commands, self._nodes, entry.get_text())
        while child := self._list.get_first_child():
            self._list.remove(child)
        for result in self._results:
            row = Gtk.ListBoxRow()
            box = Gtk.Box(spacing=12, margin_start=8, margin_end=8, margin_top=8, margin_bottom=8)
            box.append(Gtk.Label(label=result.label, xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END))
            detail = Gtk.Label(label=result.detail, xalign=1)
            detail.add_css_class("dim-label")
            box.append(detail)
            row.set_child(box)
            self._list.append(row)
        if self._results:
            self._list.select_row(self._list.get_row_at_index(0))

    def _activate_first(self, _entry: Gtk.SearchEntry) -> None:
        if self._results:
            self._run(self._results[0])

    def _activated(self, _list: Gtk.ListBox, row: Gtk.ListBoxRow) -> None:
        index = row.get_index()
        if 0 <= index < len(self._results):
            self._run(self._results[index])

    def _run(self, result: PaletteResult) -> None:
        self.close()
        if result.kind == "command":
            self._on_command(result.id)
        else:
            self._on_node(result.id)
