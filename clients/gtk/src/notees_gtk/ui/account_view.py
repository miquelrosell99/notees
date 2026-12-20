"""Native account profile, recovery, and user-machine administration."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gdk, Gtk

__all__ = ["AccountView"]


class AccountView(Gtk.Box):
    """Edit account profile and security state through typed callbacks."""

    def __init__(
        self,
        *,
        on_back: Callable[[], None],
        on_profile: Callable[[dict[str, Any]], None],
        on_password: Callable[[str, str], None],
        on_recovery: Callable[[], None],
        on_create_key: Callable[[str], None],
        on_revoke_key: Callable[[str], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL)
        self._on_revoke_key = on_revoke_key
        self._recovery_rows: list[Adw.ActionRow] = []
        self._api_key_rows: list[Adw.ActionRow] = []
        header = Adw.HeaderBar()
        back = Gtk.Button(icon_name="go-previous-symbolic", tooltip_text="Back to page")
        back.connect("clicked", lambda _button: on_back())
        header.pack_start(back)
        self._stack = Adw.ViewStack()
        header.set_title_widget(Adw.ViewSwitcher(stack=self._stack))
        self.append(header)
        self.append(self._stack)

        profile = self._page()
        security = self._page()
        keys = self._page()
        self._stack.add_titled(profile, "profile", "Profile")
        self._stack.add_titled(security, "security", "Security")
        self._stack.add_titled(keys, "keys", "API keys")
        self._profile_box = profile
        self._security_box = security
        self._keys_box = keys

        profile_group = Adw.PreferencesGroup(title="Account profile")
        profile.append(profile_group)
        self._display_name = self._entry(profile_group, "Display name")
        self._name = self._entry(profile_group, "Given name")
        self._surnames = self._entry(profile_group, "Surnames")
        self._avatar_url = self._entry(profile_group, "Avatar URL")
        save = Gtk.Button(label="Save profile", halign=Gtk.Align.START, css_classes=["suggested-action"])
        save.connect("clicked", lambda _button: on_profile(self._profile_fields()))
        profile.append(save)

        password_group = Adw.PreferencesGroup(title="Password")
        security.append(password_group)
        self._current_password = Adw.PasswordEntryRow(title="Current password")
        password_group.add(self._current_password)
        self._new_password = Adw.PasswordEntryRow(title="New password")
        password_group.add(self._new_password)
        self._confirm_password = Adw.PasswordEntryRow(title="Confirm new password")
        password_group.add(self._confirm_password)
        change = Gtk.Button(label="Change password", halign=Gtk.Align.START)
        change.connect("clicked", lambda _button: on_password(self._current_password.get_text(), self._new_password.get_text()))
        password_group.add(change)

        recovery_group = Adw.PreferencesGroup(title="Recovery codes", description="Generating a new set revokes the previous one. Plaintext codes appear once and never leave this device.")
        security.append(recovery_group)
        self._recovery_group = recovery_group
        generate = Gtk.Button(label="Generate new recovery codes", halign=Gtk.Align.START)
        generate.connect("clicked", lambda _button: on_recovery())
        recovery_group.add(generate)

        create_group = Adw.PreferencesGroup(title="Create user API key", description="The token appears once. Its master-key wrap is generated locally.")
        keys.append(create_group)
        self._key_name = Adw.EntryRow(title="Key name")
        create_group.add(self._key_name)
        create = Gtk.Button(label="Create API key", halign=Gtk.Align.START, css_classes=["suggested-action"])
        create.connect("clicked", lambda _button: on_create_key(self._key_name.get_text().strip()))
        create_group.add(create)
        self._api_keys_group = Adw.PreferencesGroup(title="Active user API keys")
        keys.append(self._api_keys_group)

    def _page(self) -> Gtk.Box:
        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, vexpand=True)
        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin_top=18, margin_bottom=18, margin_start=18, margin_end=18)
        scrolled.set_child(box)
        outer.append(scrolled)
        return outer

    @staticmethod
    def _entry(group: Adw.PreferencesGroup, title: str) -> Adw.EntryRow:
        row = Adw.EntryRow(title=title)
        group.add(row)
        return row

    def _profile_fields(self) -> dict[str, Any]:
        def nullable(row: Adw.EntryRow) -> str | None:
            value = row.get_text().strip()
            return value or None

        return {
            "displayName": nullable(self._display_name),
            "name": nullable(self._name),
            "surnames": nullable(self._surnames),
            "avatarUrl": nullable(self._avatar_url),
        }

    def password_values(self) -> tuple[str, str, str]:
        """Return current, new, and confirmation values for validation."""
        return self._current_password.get_text(), self._new_password.get_text(), self._confirm_password.get_text()

    def show_profile(self, user: Mapping[str, Any]) -> None:
        """Populate the profile form without replacing in-flight field edits."""
        self._display_name.set_text(str(user.get("displayName") or ""))
        self._name.set_text(str(user.get("name") or ""))
        self._surnames.set_text(str(user.get("surnames") or ""))
        self._avatar_url.set_text(str(user.get("avatarUrl") or ""))

    def show_recovery(self, codes: Sequence[Mapping[str, Any]]) -> None:
        """Show only opaque recovery ids and creation stamps."""
        for row in self._recovery_rows:
            self._recovery_group.remove(row)
        self._recovery_rows = []
        if not codes:
            self._recovery_rows.append(Adw.ActionRow(title="No recovery codes installed"))
        for code in codes:
            self._recovery_rows.append(Adw.ActionRow(title=str(code.get("id") or ""), subtitle=f"Created {code.get('createdAt') or 'unknown'}"))
        for row in self._recovery_rows:
            self._recovery_group.add(row)

    def show_api_keys(self, keys: Sequence[Mapping[str, Any]]) -> None:
        """Render active user-machine credentials with revoke actions."""
        group = self._api_keys_group
        for row in self._api_key_rows:
            group.remove(row)
        self._api_key_rows = []
        active_keys = [key for key in keys if key.get("revokedAt") is None]
        if not active_keys:
            self._api_key_rows.append(Adw.ActionRow(title="No user API keys"))
        for key in active_keys:
            key_id = str(key.get("id") or "")
            row = Adw.ActionRow(title=str(key.get("name") or key_id), subtitle=f"{key.get('keyPrefix') or key_id} · created {key.get('createdAt') or 'unknown'}")
            button = Gtk.Button(label="Revoke", valign=Gtk.Align.CENTER)
            button.add_css_class("destructive-action")
            button.connect("clicked", lambda _button, target=key_id: self._on_revoke_key(target))
            row.add_suffix(button)
            self._api_key_rows.append(row)
        for row in self._api_key_rows:
            group.add(row)

    def show_once(self, title: str, text: str) -> None:
        """Show one-time secret material in a selectable native dialog."""
        dialog = Adw.Dialog(title=title, content_width=560, content_height=360)
        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        label = Gtk.Label(label=text, xalign=0, wrap=True, selectable=True)
        body.append(label)
        copy = Gtk.Button(label="Copy")
        copy.connect("clicked", lambda _button: self._copy(text))
        body.append(copy)
        close = Gtk.Button(label="Close")
        close.connect("clicked", lambda _button: dialog.close())
        body.append(close)
        dialog.set_child(body)
        dialog.present(self)

    @staticmethod
    def _copy(text: str) -> None:
        display = Gdk.Display.get_default()
        if display is not None:
            display.get_clipboard().set(text)
