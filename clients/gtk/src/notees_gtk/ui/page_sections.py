"""Lazy backlink, unlinked-mention, and activity sections for page context."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

__all__ = ["PageSections"]

SectionLoader = Callable[[], Sequence[tuple[str, str]]]


class PageSections(Gtk.ListBox):
    """Load graph sections only when their expander is opened."""

    def __init__(self, *, on_open_node: Callable[[str], None]) -> None:
        super().__init__()
        self._on_open_node = on_open_node

    def show_node(
        self,
        *,
        backlinks: SectionLoader,
        unlinked: SectionLoader,
        activity: Mapping[str, str],
    ) -> None:
        while child := self.get_first_child():
            self.remove(child)
        self.append(self._lazy_section("Backlinks", "No backlinks yet", backlinks))
        self.append(self._lazy_section("Unlinked mentions", "No unlinked mentions", unlinked))
        activity_group = Adw.PreferencesGroup(title="Activity")
        self.append(activity_group)
        for title, stamp, actor in (
            ("Created", activity.get("created_at", ""), activity.get("created_by", "")),
            ("Edited", activity.get("updated_at", ""), activity.get("updated_by", "")),
        ):
            subtitle = " · ".join(value for value in (stamp, f"by {actor}" if actor else "") if value) or "Unavailable"
            activity_group.add(Adw.ActionRow(title=title, subtitle=subtitle))

    def _lazy_section(self, title: str, empty_text: str, loader: SectionLoader) -> Adw.ExpanderRow:
        row = Adw.ExpanderRow(title=title, subtitle="Load on expand")
        loaded = False

        def load() -> None:
            nonlocal loaded
            if loaded:
                return
            loaded = True
            entries = loader()
            row.set_subtitle(f"{len(entries)}")
            if not entries:
                row.add_row(Adw.ActionRow(title=empty_text))
                return
            for node_id, label in entries:
                entry = Adw.ActionRow(title=label)
                button = Gtk.Button(label="Open", valign=Gtk.Align.CENTER)
                button.connect("clicked", lambda _button, target=node_id: self._on_open_node(target))
                entry.add_suffix(button)
                row.add_row(entry)

        row.connect("notify::expanded", lambda expander, _param: load() if expander.get_expanded() else None)
        return row
