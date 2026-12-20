"""Small native format picker for workspace document transfer."""

from __future__ import annotations

from collections.abc import Callable, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

__all__ = ["TransferDialog"]

_LABELS = {
    "markdown": "Markdown (.md)",
    "html": "HTML (.html)",
    "pdf": "PDF (.pdf)",
    "docx": "Word document (.docx)",
    "latex": "LaTeX (.tex)",
    "csv": "CSV (.csv)",
    "json": "Notees JSON archive (.json)",
}


class TransferDialog(Adw.Dialog):
    def __init__(self, *, mode: str, formats: Sequence[str], on_submit: Callable[[str], None]) -> None:
        super().__init__(title=f"{mode.capitalize()} document", content_width=420)
        self._formats = formats
        self._on_submit = on_submit
        toolbar = Adw.ToolbarView()
        header = Adw.HeaderBar()
        toolbar.add_top_bar(header)
        body = Gtk.Box(
            orientation=Gtk.Orientation.VERTICAL,
            spacing=12,
            margin_top=18,
            margin_bottom=18,
            margin_start=18,
            margin_end=18,
        )
        body.append(Gtk.Label(label="Choose a format", xalign=0))
        self._selector = Gtk.DropDown.new_from_strings([_LABELS[format_id] for format_id in formats])
        body.append(self._selector)
        submit = Gtk.Button(label=mode.capitalize(), css_classes=["suggested-action"], halign=Gtk.Align.END)
        submit.connect("clicked", self._submit)
        body.append(submit)
        toolbar.set_content(body)
        self.set_child(toolbar)

    def _submit(self, _button: Gtk.Button) -> None:
        self._on_submit(self._formats[self._selector.get_selected()])
        self.close()
