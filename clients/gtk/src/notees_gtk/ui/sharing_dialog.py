"""Workspace sharing & X25519 key-epoch management dialog."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.protocol.crypto import b64u_encode, public_key_from_private
from notees_gtk.core.sharing import ensure_account_seed, invite_member, rotate_workspace
from notees_gtk.ui.worker import run_in_worker

__all__ = ["SharingDialog"]

_ROLES = ("editor", "member", "owner")
_ROLE_LABELS = ["Editor (full workspace)", "Restricted member (granted subtrees)", "Owner (manage members & keys)"]


class SharingDialog(Adw.Dialog):
    """Manage workspace members and X25519 key epochs for the open workspace."""

    def __init__(
        self,
        *,
        client: NoteesClient,
        master_key: bytes,
        workspace_id: str,
        on_changed: Callable[[], None],
    ) -> None:
        super().__init__(title="Sharing and encryption", content_width=560, content_height=520)
        self._client = client
        self._master_key = master_key
        self._workspace_id = workspace_id
        self._on_changed = on_changed
        self._self_user_id: str | None = None
        self._busy = False

        toolbar = Adw.ToolbarView()
        toolbar.add_top_bar(Adw.HeaderBar())
        root = Gtk.Box(
            orientation=Gtk.Orientation.VERTICAL,
            spacing=12,
            margin_top=12,
            margin_start=24,
            margin_end=24,
            margin_bottom=18,
        )
        toolbar.set_content(root)
        self.set_content(toolbar)

        root.append(Gtk.Label(label="Your X25519 public key", xalign=0, css_classes=["title-4"]))
        self._fingerprint = Gtk.Label(
            label="Loading…",
            xalign=0,
            selectable=True,
            wrap=True,
            css_classes=["monospace", "dim-label"],
        )
        root.append(self._fingerprint)

        self._members_group = Adw.PreferencesGroup(title="Members")
        root.append(self._members_group)

        invite_group = Adw.PreferencesGroup(title="Invite a member")
        self._email_row = Adw.EntryRow(title="Email")
        invite_group.add(self._email_row)
        role_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8, margin_top=8)
        self._role_dropdown = Gtk.DropDown(model=Gtk.StringList.new(_ROLE_LABELS), selected=0, hexpand=True)
        role_box.append(self._role_dropdown)
        self._invite_button = Gtk.Button(label="Invite & seal keys", css_classes=["suggested-action"])
        self._invite_button.connect("clicked", self._on_invite)
        role_box.append(self._invite_button)
        invite_group.add(role_box)
        root.append(invite_group)

        self._rotate_button = Gtk.Button(
            label="Rotate workspace key",
            halign=Gtk.Align.START,
            tooltip_text="Mint a fresh epoch key sealed to every current member",
        )
        self._rotate_button.connect("clicked", self._on_rotate)
        root.append(self._rotate_button)

        self._status = Gtk.Label(label="", xalign=0, wrap=True, css_classes=["dim-label"])
        root.append(self._status)

        self._load()

    def _load(self) -> None:
        self._set_busy(True, "Loading members…")

        def work() -> tuple[bytes, str, dict[str, Any]]:
            seed = ensure_account_seed(self._client, self._master_key)
            me = self._client._get_json("/api/auth/me")
            members = self._client.list_workspace_members(self._workspace_id)
            return seed, str(me["id"]), members

        run_in_worker(work, on_done=self._render, on_error=self._failed)

    def _render(self, result: tuple[bytes, str, dict[str, Any]]) -> None:
        seed, self_id, members = result
        self._self_user_id = self_id
        self._fingerprint.set_label(b64u_encode(public_key_from_private(seed)))
        child = self._members_group.get_first_child()
        while child is not None:
            nxt = child.get_next_sibling()
            self._members_group.remove(child)
            child = nxt
        for member in members["members"]:
            row = Adw.ActionRow(
                title=str(member.get("displayName") or member["email"]),
                subtitle=f"{member['email']} · {member['role']}",
            )
            if member["userId"] != self_id:
                button = Gtk.Button(label="Remove & rotate", valign=Gtk.Align.CENTER, css_classes=["destructive-action"])
                button.connect("clicked", self._on_remove, str(member["userId"]))
                row.add_suffix(button)
            self._members_group.add(row)
        self._set_busy(False, f"Active key epoch: {members['activeEpoch']}")

    def _on_invite(self, *_args: object) -> None:
        email = self._email_row.get_text().strip()
        if not email:
            self._set_busy(False, "Enter an email address.")
            return
        role = _ROLES[self._role_dropdown.get_selected()]
        self._set_busy(True, f"Sealing workspace keys for {email}…")

        def work() -> dict[str, Any]:
            return invite_member(self._client, self._master_key, self._workspace_id, email, role=role)

        def done(_result: dict[str, Any]) -> None:
            self._email_row.set_text("")
            self._on_changed()
            self._load()

        run_in_worker(work, on_done=done, on_error=self._failed)

    def _on_rotate(self, *_args: object) -> None:
        self_id = self._self_user_id
        if self_id is None:
            return
        self._set_busy(True, "Rotating workspace key…")

        def work() -> int:
            return rotate_workspace(self._client, self._master_key, self._workspace_id, self_id)

        def done(epoch: int) -> None:
            self._on_changed()
            self._load()
            self._set_busy(False, f"Rotated to epoch {epoch}.")

        run_in_worker(work, on_done=done, on_error=self._failed)

    def _on_remove(self, _button: Gtk.Button, user_id: str) -> None:
        self_id = self._self_user_id
        if self_id is None:
            return
        self._set_busy(True, "Removing member and rotating keys…")

        def work() -> int:
            return rotate_workspace(
                self._client,
                self._master_key,
                self._workspace_id,
                self_id,
                remove_user_id=user_id,
            )

        def done(epoch: int) -> None:
            self._on_changed()
            self._load()
            self._set_busy(False, f"Member removed; rotated to epoch {epoch}.")

        run_in_worker(work, on_done=done, on_error=self._failed)

    def _failed(self, exc: Exception) -> None:
        self._set_busy(False, str(exc))

    def _set_busy(self, busy: bool, message: str = "") -> None:
        self._busy = busy
        self._status.set_label(message)
        self._invite_button.set_sensitive(not busy)
        self._rotate_button.set_sensitive(not busy)
