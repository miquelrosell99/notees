"""Workspace import/export, feature, trash, and sync administration."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.data.store import NodeRow

__all__ = ["OperationsView"]

_FEATURES = (
    ("tasks", "Tasks"),
    ("events", "Events"),
    ("meetings", "Meetings"),
    ("sources", "Sources"),
    ("persons", "People"),
    ("journal", "Journal"),
    ("readItLater", "Read later"),
)


class OperationsView(Gtk.Box):
    """Native workspace operations with General, Trash, and Sync pages."""

    def __init__(
        self,
        *,
        on_back: Callable[[], None],
        on_import: Callable[[], None],
        on_export: Callable[[], None],
        on_feature: Callable[[str, bool], None],
        on_trash_action: Callable[[str, str], None],
        on_empty_trash: Callable[[], None],
        on_sync: Callable[[], None],
        on_rebuild: Callable[[], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL)
        self._on_feature = on_feature
        self._on_trash_action = on_trash_action
        self._on_empty_trash = on_empty_trash
        self._updating = False
        header = Adw.HeaderBar()
        back = Gtk.Button(icon_name="go-previous-symbolic", tooltip_text="Back to page")
        back.connect("clicked", lambda _button: on_back())
        header.pack_start(back)
        self._stack = Adw.ViewStack()
        switcher = Adw.ViewSwitcher(stack=self._stack)
        header.set_title_widget(switcher)
        self.append(header)
        self.append(self._stack)
        self._general = self._page("General")
        self._trash = self._page("Trash")
        self._sync = self._page("Sync")
        for page, title in ((self._general, "General"), (self._trash, "Trash"), (self._sync, "Sync")):
            self._stack.add_titled(page, title.lower(), title)
        self._feature_group = Adw.PreferencesGroup(title="Workspace features")
        self._box(self._general).append(self._feature_group)
        transfer = Adw.PreferencesGroup(title="Import and export")
        self._box(self._general).append(transfer)
        for label, callback in (("Import Markdown", on_import), ("Export current page as Markdown", on_export)):
            button = Gtk.Button(label=label, halign=Gtk.Align.START)
            button.connect("clicked", lambda _button, action=callback: action())
            transfer.add(button)
        archive = Gtk.Button(label="Archive current page", halign=Gtk.Align.START)
        archive.connect("clicked", lambda _button: self._on_trash_action("archive", ""))
        transfer.add(archive)
        self._trash_group = Adw.PreferencesGroup(title="Trash")
        self._box(self._trash).append(self._trash_group)
        self._archive_group = Adw.PreferencesGroup(title="Archived")
        self._box(self._trash).append(self._archive_group)
        empty = Gtk.Button(label="Empty trash", halign=Gtk.Align.START)
        empty.add_css_class("destructive-action")
        empty.connect("clicked", self._confirm_empty_trash)
        self._trash_group.add(empty)
        self._sync_group = Adw.PreferencesGroup(title="Synchronization")
        self._box(self._sync).append(self._sync_group)
        self._sync_status = Adw.ActionRow(title="Local state")
        self._sync_group.add(self._sync_status)
        for label, callback in (("Sync now", on_sync), ("Verified rebuild from server", on_rebuild)):
            button = Gtk.Button(label=label, halign=Gtk.Align.START)
            button.connect("clicked", lambda _button, action=callback: action())
            self._sync_group.add(button)
        self._outbox_group = Adw.PreferencesGroup(title="Outbox")
        self._box(self._sync).append(self._outbox_group)

    def _page(self, title: str) -> Gtk.ScrolledWindow:
        page = Gtk.ScrolledWindow(hexpand=True, vexpand=True)
        page.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin_top=18, margin_bottom=18, margin_start=18, margin_end=18)
        page.set_child(box)
        page.content = box  # type: ignore[attr-defined]
        return page

    @staticmethod
    def _box(page: Gtk.ScrolledWindow) -> Gtk.Box:
        return page.content  # type: ignore[attr-defined]

    def _replace_group(self, page: Gtk.ScrolledWindow, old_group: Adw.PreferencesGroup, title: str) -> Adw.PreferencesGroup:
        self._box(page).remove(old_group)
        group = Adw.PreferencesGroup(title=title)
        self._box(page).append(group)
        return group

    def show_features(self, states: Mapping[str, Mapping[str, Any]]) -> None:
        self._feature_group = self._replace_group(self._general, self._feature_group, "Workspace features")
        group = self._feature_group
        self._updating = True
        for feature, title in _FEATURES:
            enabled = states.get(feature, {}).get("enabled", True)
            row = Adw.SwitchRow(title=title, active=enabled)
            row.connect("notify::active", self._on_feature_changed, feature)
            group.add(row)
        self._updating = False

    def show_trash(self, trashed: Sequence[NodeRow], archived: Sequence[NodeRow], names: Mapping[str, str]) -> None:
        self._trash_group = self._replace_group(self._trash, self._trash_group, "Trash")
        self._archive_group = self._replace_group(self._trash, self._archive_group, "Archived")
        for group, rows, archived_view in ((self._trash_group, trashed, False), (self._archive_group, archived, True)):
            if not rows:
                group.add(Adw.ActionRow(title="Empty"))
            for node in rows:
                row = Adw.ActionRow(title=names.get(node.id, node.content_plain or node.id))
                if archived_view:
                    button = Gtk.Button(label="Unarchive", valign=Gtk.Align.CENTER)
                    button.connect("clicked", lambda _button, target=node.id: self._on_trash_action("unarchive", target))
                else:
                    button = Gtk.Button(label="Restore", valign=Gtk.Align.CENTER)
                    button.connect("clicked", lambda _button, target=node.id: self._on_trash_action("restore", target))
                row.add_suffix(button)
                if not archived_view:
                    delete = Gtk.Button(label="Delete permanently", valign=Gtk.Align.CENTER)
                    delete.add_css_class("destructive-action")
                    delete.connect("clicked", lambda _button, target=node.id: self._on_trash_action("delete", target))
                    row.add_suffix(delete)
                group.add(row)
        empty = Gtk.Button(label="Empty trash", halign=Gtk.Align.START)
        empty.add_css_class("destructive-action")
        empty.connect("clicked", self._confirm_empty_trash)
        self._trash_group.add(empty)

    def show_sync(
        self,
        *,
        cursor: int,
        pending: int,
        quarantined: int,
        rebuild_pending: bool,
        records: Sequence[Mapping[str, Any]],
    ) -> None:
        self._sync_status.set_subtitle(
            f"Cursor {cursor} · {pending} pending · {quarantined} quarantined"
            + (" · rebuild in progress" if rebuild_pending else "")
        )
        self._outbox_group = self._replace_group(self._sync, self._outbox_group, "Outbox")
        if not records:
            self._outbox_group.add(Adw.ActionRow(title="Outbox empty"))
        for record in records:
            envelope = record["envelope"]
            subtitle = f"{record['state']} · {record['attempts']} attempts"
            if record["reason"]:
                subtitle += f" · {record['reason']}"
            self._outbox_group.add(Adw.ActionRow(title=envelope.op_type, subtitle=subtitle))

    def _on_feature_changed(self, row: Adw.SwitchRow, _param: object, feature: str) -> None:
        if not self._updating:
            self._on_feature(feature, row.get_active())

    def _confirm_empty_trash(self, _button: Gtk.Button) -> None:
        dialog = Gtk.MessageDialog(
            transient_for=self.get_root(),
            modal=True,
            text="Permanently delete every trashed node?",
            secondary_text="This cannot be undone. Pending local edits are preserved."
        )
        dialog.add_button("Cancel", Gtk.ResponseType.CANCEL)
        dialog.add_button("Delete permanently", Gtk.ResponseType.ACCEPT)
        dialog.connect("response", self._empty_trash_response)
        dialog.present()

    def _empty_trash_response(self, dialog: Gtk.MessageDialog, response: Gtk.ResponseType) -> None:
        dialog.destroy()
        if response == Gtk.ResponseType.ACCEPT:
            self._on_empty_trash()
