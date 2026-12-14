"""Encryption identity display and incoming workspace invitations."""

from __future__ import annotations

from collections.abc import Callable

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk, Pango

from notees_gtk.core.api.client import UserPublicKeyRecord, WorkspaceInvitation
from notees_gtk.core.recipient_custody import AccountIdentity, RecipientCustody
from notees_gtk.ui import config_store
from notees_gtk.ui.worker import run_in_worker

__all__ = ["SharingDialog"]


class SharingDialog(Adw.Dialog):
    """Show public fingerprints and accept verified recipient invitations."""

    def __init__(self, *, custody: RecipientCustody, on_accepted: Callable[[], None]) -> None:
        super().__init__(title="Sharing and encryption", content_width=680, content_height=640)
        self._custody = custody
        self._on_accepted = on_accepted
        self._busy = False
        self._status = Gtk.Label(label="Loading encryption identities…", wrap=True, xalign=0)
        self._fingerprint = Gtk.Label(
            label="",
            selectable=True,
            wrap=True,
            wrap_mode=Pango.WrapMode.CHAR,
            xalign=0,
        )
        self._fingerprint.add_css_class("monospace")
        self._invitations = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        self._error = Gtk.Label(label="", wrap=True, xalign=0)
        self._error.add_css_class("error")

        content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin_top=18, margin_bottom=18)
        content.set_margin_start(18)
        content.set_margin_end(18)
        content.append(Gtk.Label(label="Your public fingerprint", xalign=0))
        content.append(self._fingerprint)
        guidance = Gtk.Label(
            label="Compare inviter fingerprints through a trusted channel before accepting a workspace key.",
            wrap=True,
            xalign=0,
        )
        guidance.add_css_class("dim-label")
        content.append(guidance)
        content.append(self._status)
        content.append(self._error)
        content.append(Gtk.Label(label="Incoming invitations", xalign=0))
        content.append(self._invitations)
        scrolled = Gtk.ScrolledWindow(child=content, vexpand=True, hexpand=True)
        toolbar = Adw.ToolbarView()
        header = Adw.HeaderBar(show_title=False)
        toolbar.add_top_bar(header)
        toolbar.set_content(scrolled)
        self.set_child(toolbar)
        self._load()

    def _set_busy(self, busy: bool, message: str = "") -> None:
        self._busy = busy
        self._status.set_label(message)

    def _load(self) -> None:
        if self._busy:
            return
        self._set_busy(True, "Loading encryption identities…")
        self._error.set_label("")

        def work() -> tuple[AccountIdentity, list[WorkspaceInvitation], dict[str, UserPublicKeyRecord]]:
            identity = self._custody.ensure_account_identity()
            invitations = self._custody.incoming_invitations()
            inviters = {
                invitation.created_by: self._custody.inviter_public_key(invitation)
                for invitation in invitations
            }
            return identity, invitations, inviters

        run_in_worker(work, on_done=self._render, on_error=self._failed)

    def _failed(self, exc: Exception) -> None:
        self._set_busy(False)
        self._error.set_label(str(exc))

    def _render(
        self,
        result: tuple[AccountIdentity, list[WorkspaceInvitation], dict[str, UserPublicKeyRecord]],
    ) -> None:
        identity, invitations, inviters = result
        self._set_busy(False)
        self._fingerprint.set_label(identity.fingerprint)
        child = self._invitations.get_first_child()
        while child is not None:
            self._invitations.remove(child)
            child = self._invitations.get_first_child()
        if not invitations:
            self._invitations.append(Gtk.Label(label="No incoming invitations.", xalign=0))
            return
        for invitation in invitations:
            self._invitations.append(self._invitation_row(invitation, inviters[invitation.created_by]))

    def _invitation_row(
        self, invitation: WorkspaceInvitation, inviter: UserPublicKeyRecord
    ) -> Gtk.Widget:
        verified = config_store.is_workspace_fingerprint_verified(
            self._custody.server_url, invitation.created_by, inviter.fingerprint
        )
        row = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        row.add_css_class("card")
        title = Gtk.Label(label=f"{invitation.workspace_id} · {invitation.role}", xalign=0, wrap=True)
        row.append(title)
        pending = invitation.status == "awaiting-key" or invitation.wrap is None
        state = "Waiting for the owner to hand off your encryption key." if pending else "Key handoff is ready."
        if invitation.status == "accepted":
            state = "Accepted."
        status = Gtk.Label(label=state, xalign=0, wrap=True)
        row.append(status)
        fingerprint = Gtk.Label(
            label=f"Inviter fingerprint: {inviter.fingerprint}",
            selectable=True,
            wrap=True,
            wrap_mode=Pango.WrapMode.CHAR,
            xalign=0,
        )
        fingerprint.add_css_class("monospace")
        row.append(fingerprint)
        verification = Gtk.Label(label="Verified" if verified else "Unverified", xalign=0)
        row.append(verification)
        actions = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        verify = Gtk.Button(label="Verify fingerprint", sensitive=not verified and not self._busy)
        verify.connect("clicked", lambda _button: self._verify(invitation, inviter))
        actions.append(verify)
        accept = Gtk.Button(label="Accept", sensitive=verified and not pending and not self._busy)
        accept.add_css_class("suggested-action")
        accept.connect("clicked", lambda _button: self._accept(invitation, inviter, status)
        )
        actions.append(accept)
        row.append(actions)
        return row

    def _verify(self, invitation: WorkspaceInvitation, inviter: UserPublicKeyRecord) -> None:
        config_store.set_workspace_fingerprint_verified(
            self._custody.server_url, invitation.created_by, inviter.fingerprint
        )
        self._load()

    def _accept(
        self,
        invitation: WorkspaceInvitation,
        inviter: UserPublicKeyRecord,
        status: Gtk.Label,
    ) -> None:
        if self._busy:
            return
        self._set_busy(True, "Accepting invitation…")
        status.set_label("Accepting…")

        def work() -> None:
            self._custody.accept_invitation(
                invitation,
                verified_inviter_fingerprint=inviter.fingerprint,
            )

        def done(_result: None) -> None:
            self._set_busy(False)
            self._on_accepted()
            self._load()

        run_in_worker(work, on_done=done, on_error=self._failed)
