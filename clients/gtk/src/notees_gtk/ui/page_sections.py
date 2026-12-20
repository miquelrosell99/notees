"""Lazy discussion, history, backlink, mention, and activity page sections."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.ui.comments_ops import VersionRecord

__all__ = ["HistoryStarter", "PageSections", "SectionLoader"]

SectionLoader = Callable[[], Sequence[tuple[str, str]]]
HistoryStarter = Callable[
    [Callable[[Sequence[VersionRecord]], None], Callable[[Exception], None]],
    None,
]


class PageSections(Gtk.ListBox):
    """Load graph and relay sections only when their expander is opened."""

    def __init__(
        self,
        *,
        on_open_node: Callable[[str], None],
        on_add_comment: Callable[[str, str], None],
        on_delete_comment: Callable[[str], None],
        on_restore_version: Callable[[VersionRecord], None],
        on_error: Callable[[str], None],
    ) -> None:
        super().__init__()
        self._on_open_node = on_open_node
        self._on_add_comment = on_add_comment
        self._on_delete_comment = on_delete_comment
        self._on_restore_version = on_restore_version
        self._on_error = on_error

    def show_node(
        self,
        *,
        backlinks: SectionLoader,
        unlinked: SectionLoader,
        activity: Mapping[str, str],
        node_id: str,
        comments: SectionLoader,
        history: HistoryStarter,
    ) -> None:
        while child := self.get_first_child():
            self.remove(child)
        self.append(self._comments_section(node_id, comments))
        self.append(self._history_section(history))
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

    def _composer(self, parent_id: str, placeholder: str) -> list[Gtk.Widget]:
        entry = Gtk.Entry(placeholder_text=placeholder, activates_default=True)
        entry.update_property([Gtk.AccessibleProperty.LABEL], [placeholder])
        add = Gtk.Button(label="Send", halign=Gtk.Align.END, tooltip_text=placeholder)
        add.connect("clicked", lambda _button: self._add_comment(parent_id, entry))
        entry.connect("activate", lambda field: self._add_comment(parent_id, field))
        return [entry, add]

    def _comments_section(self, node_id: str, loader: SectionLoader) -> Adw.ExpanderRow:
        row = Adw.ExpanderRow(title="Comments", subtitle="Threaded discussion", expanded=True)
        for widget in self._composer(node_id, "Add a comment"):
            row.add_row(widget)
        loaded = False

        def load() -> None:
            nonlocal loaded
            if loaded:
                return
            loaded = True
            try:
                comments = loader()
            except Exception as exc:  # noqa: BLE001 — surface read failures in the section
                row.add_row(Adw.ActionRow(title="Comments unavailable", subtitle=str(exc)))
                return
            row.set_subtitle(f"{len(comments)} comments and replies")
            if not comments:
                row.add_row(Adw.ActionRow(title="No comments yet"))
                return
            for comment_id, label in comments:
                comment_row = Adw.ExpanderRow(title=label, subtitle="Reply to this comment")
                open_button = Gtk.Button(icon_name="go-next-symbolic", tooltip_text="Open comment", valign=Gtk.Align.CENTER)
                open_button.connect("clicked", lambda _button, target=comment_id: self._on_open_node(target))
                comment_row.add_suffix(open_button)
                delete = Gtk.Button(icon_name="user-trash-symbolic", tooltip_text="Delete comment", valign=Gtk.Align.CENTER)
                delete.connect("clicked", lambda _button, target=comment_id: self._on_delete_comment(target))
                comment_row.add_suffix(delete)
                for widget in self._composer(comment_id, "Reply…"):
                    comment_row.add_row(widget)
                row.add_row(comment_row)

        row.connect("notify::expanded", lambda expander, _param: load() if expander.get_expanded() else None)
        if row.get_expanded():
            load()
        return row

    def _history_section(self, loader: HistoryStarter) -> Adw.ExpanderRow:
        row = Adw.ExpanderRow(title="Version history", subtitle="Load on expand")
        loaded = False

        def populate(versions: Sequence[VersionRecord]) -> None:
            row.set_subtitle(f"{len(versions)} operations")
            if not versions:
                row.add_row(Adw.ActionRow(title="No edits recorded for this node yet"))
                return
            for version in versions:
                details = " · ".join(value for value in (version.timestamp, version.actor_id, version.preview) if value)
                version_row = Adw.ActionRow(title=version.summary, subtitle=details)
                if version.content_ast is not None:
                    restore = Gtk.Button(label="Restore", valign=Gtk.Align.CENTER, tooltip_text="Restore this version")
                    restore.connect("clicked", lambda _button, selected=version: self._on_restore_version(selected))
                    version_row.add_suffix(restore)
                row.add_row(version_row)

        def failed(exc: Exception) -> None:
            message = f"Version history is unavailable: {exc}"
            row.set_subtitle("Unavailable")
            row.add_row(Adw.ActionRow(title=message, subtitle="History reads the server operation log."))

        def load() -> None:
            nonlocal loaded
            if loaded:
                return
            loaded = True
            row.set_subtitle("Reading the operation log…")
            loader(populate, failed)

        row.connect("notify::expanded", lambda expander, _param: load() if expander.get_expanded() else None)
        return row

    def _add_comment(self, parent_id: str, entry: Gtk.Entry) -> None:
        text = entry.get_text().strip()
        if not text:
            return
        self._on_add_comment(parent_id, text)
        entry.set_text("")

    def _lazy_section(self, title: str, empty_text: str, loader: SectionLoader) -> Adw.ExpanderRow:
        row = Adw.ExpanderRow(title=title, subtitle="Load on expand")
        loaded = False

        def load() -> None:
            nonlocal loaded
            if loaded:
                return
            loaded = True
            try:
                entries = loader()
            except Exception as exc:  # noqa: BLE001 — surface read failures in the section
                row.add_row(Adw.ActionRow(title=f"{title} unavailable", subtitle=str(exc)))
                return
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
