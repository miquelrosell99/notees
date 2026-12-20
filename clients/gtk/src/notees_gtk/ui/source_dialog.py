"""Resolver-backed native add-source dialog."""

from __future__ import annotations

from collections.abc import Callable

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.core.source_resolver import ResolvedSource
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.worker import run_in_worker

__all__ = ["SourceDialog"]


class SourceDialog(Adw.Dialog):
    """Fetch, preview, and create one source with an explicit manual fallback."""

    def __init__(
        self,
        *,
        resolve: Callable[[str], ResolvedSource],
        find_duplicate: Callable[[ResolvedSource], NodeRow | None],
        on_create: Callable[[ResolvedSource], None],
        on_manual: Callable[[], None],
        on_open: Callable[[str], None],
    ) -> None:
        super().__init__(title="Add source", content_width=560, content_height=500)
        self._resolve = resolve
        self._find_duplicate = find_duplicate
        self._on_create = on_create
        self._on_manual = on_manual
        self._on_open = on_open
        self._record: ResolvedSource | None = None
        self._duplicate: NodeRow | None = None
        self._busy = False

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
        body.append(Gtk.Label(label="Paste a DOI, ISBN, PMID, ADS bibcode, arXiv id, or PDF URL.", xalign=0, wrap=True))
        input_row = Gtk.Box(spacing=6)
        self._input = Gtk.Entry(hexpand=True, placeholder_text="10.1000/xyz123")
        self._input.connect("changed", self._on_input_changed)
        self._input.connect("activate", self._on_fetch)
        input_row.append(self._input)
        self._fetch_button = Gtk.Button(label="Fetch", css_classes=["suggested-action"])
        self._fetch_button.connect("clicked", self._on_fetch)
        input_row.append(self._fetch_button)
        body.append(input_row)
        self._preview = Gtk.Label(xalign=0, wrap=True, selectable=True)
        body.append(self._preview)
        self._error = Gtk.Label(xalign=0, wrap=True, css_classes=["error"])
        body.append(self._error)
        actions = Gtk.Box(spacing=6)
        manual = Gtk.Button(label="Add manually")
        manual.connect("clicked", self._on_manual_clicked)
        actions.append(manual)
        self._open_duplicate = Gtk.Button(label="Open existing", visible=False)
        self._open_duplicate.connect("clicked", self._on_open_duplicate)
        actions.append(self._open_duplicate)
        spacer = Gtk.Label(hexpand=True)
        actions.append(spacer)
        self._create = Gtk.Button(label="Create", sensitive=False, css_classes=["suggested-action"])
        self._create.connect("clicked", self._on_create_clicked)
        actions.append(self._create)
        body.append(actions)
        scroller = Gtk.ScrolledWindow(child=body, hexpand=True, vexpand=True)
        toolbar.set_content(scroller)
        self.set_child(toolbar)

    def _on_input_changed(self, _entry: Gtk.Entry) -> None:
        self._record = None
        self._duplicate = None
        self._preview.set_text("")
        self._open_duplicate.set_visible(False)
        self._create.set_sensitive(False)

    def _on_fetch(self, _widget: object) -> None:
        raw = self._input.get_text().strip()
        if self._busy or not raw:
            self._error.set_text("Enter an identifier or URL first" if not raw else "")
            return
        self._busy = True
        self._error.set_text("")
        self._preview.set_text("Fetching metadata…")
        self._fetch_button.set_sensitive(False)
        self._create.set_sensitive(False)
        run_in_worker(lambda: self._resolve(raw), on_done=self._on_resolved, on_error=self._on_failed)

    def _on_resolved(self, record: ResolvedSource) -> None:
        self._busy = False
        self._fetch_button.set_sensitive(True)
        self._record = record
        self._duplicate = self._find_duplicate(record)
        authors = ", ".join(record.authors[:3]) + (", et al" if len(record.authors) > 3 else "")
        identifiers = " · ".join(
            f"{name.upper()}: {value}"
            for name, value in (("doi", record.doi), ("isbn", record.isbn), ("pmid", record.pmid))
            if value
        )
        details = [record.title, f"{record.class_key} · {authors or 'No authors listed'}"]
        if record.year is not None:
            details.append(f"Published: {record.year}")
        if identifiers:
            details.append(identifiers)
        if record.pdf_url:
            details.append("Open-access PDF link resolved")
        if self._duplicate is not None:
            details.append("Already in your library — open it or create another explicitly.")
        self._preview.set_text("\n\n".join(details))
        self._open_duplicate.set_visible(self._duplicate is not None)
        self._create.set_sensitive(True)
        self._create.set_label("Create anyway" if self._duplicate is not None else "Create")

    def _on_failed(self, exc: Exception) -> None:
        self._busy = False
        self._fetch_button.set_sensitive(True)
        self._preview.set_text("")
        self._error.set_text(str(exc))

    def _on_create_clicked(self, _button: Gtk.Button) -> None:
        if self._record is not None and not self._busy:
            self._on_create(self._record)
            self.close()

    def _on_open_duplicate(self, _button: Gtk.Button) -> None:
        if self._duplicate is not None:
            self._on_open(self._duplicate.id)
            self.close()

    def _on_manual_clicked(self, _button: Gtk.Button) -> None:
        self._on_manual()
        self.close()
