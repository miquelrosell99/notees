"""The task-capture dialog: title, explicit target search, confirmation
preview.

The thin GTK chrome over the pure :mod:`notees_gtk.ui.task_capture`
functions (the contract: explicit targets only, ambiguity requires a
choice, zero/stale candidates fall back honestly to the standalone
default, NO inferred targeting). The dialog never writes — the confirm
hands ``(title, target | None)`` to the window's create seam.
"""

from __future__ import annotations

from collections.abc import Callable

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk, Pango

from notees_gtk.ui.task_capture import CaptureTarget, capture_preview

__all__ = ["TaskCaptureDialog"]


class TaskCaptureDialog(Adw.Dialog):
    """The New-task flow: a title, an optional explicit target, and the
    preview line that always says what the create will do."""

    def __init__(
        self,
        *,
        candidates_for: Callable[[str], list[CaptureTarget]],
        on_create: Callable[[str, CaptureTarget | None], None],
    ) -> None:
        super().__init__(title="New task", content_width=420)
        self._candidates_for = candidates_for
        self._on_create = on_create
        self._selected: CaptureTarget | None = None
        self._candidates: list[CaptureTarget] = []

        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        self.set_child(body)

        self._title_entry = Gtk.Entry(placeholder_text="Task title", hexpand=True)
        self._title_entry.connect("changed", self._on_title_changed)
        body.append(self._title_entry)

        target_label = Gtk.Label(label="Target page or project (optional)", xalign=0)
        target_label.add_css_class("dim-label")
        body.append(target_label)
        self._search = Gtk.SearchEntry(placeholder_text="Type to search — empty creates a standalone task", hexpand=True)
        self._search.connect("search-changed", self._on_search_changed)
        body.append(self._search)

        self._candidates_list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE)
        self._candidates_list.add_css_class("navigation-sidebar")
        self._candidates_list.connect("row-selected", self._on_candidate_selected)
        scrolled = Gtk.ScrolledWindow(max_content_height=220, propagate_natural_height=True)
        scrolled.set_child(self._candidates_list)
        body.append(scrolled)

        # The confirmation preview: always visible, always honest about the
        # destination (standalone default included).
        self._preview = Gtk.Label(xalign=0, wrap=True)
        self._preview.add_css_class("dim-label")
        body.append(self._preview)

        buttons = Gtk.Box(spacing=12, halign=Gtk.Align.END)
        cancel = Gtk.Button(label="Cancel")
        cancel.connect("clicked", lambda *_args: self.close())
        buttons.append(cancel)
        self._create_button = Gtk.Button(label="Create task")
        self._create_button.add_css_class("suggested-action")
        self._create_button.set_sensitive(False)
        self._create_button.connect("clicked", self._on_create_clicked)
        buttons.append(self._create_button)
        body.append(buttons)

        self._update_preview(no_match=False)

    # ----------------------------------------------------------------- private

    def _update_preview(self, *, no_match: bool) -> None:
        self._preview.set_label(
            capture_preview(self._title_entry.get_text(), self._selected, no_match=no_match)
        )

    def _on_title_changed(self, entry: Gtk.Entry) -> None:
        self._create_button.set_sensitive(entry.get_text().strip() != "")
        self._update_preview(no_match=False)

    def _on_search_changed(self, entry: Gtk.SearchEntry) -> None:
        # A changed query invalidates the previous pick — an explicit choice
        # is per candidate list, never carried across edits.
        self._selected = None
        while child := self._candidates_list.get_first_child():
            self._candidates_list.remove(child)
        self._candidates = self._candidates_for(entry.get_text())
        for target in self._candidates:
            row = Gtk.ListBoxRow()
            box = Gtk.Box(spacing=6, margin_start=6, margin_end=6, margin_top=3, margin_bottom=3)
            row.set_child(box)
            label = Gtk.Label(label=target.label, xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END)
            box.append(label)
            kind = Gtk.Label(label=target.kind, xalign=1)
            kind.add_css_class("dim-label")
            box.append(kind)
            self._candidates_list.append(row)
        self._update_preview(no_match=entry.get_text().strip() != "" and not self._candidates)

    def _on_candidate_selected(self, _list: Gtk.ListBox, row: Gtk.ListBoxRow | None) -> None:
        if row is None:
            return
        index = row.get_index()
        self._selected = self._candidates[index] if 0 <= index < len(self._candidates) else None
        self._update_preview(no_match=False)

    def _on_create_clicked(self, *_args: object) -> None:
        title = self._title_entry.get_text().strip()
        if title == "":
            return
        self.close()
        self._on_create(title, self._selected)
