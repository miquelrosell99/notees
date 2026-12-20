"""Workspace members, sealed publications, recipients, and key custody."""

from __future__ import annotations

import time
from collections.abc import Callable
from html.parser import HTMLParser
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.crypto import b64u_encode, public_key_from_private
from notees_gtk.core.publications import (
    PublicationResult,
    create_node_grant,
    generate_confidential_passphrase,
    open_confidential_artifact,
    publish_confidential,
    publish_live,
    publish_snapshot,
    reseal_snapshot,
)
from notees_gtk.core.shared_space_runtime import SharedSpaceRuntime
from notees_gtk.core.sharing import ensure_account_seed, invite_member, rotate_workspace
from notees_gtk.core.sync.engine import SyncEngine
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.worker import run_in_worker

__all__ = ["SharingDialog"]

_ROLES = ("editor", "member", "owner")
_ROLE_LABELS = ["Editor (full workspace)", "Restricted member (granted subtrees)", "Owner (manage members & keys)"]


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self._hidden = 0

    def handle_starttag(self, tag: str, _attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"script", "style", "head"}:
            self._hidden += 1
        elif tag in {"p", "li", "h1", "h2", "h3", "br"}:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style", "head"}:
            self._hidden = max(0, self._hidden - 1)
        elif tag in {"p", "li", "h1", "h2", "h3"}:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._hidden:
            self.parts.append(data)


def _plain_html(document: bytes) -> str:
    parser = _TextExtractor()
    parser.feed(document.decode("utf-8"))
    lines = [" ".join(line.split()) for line in "".join(parser.parts).splitlines()]
    return "\n".join(line for line in lines if line).strip()


class SharingDialog(Adw.Dialog):
    """Manage members, X25519 epochs, and client-sealed sharing workflows."""

    def __init__(
        self,
        *,
        client: NoteesClient,
        store: LocalStore,
        engine: SyncEngine,
        master_key: bytes,
        workspace_id: str,
        node_id: str | None,
        node_title: str,
        actor_id: str,
        device_id: str,
        clock: Clock,
        shared_space_runtime: SharedSpaceRuntime,
        on_open_workspace: Callable[[str], None],
        on_changed: Callable[[], None],
    ) -> None:
        super().__init__(title="Sharing and encryption", content_width=680, content_height=700)
        self._client = client
        self._store = store
        self._engine = engine
        self._master_key = master_key
        self._workspace_id = workspace_id
        self._node_id = node_id
        self._node_title = node_title
        self._actor_id = actor_id
        self._device_id = device_id
        self._clock = clock
        self._shared_space_runtime = shared_space_runtime
        self._on_open_workspace = on_open_workspace
        self._on_changed = on_changed
        self._self_user_id: str | None = None
        self._links: dict[str, str] = {}
        self._dynamic_rows: dict[Adw.PreferencesGroup, list[Gtk.Widget]] = {}

        toolbar = Adw.ToolbarView()
        toolbar.add_top_bar(Adw.HeaderBar())
        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self._stack = Adw.ViewStack(hexpand=True, vexpand=True)
        root.append(self._stack)
        switcher = Adw.ViewSwitcherBar(stack=self._stack, reveal=True)
        root.append(switcher)
        self._status = Gtk.Label(
            label="",
            xalign=0,
            wrap=True,
            css_classes=["dim-label"],
            margin_start=18,
            margin_end=18,
            margin_top=8,
            margin_bottom=8,
        )
        root.append(self._status)
        toolbar.set_content(root)
        self.set_child(toolbar)

        self._build_members_page()
        self._build_publications_page()
        self._build_confidential_page()
        self._build_inbox_page()
        self._build_shared_spaces_page()
        self._load_members()
        self._load_publications()
        self._load_inbox()
        self._load_shared_spaces()

    def _page(self, name: str, title: str) -> Gtk.Box:
        box = Gtk.Box(
            orientation=Gtk.Orientation.VERTICAL,
            spacing=12,
            margin_top=12,
            margin_start=18,
            margin_end=18,
            margin_bottom=18,
        )
        scrolled = Gtk.ScrolledWindow(child=box, hscrollbar_policy=Gtk.PolicyType.NEVER)
        self._stack.add_titled(scrolled, name, title)
        return box

    def _add(self, group: Adw.PreferencesGroup, row: Gtk.Widget) -> None:
        group.add(row)
        self._dynamic_rows.setdefault(group, []).append(row)

    def _clear_group(self, group: Adw.PreferencesGroup) -> None:
        for row in self._dynamic_rows.pop(group, []):
            group.remove(row)

    def _build_members_page(self) -> None:
        root = self._page("members", "Members")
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

    def _build_publications_page(self) -> None:
        root = self._page("publications", "Links")
        root.append(
            Gtk.Label(
                label=f"Publish “{self._node_title}” as a read-only sealed snapshot or a live subtree link.",
                xalign=0,
                wrap=True,
            )
        )
        self._publish_mode = Gtk.DropDown(model=Gtk.StringList.new(["Static snapshot", "Live read-only link"]), selected=0)
        root.append(self._publish_mode)
        self._expiry_days = Adw.EntryRow(title="Expires after days (optional)")
        self._max_accesses = Adw.EntryRow(title="Maximum opens (optional)")
        policy_group = Adw.PreferencesGroup(title="Lifecycle policy")
        policy_group.add(self._expiry_days)
        policy_group.add(self._max_accesses)
        root.append(policy_group)
        self._publish_button = Gtk.Button(label="Publish sealed link", css_classes=["suggested-action"], sensitive=self._node_id is not None)
        self._publish_button.connect("clicked", self._on_publish)
        root.append(self._publish_button)
        self._link_output = Gtk.Label(xalign=0, selectable=True, wrap=True, css_classes=["monospace"])
        root.append(self._link_output)
        self._copy_link_button = Gtk.Button(label="Copy new link", sensitive=False, halign=Gtk.Align.START)
        self._copy_link_button.connect("clicked", lambda _button: self._copy(self._link_output.get_label(), "Link copied."))
        root.append(self._copy_link_button)
        self._shares_group = Adw.PreferencesGroup(title="Publications and recipients")
        root.append(self._shares_group)

        grant_group = Adw.PreferencesGroup(title="Grant a workspace member access to this subtree")
        self._grant_email = Adw.EntryRow(title="Member email")
        self._grant_role = Gtk.DropDown(model=Gtk.StringList.new(["Read", "Edit"]), selected=0)
        self._grant_button = Gtk.Button(label="Create grant", sensitive=self._node_id is not None)
        self._grant_button.connect("clicked", self._on_create_grant)
        grant_group.add(self._grant_email)
        grant_group.add(self._grant_role)
        grant_group.add(self._grant_button)
        root.append(grant_group)
        self._grants_group = Adw.PreferencesGroup(title="Subtree grants")
        root.append(self._grants_group)

    def _build_confidential_page(self) -> None:
        root = self._page("confidential", "Confidential")
        root.append(
            Gtk.Label(
                label="For someone outside this workspace. The password travels separately; the relay stores only ciphertext.",
                xalign=0,
                wrap=True,
            )
        )
        self._confidential_email = Adw.EntryRow(title="Recipient email")
        self._confidential_password = Adw.PasswordEntryRow(title="Out-of-band password", text=generate_confidential_passphrase())
        form = Adw.PreferencesGroup(title="Recipient and password")
        form.add(self._confidential_email)
        form.add(self._confidential_password)
        root.append(form)
        self._confidential_button = Gtk.Button(
            label="Publish confidential share", css_classes=["suggested-action"], sensitive=self._node_id is not None
        )
        self._confidential_button.connect("clicked", self._on_confidential)
        root.append(self._confidential_button)
        self._confidential_status = Gtk.Label(xalign=0, selectable=True, wrap=True)
        root.append(self._confidential_status)

    def _build_inbox_page(self) -> None:
        root = self._page("inbox", "Received")
        root.append(Gtk.Label(label="Confidential shares decrypt locally after you enter their out-of-band password.", xalign=0, wrap=True))
        self._inbox_group = Adw.PreferencesGroup(title="Shares addressed to you")
        root.append(self._inbox_group)

    def _build_shared_spaces_page(self) -> None:
        root = self._page("shared-spaces", "Shared spaces")
        root.append(
            Gtk.Label(
                label="Mirror this subtree into an independently encrypted workspace. Reader mirrors source changes; editor also mirrors shared edits back.",
                xalign=0,
                wrap=True,
            )
        )
        self._shared_space_mode = Gtk.DropDown(model=Gtk.StringList.new(["Reader", "Editor"]), selected=0)
        root.append(self._shared_space_mode)
        self._shared_space_create = Gtk.Button(
            label="Create shared space", css_classes=["suggested-action"], sensitive=self._node_id is not None
        )
        self._shared_space_create.connect("clicked", self._on_create_shared_space)
        root.append(self._shared_space_create)
        self._shared_spaces_group = Adw.PreferencesGroup(title="Source links and mirror status")
        root.append(self._shared_spaces_group)

    def _load_shared_spaces(self) -> None:
        run_in_worker(
            lambda: self._client.list_shared_spaces(self._workspace_id),
            on_done=self._render_shared_spaces,
            on_error=self._failed,
        )

    def _render_shared_spaces(self, result: dict[str, Any]) -> None:
        self._clear_group(self._shared_spaces_group)
        records = result["sharedSpaces"]
        if not records:
            self._add(self._shared_spaces_group, Adw.ActionRow(title="No live shared spaces for this workspace"))
        for record in records:
            status = self._shared_space_runtime.status(str(record["id"]))
            if record["revokedAt"] is not None:
                state = "Revoked"
            elif status is None:
                state = "Not running"
            else:
                state = "Leader" if status["leader"] else "Following"
            root_label = "This subtree" if record["rootNodeId"] == self._node_id else f"Root {record['rootNodeId']}"
            rejected = len((status or {}).get("rejected", []))
            details = f"{root_label} · {state} · target {record['sharedWorkspaceId']}"
            if status and status.get("lastError"):
                details += f" · {status['lastError']}"
            if rejected:
                details += f" · {rejected} rejected"
            row = Adw.ActionRow(title=details, subtitle=record["id"])
            if record["revokedAt"] is None:
                open_button = Gtk.Button(label="Open target", valign=Gtk.Align.CENTER)
                open_button.connect("clicked", lambda _button, target=str(record["sharedWorkspaceId"]): self._on_open_workspace(target))
                row.add_suffix(open_button)
                if rejected:
                    retry = Gtk.Button(label="Retry", valign=Gtk.Align.CENTER)
                    retry.connect("clicked", self._on_retry_shared_space, str(record["id"]))
                    row.add_suffix(retry)
                revoke = Gtk.Button(label="Revoke", valign=Gtk.Align.CENTER, css_classes=["destructive-action"])
                revoke.connect("clicked", self._on_revoke_shared_space, str(record["id"]))
                row.add_suffix(revoke)
            self._add(self._shared_spaces_group, row)
        self._set_busy(False)

    def _on_create_shared_space(self, *_args: object) -> None:
        node_id = self._node_id
        if node_id is None:
            return
        mode = "read-write" if self._shared_space_mode.get_selected() == 1 else "read"
        self._set_busy("Creating independently keyed shared space…")

        def done(record: dict[str, Any]) -> None:
            self._set_busy(False, f"Shared space {record['id']} is running.")
            self._on_changed()
            self._load_shared_spaces()

        run_in_worker(lambda: self._shared_space_runtime.create(node_id, mode=mode), on_done=done, on_error=self._failed)

    def _on_revoke_shared_space(self, _button: Gtk.Button, shared_space_id: str) -> None:
        self._set_busy("Revoking shared space…")
        run_in_worker(
            lambda: self._shared_space_runtime.revoke(shared_space_id),
            on_done=lambda _result: self._load_shared_spaces(),
            on_error=self._failed,
        )

    def _on_retry_shared_space(self, _button: Gtk.Button, shared_space_id: str) -> None:
        self._set_busy("Retrying rejected inputs…")
        run_in_worker(
            lambda: self._shared_space_runtime.retry_rejected(shared_space_id),
            on_done=lambda _result: self._load_shared_spaces(),
            on_error=self._failed,
        )

    def _load_members(self) -> None:
        self._set_busy("Loading members…")

        def work() -> tuple[bytes, str, dict[str, Any]]:
            seed = ensure_account_seed(self._client, self._master_key)
            me = self._client._get_json("/api/auth/me")
            members = self._client.list_workspace_members(self._workspace_id)
            return seed, str(me["id"]), members

        run_in_worker(work, on_done=self._render_members, on_error=self._failed)

    def _render_members(self, result: tuple[bytes, str, dict[str, Any]]) -> None:
        seed, self_id, members = result
        self._self_user_id = self_id
        self._fingerprint.set_label(b64u_encode(public_key_from_private(seed)))
        self._clear_group(self._members_group)
        for member in members["members"]:
            row = Adw.ActionRow(
                title=str(member.get("displayName") or member["email"]),
                subtitle=f"{member['email']} · {member['role']}",
            )
            if member["userId"] != self_id:
                button = Gtk.Button(label="Remove & rotate", valign=Gtk.Align.CENTER, css_classes=["destructive-action"])
                button.connect("clicked", self._on_remove, str(member["userId"]))
                row.add_suffix(button)
            self._add(self._members_group,row)
        self._set_busy(False, f"Active key epoch: {members['activeEpoch']}")

    def _load_publications(self) -> None:
        node_id = self._node_id
        if node_id is None:
            self._add(self._shares_group,Adw.ActionRow(title="Open a page to publish or grant a subtree."))
            return

        def work() -> tuple[dict[str, Any], dict[str, Any]]:
            return self._client.list_shares(node_id=node_id), self._client.list_grants(node_id)

        run_in_worker(work, on_done=self._render_publications, on_error=self._failed)

    def _render_publications(self, result: tuple[dict[str, Any], dict[str, Any]]) -> None:
        shares, grants = result
        self._clear_group(self._shares_group)
        if not shares["shares"]:
            self._add(self._shares_group,Adw.ActionRow(title="No publications yet"))
        for share in shares["shares"]:
            kind = str(share.get("mode") or share["kind"])
            row = Adw.ActionRow(
                title=f"{share['kind']} · {kind}",
                subtitle=f"{share.get('displayName') or 'Sealed publication'} · {share.get('accessCount', 0)} opens",
            )
            if share.get("revokedAt") is not None:
                row.set_subtitle("Revoked")
            if share["kind"] == "link" and share.get("mode") != "live" and share.get("revokedAt") is None:
                reseal = Gtk.Button(label="Reseal", valign=Gtk.Align.CENTER)
                reseal.connect("clicked", self._on_reseal, str(share["id"]))
                row.add_suffix(reseal)
            if str(share["id"]) in self._links:
                copy = Gtk.Button(label="Copy", valign=Gtk.Align.CENTER)
                copy.connect("clicked", lambda _button, sid=str(share["id"]): self._copy(self._links[sid], "Link copied."))
                row.add_suffix(copy)
            if share.get("revokedAt") is None:
                revoke = Gtk.Button(label="Revoke", valign=Gtk.Align.CENTER)
                revoke.connect("clicked", self._on_revoke_share, str(share["id"]))
                row.add_suffix(revoke)
            if share.get("hasArtifact"):
                purge = Gtk.Button(label="Purge", valign=Gtk.Align.CENTER, css_classes=["destructive-action"])
                purge.connect("clicked", self._on_purge_share, str(share["id"]))
                row.add_suffix(purge)
            self._add(self._shares_group,row)

        self._clear_group(self._grants_group)
        if not grants["grants"]:
            self._add(self._grants_group,Adw.ActionRow(title="No subtree grants yet"))
        for grant in grants["grants"]:
            row = Adw.ActionRow(
                title=str(grant.get("granteeEmail") or grant.get("granteeUserId") or "Member"),
                subtitle=f"{grant['role']} access",
            )
            revoke = Gtk.Button(label="Revoke", valign=Gtk.Align.CENTER)
            revoke.connect("clicked", self._on_revoke_grant, str(grant["id"]))
            row.add_suffix(revoke)
            self._add(self._grants_group,row)
        self._set_busy(False)

    def _load_inbox(self) -> None:
        run_in_worker(self._client.sharing_inbox, on_done=self._render_inbox, on_error=self._failed)

    def _render_inbox(self, result: dict[str, Any]) -> None:
        self._clear_group(self._inbox_group)
        confidential = result.get("confidential", [])
        grants = result.get("grants", [])
        if not confidential and not grants:
            self._add(self._inbox_group,Adw.ActionRow(title="No received shares"))
        for share in confidential:
            row = Adw.ActionRow(
                title=str(share.get("displayName") or "Confidential share"),
                subtitle=f"From {share.get('grantedByEmail') or 'workspace owner'}",
            )
            password = Gtk.PasswordEntry(show_peek_icon=True, placeholder_text="Password", width_chars=16)
            open_button = Gtk.Button(label="Open", valign=Gtk.Align.CENTER)
            open_button.connect("clicked", self._on_open_received, share, password)
            row.add_suffix(password)
            row.add_suffix(open_button)
            self._add(self._inbox_group,row)
        for grant in grants:
            self._add(self._inbox_group,
                Adw.ActionRow(
                    title=f"{grant['role']} subtree grant",
                    subtitle=f"From {grant.get('grantedByEmail') or 'workspace owner'} · open its workspace to read",
                )
            )

    def _policy(self) -> tuple[int | None, int | None]:
        days_text = self._expiry_days.get_text().strip()
        accesses_text = self._max_accesses.get_text().strip()
        days = int(days_text) if days_text else None
        accesses = int(accesses_text) if accesses_text else None
        if days is not None and days <= 0 or accesses is not None and accesses <= 0:
            raise ValueError("Expiry days and maximum opens must be positive.")
        expires_at = int(time.time() * 1000) + days * 86_400_000 if days is not None else None
        return expires_at, accesses

    def _on_publish(self, *_args: object) -> None:
        node_id = self._node_id
        if node_id is None:
            return
        try:
            expires_at, accesses = self._policy()
        except ValueError as exc:
            self._failed(exc)
            return
        live = self._publish_mode.get_selected() == 1
        self._set_busy("Publishing sealed live link…" if live else "Publishing sealed snapshot…")

        def work() -> PublicationResult:
            if live:
                return publish_live(
                    self._client,
                    self._engine,
                    self._store,
                    self._master_key,
                    workspace_id=self._workspace_id,
                    node_id=node_id,
                    actor_id=self._actor_id,
                    device_id=self._device_id,
                    clock=self._clock,
                    expires_at=expires_at,
                    max_accesses=accesses,
                )
            return publish_snapshot(
                self._client,
                self._store,
                workspace_id=self._workspace_id,
                node_id=node_id,
                expires_at=expires_at,
                max_accesses=accesses,
            )

        run_in_worker(work, on_done=self._published, on_error=self._failed)

    def _published(self, result: PublicationResult) -> None:
        share_id = str(result.entry.get("id") or "")
        if share_id:
            self._links[share_id] = result.url
        self._link_output.set_label(result.url)
        self._copy_link_button.set_sensitive(True)
        self._set_busy(False, "Published. The decryption key exists only in this link's fragment.")
        self._load_publications()

    def _on_reseal(self, _button: Gtk.Button, share_id: str) -> None:
        node_id = self._node_id
        if node_id is None:
            return
        self._set_busy("Resealing current content…")
        run_in_worker(
            lambda: reseal_snapshot(self._client, self._store, workspace_id=self._workspace_id, node_id=node_id, share_id=share_id),
            on_done=self._published,
            on_error=self._failed,
        )

    def _on_revoke_share(self, _button: Gtk.Button, share_id: str) -> None:
        self._set_busy("Revoking share…")

        def done(_result: dict[str, Any]) -> None:
            self._links.pop(share_id, None)
            self._load_publications()

        run_in_worker(lambda: self._client.revoke_share(share_id), on_done=done, on_error=self._failed)

    def _on_purge_share(self, _button: Gtk.Button, share_id: str) -> None:
        self._set_busy("Purging sealed artifact…")

        def done(_result: None) -> None:
            self._links.pop(share_id, None)
            self._load_publications()

        run_in_worker(lambda: self._client.purge_share_artifact(share_id), on_done=done, on_error=self._failed)

    def _on_confidential(self, *_args: object) -> None:
        node_id = self._node_id
        email = self._confidential_email.get_text().strip()
        password = self._confidential_password.get_text()
        if node_id is None or not email or not password:
            self._set_busy(False, "Recipient email and password are required.")
            return
        try:
            expires_at, accesses = self._policy()
        except ValueError as exc:
            self._failed(exc)
            return
        self._set_busy(f"Sealing for {email}…")
        run_in_worker(
            lambda: publish_confidential(
                self._client,
                self._store,
                workspace_id=self._workspace_id,
                node_id=node_id,
                recipient_email=email,
                display_name=self._node_title,
                password=password,
                expires_at=expires_at,
                max_accesses=accesses,
            ),
            on_done=lambda _result: self._confidential_published(email, password),
            on_error=self._failed,
        )

    def _confidential_published(self, email: str, password: str) -> None:
        self._confidential_status.set_label(f"Published for {email}. Share this password separately: {password}")
        self._set_busy(False, "Confidential share published.")
        self._load_publications()
        self._load_inbox()

    def _on_create_grant(self, *_args: object) -> None:
        node_id = self._node_id
        email = self._grant_email.get_text().strip()
        if node_id is None or not email:
            self._set_busy(False, "Enter a member email for the subtree grant.")
            return
        role = "edit" if self._grant_role.get_selected() == 1 else "read"
        self._set_busy(f"Creating {role} grant for {email}…")

        def work() -> dict[str, Any]:
            result, upgraded = create_node_grant(
                self._client,
                self._engine.crypto,
                self._master_key,
                workspace_id=self._workspace_id,
                node_id=node_id,
                recipient_email=email,
                role=role,
            )
            self._engine.set_crypto(upgraded)
            return result

        run_in_worker(work, on_done=lambda _result: self._load_publications(), on_error=self._failed)

    def _on_revoke_grant(self, _button: Gtk.Button, grant_id: str) -> None:
        self._set_busy("Revoking subtree grant…")
        run_in_worker(lambda: self._client.revoke_grant(grant_id), on_done=lambda _result: self._load_publications(), on_error=self._failed)

    def _on_open_received(self, _button: Gtk.Button, share: dict[str, Any], password_entry: Gtk.PasswordEntry) -> None:
        password = password_entry.get_text()
        if not password:
            self._set_busy(False, "Enter the confidential share password.")
            return
        self._set_busy("Fetching and decrypting confidential share…")

        def work() -> bytes:
            sealed = self._client.confidential_artifact(str(share["id"]))
            return open_confidential_artifact(sealed["artifact"], password, sealed["salt"], sealed["kdf"])

        run_in_worker(work, on_done=lambda document: self._show_received(str(share.get("displayName") or "Shared page"), document), on_error=self._failed)

    def _show_received(self, title: str, document: bytes) -> None:
        self._set_busy(False, "Confidential share decrypted locally.")
        dialog = Adw.Dialog(title=title, content_width=600, content_height=560)
        view = Gtk.TextView(editable=False, cursor_visible=False, wrap_mode=Gtk.WrapMode.WORD_CHAR, left_margin=18, right_margin=18, top_margin=18, bottom_margin=18)
        view.get_buffer().set_text(_plain_html(document), -1)
        dialog.set_child(Gtk.ScrolledWindow(child=view))
        dialog.present(self)

    def _on_invite(self, *_args: object) -> None:
        email = self._email_row.get_text().strip()
        if not email:
            self._set_busy(False, "Enter an email address.")
            return
        role = _ROLES[self._role_dropdown.get_selected()]
        self._set_busy(f"Sealing workspace keys for {email}…")

        def work() -> dict[str, Any]:
            return invite_member(self._client, self._master_key, self._workspace_id, email, role=role)

        def done(_result: dict[str, Any]) -> None:
            self._email_row.set_text("")
            self._on_changed()
            self._load_members()

        run_in_worker(work, on_done=done, on_error=self._failed)

    def _on_rotate(self, *_args: object) -> None:
        self_id = self._self_user_id
        if self_id is None:
            return
        self._set_busy("Rotating workspace key…")

        def work() -> int:
            return rotate_workspace(self._client, self._master_key, self._workspace_id, self_id)

        def done(epoch: int) -> None:
            self._on_changed()
            self._load_members()
            self._set_busy(False, f"Rotated to epoch {epoch}.")

        run_in_worker(work, on_done=done, on_error=self._failed)

    def _on_remove(self, _button: Gtk.Button, user_id: str) -> None:
        self_id = self._self_user_id
        if self_id is None:
            return
        self._set_busy("Removing member and rotating keys…")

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
            self._load_members()
            self._set_busy(False, f"Member removed; rotated to epoch {epoch}.")

        run_in_worker(work, on_done=done, on_error=self._failed)

    def _copy(self, text: str, message: str) -> None:
        if text:
            self.get_display().get_clipboard().set(text)
            self._set_busy(False, message)

    def _failed(self, exc: Exception) -> None:
        self._set_busy(False, str(exc))

    def _set_busy(self, busy: bool | str = True, message: str = "") -> None:
        if isinstance(busy, str):
            message = busy
            busy = True
        self._status.set_label(message)
        self._invite_button.set_sensitive(not busy)
        self._rotate_button.set_sensitive(not busy)
        self._publish_button.set_sensitive(not busy and self._node_id is not None)
        self._confidential_button.set_sensitive(not busy and self._node_id is not None)
        self._grant_button.set_sensitive(not busy and self._node_id is not None)
        self._shared_space_create.set_sensitive(not busy and self._node_id is not None)
