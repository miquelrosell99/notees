"""Quick-capture dialog for Today or Inbox."""

from __future__ import annotations

from collections.abc import Callable

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

__all__ = ["QuickCaptureDialog"]


class QuickCaptureDialog(Adw.Dialog):
    """Capture multiple outline blocks with an explicit destination."""

    def __init__(self, *, on_create: Callable[[str, str], None]) -> None:
        super().__init__(title="Quick add", content_width=520, content_height=480)
        self._on_create = on_create
        self._destination = "today"
        toolbar = Adw.ToolbarView()
        header = Adw.HeaderBar()
        create = Gtk.Button(label="Add blocks")
        create.add_css_class("suggested-action")
        create.connect("clicked", self._create)
        header.pack_end(create)
        toolbar.add_top_bar(header)
        self.set_child(toolbar)
        self._create_button = create

        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=12, margin_bottom=12, margin_start=18, margin_end=18)
        toolbar.set_content(body)
        destinations = Gtk.Box(spacing=0, css_classes=["linked"])
        today = Gtk.ToggleButton(label="Today", active=True)
        inbox = Gtk.ToggleButton(label="Inbox")
        today.set_group(inbox)
        today.connect("toggled", lambda _button: self._set_destination("today"))
        inbox.connect("toggled", lambda _button: self._set_destination("inbox"))
        destinations.append(today)
        destinations.append(inbox)
        body.append(destinations)
        hint = Gtk.Label(label="Each non-empty line becomes a block. Offline captures queue locally.", xalign=0, wrap=True)
        hint.add_css_class("dim-label")
        body.append(hint)
        self._buffer = Gtk.TextBuffer()
        self._buffer.connect("changed", self._on_changed)
        view = Gtk.TextView(buffer=self._buffer, wrap_mode=Gtk.WrapMode.WORD_CHAR, accepts_tab=False, vexpand=True)
        view.set_size_request(-1, 240)
        scroller = Gtk.ScrolledWindow(hexpand=True, vexpand=True, child=view)
        body.append(scroller)
        self._on_changed(self._buffer)
        view.grab_focus()

    def _set_destination(self, destination: str) -> None:
        self._destination = destination

    def _on_changed(self, buffer: Gtk.TextBuffer) -> None:
        self._create_button.set_sensitive(bool(self._text().strip()))

    def _text(self) -> str:
        return str(self._buffer.get_text(self._buffer.get_start_iter(), self._buffer.get_end_iter(), True))

    def _create(self, *_args: object) -> None:
        if self._text().strip():
            self._on_create(self._destination, self._text())
            self.close()
