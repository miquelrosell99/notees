"""Hosted query collections with table/card views and CSV export."""

from __future__ import annotations

import csv
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

__all__ = ["AdvancedCollectionView", "QueryTab"]


@dataclass(frozen=True)
class QueryTab:
    id: str
    title: str
    ast: object


class AdvancedCollectionView(Gtk.Box):
    """Run saved queries and present their rows in switchable views."""

    def __init__(
        self,
        *,
        on_open: Callable[[str], None],
        on_run: Callable[[QueryTab], None],
        on_create: Callable[[], None],
        on_edit: Callable[[str], None],
        on_export: Callable[[str, Sequence[str], Sequence[Sequence[Any]]], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=18, margin_end=18)
        self._on_open = on_open
        self._on_run = on_run
        self._on_edit = on_edit
        self._on_export = on_export
        header = Gtk.Box(spacing=8)
        self.append(header)
        title = Gtk.Label(label="Collections", xalign=0, hexpand=True)
        title.add_css_class("title-2")
        header.append(title)
        create = Gtk.Button(label="New query")
        create.connect("clicked", lambda _button: on_create())
        header.append(create)
        self._view_toggle = Gtk.ToggleButton(label="Cards")
        self._view_toggle.connect("toggled", self._render_results)
        header.append(self._view_toggle)
        self._export_button = Gtk.Button(label="Export CSV")
        header.append(self._export_button)
        self._tabs = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        self.append(self._tabs)
        self._results = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        self.append(self._results)
        self._columns: list[str] = []
        self._rows: list[Sequence[Any]] = []
        self._names: Mapping[str, str] = {}
        self._export_button.connect("clicked", lambda _button: self._on_export("collection.csv", self._columns, self._rows))

    def show_queries(self, tabs: Sequence[QueryTab]) -> None:
        while child := self._tabs.get_first_child():
            self._tabs.remove(child)
        if not tabs:
            self._tabs.append(Adw.ActionRow(title="No saved queries yet"))
            return
        for tab in tabs:
            row = Adw.ActionRow(title=tab.title)
            run = Gtk.Button(label="Run", valign=Gtk.Align.CENTER)
            run.connect("clicked", lambda _button, selected=tab: self._on_run(selected))
            row.add_suffix(run)
            edit = Gtk.Button(label="Edit", valign=Gtk.Align.CENTER)
            edit.connect("clicked", lambda _button, node_id=tab.id: self._on_edit(node_id))
            row.add_suffix(edit)
            self._tabs.append(row)

    def show_results(self, columns: Sequence[str], rows: Sequence[Sequence[Any]], names: Mapping[str, str]) -> None:
        self._columns = list(columns)
        self._rows = list(rows)
        self._names = names
        self._render_results()

    def _render_results(self, *_args: object) -> None:
        while child := self._results.get_first_child():
            self._results.remove(child)
        if not self._rows:
            self._results.append(Adw.ActionRow(title="Run a query to see results"))
            return
        cards = self._view_toggle.get_active()
        self._view_toggle.set_label("Table" if cards else "Cards")
        if cards:
            for row in self._rows:
                values = dict(zip(self._columns, row, strict=False))
                node_id = str(values.get("id") or "")
                card = Adw.ActionRow(title=self._names.get(node_id, node_id), subtitle=" · ".join(str(value) for value in row[:4]))
                open_button = Gtk.Button(label="Open", valign=Gtk.Align.CENTER)
                open_button.connect("clicked", lambda _button, target=node_id: self._on_open(target))
                card.add_suffix(open_button)
                self._results.append(card)
            return
        grid = Gtk.Grid(column_spacing=12, row_spacing=8)
        for index, column in enumerate(self._columns):
            grid.attach(Gtk.Label(label=column, xalign=0), index, 0, 1, 1)
        for row_index, row in enumerate(self._rows, start=1):
            for column_index, value in enumerate(row):
                grid.attach(Gtk.Label(label=str(value), xalign=0, wrap=True), column_index, row_index, 1, 1)
        self._results.append(grid)

    @staticmethod
    def write_csv(path: str, columns: Sequence[str], rows: Sequence[Sequence[Any]]) -> None:
        with Path(path).open("w", encoding="utf-8", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(columns)
            writer.writerows(rows)
