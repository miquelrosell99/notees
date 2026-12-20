"""Lazy discussion, history, backlink, mention, and activity page sections."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, GLib, Gtk

from notees_gtk.ui.comments_ops import VersionRecord
from notees_gtk.ui.page_toc import TocEntry

__all__ = ["HistoryStarter", "PageSections", "SectionLoader"]

SectionLoader = Callable[[], Sequence[tuple[str, str]]]
HistoryStarter = Callable[
    [Callable[[Sequence[VersionRecord]], None], Callable[[Exception], None]],
    None,
]


class PageSections(Gtk.Box):
    """Hosted section tabs with lazy graph and relay reads."""

    def __init__(
        self,
        *,
        on_open_node: Callable[[str], None],
        on_add_comment: Callable[[str, str], None],
        on_delete_comment: Callable[[str], None],
        on_restore_version: Callable[[VersionRecord], None],
        on_error: Callable[[str], None],
        on_open_toc: Callable[[str], None] | None = None,
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL)
        self._on_open_toc = on_open_toc or on_open_node
        self._on_open_node = on_open_node
        self._on_add_comment = on_add_comment
        self._on_delete_comment = on_delete_comment
        self._on_restore_version = on_restore_version
        self._on_error = on_error
        self._stack = Adw.ViewStack()
        switcher = Adw.ViewSwitcher(stack=self._stack)
        self._switcher_scroller = Gtk.ScrolledWindow(
            hexpand=True,
            hscrollbar_policy=Gtk.PolicyType.AUTOMATIC,
            vscrollbar_policy=Gtk.PolicyType.NEVER,
            propagate_natural_width=False,
            child=switcher,
        )
        self.append(self._switcher_scroller)
        self._page_titles = Gtk.StringList()
        self._picker = Gtk.DropDown(model=self._page_titles, visible=False)
        self._picker.connect("notify::selected", self._on_picker_selected)
        self.append(self._picker)
        self.append(self._stack)
        self._pages: list[Gtk.Widget] = []
        self._page_ids: list[str] = []
        self._compact = False
        self._responsive_source_id = GLib.timeout_add(250, self._sync_responsive_layout)
        self.connect("map", self._on_map)
        self.connect("unrealize", self._on_unrealize)

    def show_node(
        self,
        *,
        backlinks: SectionLoader,
        unlinked: SectionLoader,
        activity: Mapping[str, str],
        node_id: str,
        comments: SectionLoader,
        history: HistoryStarter,
        toc: Sequence[TocEntry] = (),
    ) -> None:
        for page in self._pages:
            self._stack.remove(page)
        self._pages = []
        self._page_ids = []
        self._page_titles.splice(0, self._page_titles.get_n_items(), [])
        self._add_page("comments", "Comments", self._comments_section(node_id, comments))
        self._add_page("history", "History", self._history_section(history))
        self._add_page("backlinks", "Backlinks", self._lazy_section("Backlinks", "No backlinks yet", backlinks))
        self._add_page("unlinked", "Unlinked", self._lazy_section("Unlinked mentions", "No unlinked mentions", unlinked))
        activity_group = Adw.PreferencesGroup(title="Activity")
        for title, stamp, actor in (
            ("Created", activity.get("created_at", ""), activity.get("created_by", "")),
            ("Edited", activity.get("updated_at", ""), activity.get("updated_by", "")),
        ):
            subtitle = " · ".join(value for value in (stamp, f"by {actor}" if actor else "") if value) or "Unavailable"
            activity_group.add(Adw.ActionRow(title=title, subtitle=subtitle))
        self._add_page("activity", "Activity", activity_group)
        contents = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        if not toc:
            contents.append(Adw.ActionRow(title="No headings on this page"))
        for entry in toc:
            row = Adw.ActionRow(title=entry.title)
            button = Gtk.Button(label="Go to heading", valign=Gtk.Align.CENTER)
            button.connect("clicked", lambda _button, target=entry.node_id: self._on_open_toc(target))
            row.add_suffix(button)
            row.set_margin_start(entry.depth * 12)
            contents.append(row)
        self._add_page("contents", "Contents", contents)

    def _add_page(self, name: str, title: str, child: Gtk.Widget) -> None:
        if isinstance(child, Adw.ExpanderRow):
            container = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
            container.append(child)
            child = container
        self._stack.add_titled(child, name, title)
        self._pages.append(child)
        self._page_ids.append(name)
        self._page_titles.append(title)

    def _on_picker_selected(self, _picker: Gtk.DropDown, _param: object) -> None:
        index = int(self._picker.get_selected())
        if 0 <= index < len(self._page_ids):
            self._stack.set_visible_child_name(self._page_ids[index])

    def _sync_responsive_layout(self) -> bool:
        width = self.get_width()
        compact = 0 < width < 600
        if compact != self._compact:
            self._compact = compact
            self._switcher_scroller.set_visible(not compact)
            self._picker.set_visible(compact)
        if compact:
            visible = self._stack.get_visible_child_name()
            if visible in self._page_ids:
                self._picker.set_selected(self._page_ids.index(visible))
        return True

    def _on_map(self, *_args: object) -> None:
        if not self._responsive_source_id:
            self._responsive_source_id = GLib.timeout_add(250, self._sync_responsive_layout)

    def _on_unrealize(self, *_args: object) -> None:
        if self._responsive_source_id:
            GLib.source_remove(self._responsive_source_id)
            self._responsive_source_id = 0

    def _composer(self, parent_id: str, placeholder: str) -> list[Gtk.Widget]:
        entry = Gtk.Entry(
            placeholder_text=placeholder,
            activates_default=True,
            width_chars=1,
            max_width_chars=40,
            hexpand=True,
        )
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
