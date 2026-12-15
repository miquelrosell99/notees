"""Account identity, recipient key custody, invitations, and epoch rotation.

The account private identity and every workspace key open locally under the
unlocked master key. Recipient wraps are selected by their own epoch; legacy
creator singletons dual-read as epoch 0. Write providers refresh custody at
engine boundaries so removed members fail closed instead of reusing old keys.
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal

from cryptography.hazmat.primitives.asymmetric import ec

from notees_gtk.core.api.client import (
    AccountIdentityRecord,
    NoteesClient,
    UserPublicKeyRecord,
    WorkspaceInvitation,
)
from notees_gtk.core.api.errors import QuarantinedError
from notees_gtk.core.protocol.crypto import (
    SealedAsset,
    WorkspaceKeyCrypto,
    WorkspaceKeyringCrypto,
    decrypt_asset_bytes,
    encrypt_asset_bytes,
    generate_workspace_key,
    unwrap_workspace_key,
)
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.protocol.recipient_crypto import (
    AccountAgreementPublicJwk,
    RecipientKeyContext,
    RecipientWorkspaceKeyWrap,
    account_agreement_public_key_fingerprint,
    export_account_agreement_public_key,
    generate_account_agreement_key_pair,
    import_account_agreement_public_key,
    open_workspace_key_for_recipient,
    unwrap_account_agreement_private_key,
    wrap_account_agreement_private_key,
    wrap_workspace_key_for_recipient,
)

__all__ = [
    "AccountIdentity",
    "CustodyError",
    "FingerprintVerificationRequiredError",
    "RecipientCustody",
    "RefreshingWorkspaceCrypto",
    "SealedEpochAsset",
    "WorkspaceCustodyResolution",
    "WorkspaceHandoffRequiredError",
    "WorkspaceRecipientKeyError",
]


class CustodyError(Exception):
    """Base class for fail-closed account or workspace custody errors."""


class WorkspaceHandoffRequiredError(CustodyError):
    """The workspace has no usable recipient wrap for the caller yet."""


class WorkspaceRecipientKeyError(CustodyError):
    """Recipient custody is malformed, refused, or missing its current epoch."""


class FingerprintVerificationRequiredError(CustodyError):
    """An invitation cannot be accepted before explicit identity verification."""


@dataclass(frozen=True)
class AccountIdentity:
    """The account's public identity and locally opened private key."""

    user_id: str
    public_jwk: AccountAgreementPublicJwk
    fingerprint: str
    private_key: ec.EllipticCurvePrivateKey


@dataclass(frozen=True)
class WorkspaceCustodyResolution:
    """One fully opened workspace keyring."""

    provider: WorkspaceKeyCrypto | WorkspaceKeyringCrypto
    keys: Mapping[int, bytes]
    current_epoch: int
    legacy: bool


@dataclass(frozen=True)
class SealedEpochAsset:
    """Sealed asset bytes and the epoch that seals them."""

    sealed: SealedAsset
    key_epoch: int


class RefreshingWorkspaceCrypto:
    """An engine provider whose current key refreshes at write boundaries."""

    def __init__(
        self,
        initial: WorkspaceCustodyResolution,
        resolver: Callable[[], WorkspaceCustodyResolution],
    ) -> None:
        self._current = initial
        self._resolver = resolver
        self._lock = threading.RLock()

    @property
    def current_epoch(self) -> int:
        return self._current.current_epoch

    @property
    def keys(self) -> Mapping[int, bytes]:
        return self._current.keys

    def refresh(self) -> WorkspaceCustodyResolution:
        """Replace custody atomically; errors leave writes refused."""
        with self._lock:
            self._current = self._resolver()
            return self._current

    def encrypt_envelope(self, envelope: RelayEnvelope) -> RelayEnvelope:
        return self._current.provider.encrypt_envelope(envelope)

    def decrypt_envelope(self, envelope: RelayEnvelope) -> RelayEnvelope:
        return self._current.provider.decrypt_envelope(envelope)

    def encrypt_bytes(self, data: bytes) -> bytes:
        return self._current.provider.encrypt_bytes(data)

    def decrypt_bytes(self, data: bytes) -> bytes:
        return self._current.provider.decrypt_bytes(data)

    def seal_asset(self, data: bytes) -> SealedEpochAsset:
        """Seal a new asset under a freshly resolved current epoch."""
        current = self.refresh()
        return SealedEpochAsset(
            sealed=encrypt_asset_bytes(current.keys[current.current_epoch], data),
            key_epoch=current.current_epoch,
        )

    def open_asset(self, iv: bytes, blob: bytes, key_epoch: int) -> bytes:
        """Open an asset under its own historical epoch."""
        try:
            key = self.keys[key_epoch]
        except KeyError as exc:
            raise WorkspaceRecipientKeyError(f"missing workspace key for epoch {key_epoch}") from exc
        return decrypt_asset_bytes(key, iv, blob)


class RecipientCustody:
    """Master-key-bound recipient custody for one account session."""

    def __init__(self, client: NoteesClient, master_key: bytes, *, user_id: str | None = None) -> None:
        if len(master_key) != 32:
            raise ValueError("master key must be 32 raw bytes")
        self._client = client
        self._master_key = master_key
        self._user_id = user_id
        self._identity: AccountIdentity | None = None
        self._resolutions: dict[str, WorkspaceCustodyResolution] = {}
        self._lock = threading.RLock()

    @property
    def server_url(self) -> str:
        return self._client.base_url

    def _account_user_id(self) -> str:
        if self._user_id is None:
            self._user_id = str(self._client.me()["id"])
        return self._user_id

    @staticmethod
    def _checked_public_key(record: UserPublicKeyRecord) -> UserPublicKeyRecord:
        actual = account_agreement_public_key_fingerprint(record.public_jwk)
        if actual != record.fingerprint:
            raise WorkspaceRecipientKeyError("the account encryption key fingerprint does not match its public key")
        return record

    def ensure_account_identity(self) -> AccountIdentity:
        """Lazily read or publish and locally open the account identity."""
        with self._lock:
            if self._identity is not None:
                return self._identity
            user_id = self._account_user_id()
            record = self._client.fetch_account_identity()
            if record is None:
                pair = generate_account_agreement_key_pair()
                public_jwk = export_account_agreement_public_key(pair.public_key)
                fingerprint = account_agreement_public_key_fingerprint(public_jwk)
                try:
                    record = self._client.publish_account_identity(
                        AccountIdentityRecord(
                            public_jwk=public_jwk,
                            wrapped_private_jwk=wrap_account_agreement_private_key(
                                self._master_key, pair.private_key
                            ),
                            fingerprint=fingerprint,
                        )
                    )
                except QuarantinedError as exc:
                    if exc.status != 409:
                        raise
                    record = self._client.fetch_account_identity()
                    if record is None:
                        raise WorkspaceRecipientKeyError("account identity disappeared during publication") from exc
            actual = account_agreement_public_key_fingerprint(record.public_jwk)
            if actual != record.fingerprint:
                raise WorkspaceRecipientKeyError("the account encryption key fingerprint does not match its public key")
            try:
                private_key = unwrap_account_agreement_private_key(
                    self._master_key, record.wrapped_private_jwk
                )
            except ValueError as exc:
                raise WorkspaceRecipientKeyError(
                    "the account identity private key does not open under this account master key"
                ) from exc
            self._identity = AccountIdentity(
                user_id=user_id,
                public_jwk=record.public_jwk,
                fingerprint=actual,
                private_key=private_key,
            )
            return self._identity

    def public_key(self, user_id: str) -> UserPublicKeyRecord:
        """Return a validated public identity, reusing the caller's own record."""
        identity = self.ensure_account_identity()
        if user_id == identity.user_id:
            return UserPublicKeyRecord(
                user_id=user_id,
                public_jwk=identity.public_jwk,
                fingerprint=identity.fingerprint,
            )
        return self._checked_public_key(self._client.fetch_user_public_key(user_id))

    def _legacy_resolution(self, workspace_id: str, wrapped_key: str) -> WorkspaceCustodyResolution:
        try:
            key = unwrap_workspace_key(self._master_key, wrapped_key)
        except ValueError as exc:
            raise WorkspaceRecipientKeyError("the legacy workspace key does not open under this master key") from exc
        return WorkspaceCustodyResolution(
            provider=WorkspaceKeyCrypto(key),
            keys={0: key},
            current_epoch=0,
            legacy=True,
        )

    def resolve_workspace(self, workspace_id: str) -> WorkspaceCustodyResolution:
        """Open every caller wrap by epoch, or the legacy singleton as epoch 0."""
        with self._lock:
            page = self._client.fetch_workspace_key_page(workspace_id)
            if page is None:
                wrapped = self._client.fetch_workspace_key(workspace_id)
                if wrapped is None:
                    raise WorkspaceHandoffRequiredError(
                        "this workspace has no usable key custody for the current account"
                    )
                resolution = self._legacy_resolution(workspace_id, wrapped)
                self._resolutions[workspace_id] = resolution
                return resolution
            if not page.wraps and page.legacy_wrapped_key is not None:
                resolution = self._legacy_resolution(
                    workspace_id, page.legacy_wrapped_key.wrapped_key
                )
                self._resolutions[workspace_id] = resolution
                return resolution
            if not page.wraps:
                raise WorkspaceHandoffRequiredError(workspace_id)
            identity = self.ensure_account_identity()
            keys: dict[int, bytes] = {}
            for raw in page.wraps:
                try:
                    wrap = RecipientWorkspaceKeyWrap.from_dict(raw)
                except ValueError as exc:
                    raise WorkspaceRecipientKeyError(str(exc)) from exc
                context = wrap.context
                if context.workspace_id != workspace_id or context.recipient_id != identity.user_id:
                    raise WorkspaceRecipientKeyError("the workspace key wraps belong to a different recipient")
                if context.key_epoch in keys:
                    raise WorkspaceRecipientKeyError(f"duplicate workspace key epoch {context.key_epoch}")
                try:
                    keys[context.key_epoch] = open_workspace_key_for_recipient(
                        identity.private_key, wrap, context
                    )
                except ValueError as exc:
                    raise WorkspaceRecipientKeyError(
                        f"the workspace key for epoch {context.key_epoch} was not wrapped for this account identity"
                    ) from exc
            if page.current_epoch not in keys:
                raise WorkspaceRecipientKeyError(
                    f"workspace key custody has no wrap for current epoch {page.current_epoch}"
                )
            resolution = WorkspaceCustodyResolution(
                provider=WorkspaceKeyringCrypto(keys=keys, current_epoch=page.current_epoch),
                keys=keys,
                current_epoch=page.current_epoch,
                legacy=False,
            )
            self._resolutions[workspace_id] = resolution
            return resolution

    def refreshing_crypto(self, workspace_id: str) -> RefreshingWorkspaceCrypto:
        """Resolve a workspace and return its write-refreshing engine provider."""
        return RefreshingWorkspaceCrypto(
            self.resolve_workspace(workspace_id),
            lambda: self.resolve_workspace(workspace_id),
        )

    def _wrap_for_recipient(
        self,
        workspace_id: str,
        recipient_id: str,
        workspace_key: bytes,
        key_epoch: int,
    ) -> RecipientWorkspaceKeyWrap:
        public = self.public_key(recipient_id)
        return wrap_workspace_key_for_recipient(
            import_account_agreement_public_key(public.public_jwk),
            workspace_key,
            RecipientKeyContext(
                workspace_id=workspace_id,
                recipient_id=recipient_id,
                key_epoch=key_epoch,
            ),
        )

    def create_workspace(self, workspace_id: str, *, name: str | None = None) -> WorkspaceCustodyResolution:
        """Create a recipient-keyed workspace with an epoch-0 owner wrap."""
        identity = self.ensure_account_identity()
        key = generate_workspace_key()
        wrap = self._wrap_for_recipient(workspace_id, identity.user_id, key, 0)
        self._client.create_workspace(
            workspace_id=workspace_id,
            name=name,
            recipient_wrap=wrap.to_dict(),
        )
        return self.resolve_workspace(workspace_id)

    def _wrap_keyring_for_recipient(
        self,
        workspace_id: str,
        recipient_id: str,
        resolution: WorkspaceCustodyResolution,
    ) -> list[RecipientWorkspaceKeyWrap]:
        return [
            self._wrap_for_recipient(workspace_id, recipient_id, resolution.keys[epoch], epoch)
            for epoch in sorted(resolution.keys)
        ]

    def invite(
        self,
        workspace_id: str,
        *,
        email: str,
        role: Literal["reader", "editor", "member"],
        recipient_user_id: str | None = None,
    ) -> WorkspaceInvitation:
        """Invite by email, wrapping every readable epoch when the recipient is known."""
        wraps: list[RecipientWorkspaceKeyWrap] | None = None
        if recipient_user_id is not None:
            current = self.resolve_workspace(workspace_id)
            wraps = self._wrap_keyring_for_recipient(workspace_id, recipient_user_id, current)
        return self._client.create_workspace_invitation(
            workspace_id,
            email=email,
            role=role,
            wraps=[wrap.to_dict() for wrap in wraps] if wraps is not None else None,
        )

    def handoff_invitation(
        self, workspace_id: str, invitation: WorkspaceInvitation
    ) -> WorkspaceInvitation:
        """Hand off every readable epoch to a recipient whose identity is published."""
        if invitation.recipient_user_id is None:
            raise WorkspaceHandoffRequiredError("the invitation recipient has no account identity yet")
        current = self.resolve_workspace(workspace_id)
        wraps = self._wrap_keyring_for_recipient(workspace_id, invitation.recipient_user_id, current)
        return self._client.handoff_workspace_invitation(
            workspace_id, invitation.id, [wrap.to_dict() for wrap in wraps]
        )

    def accept_invitation(
        self,
        invitation: WorkspaceInvitation,
        *,
        verified_inviter_fingerprint: str,
    ) -> WorkspaceCustodyResolution:
        """Verify the inviter and every epoch, then accept and resolve full history."""
        if invitation.status != "pending" or not invitation.wraps:
            raise WorkspaceHandoffRequiredError(
                "this workspace invitation is waiting for the owner to hand off your encryption key"
            )
        inviter = self.public_key(invitation.created_by)
        if inviter.fingerprint != verified_inviter_fingerprint:
            raise FingerprintVerificationRequiredError(
                "verify the inviter fingerprint before accepting this workspace"
            )
        identity = self.ensure_account_identity()
        keys: dict[int, bytes] = {}
        for raw in invitation.wraps:
            try:
                wrap = RecipientWorkspaceKeyWrap.from_dict(raw)
            except ValueError as exc:
                raise WorkspaceRecipientKeyError(str(exc)) from exc
            context = wrap.context
            if context.workspace_id != invitation.workspace_id or context.recipient_id != identity.user_id:
                raise WorkspaceRecipientKeyError("the invitation key wraps belong to a different recipient")
            if context.key_epoch in keys:
                raise WorkspaceRecipientKeyError(f"duplicate invitation key epoch {context.key_epoch}")
            try:
                keys[context.key_epoch] = open_workspace_key_for_recipient(
                    identity.private_key, wrap, context
                )
            except ValueError as exc:
                raise WorkspaceRecipientKeyError(
                    f"the invitation key for epoch {context.key_epoch} was not wrapped for this account identity"
                ) from exc
        current_epoch = max(keys)
        if set(keys) != set(range(current_epoch + 1)):
            raise WorkspaceRecipientKeyError("the invitation key wraps do not cover every workspace epoch")
        self._client.accept_workspace_invitation(invitation.id)
        return self.resolve_workspace(invitation.workspace_id)

    def rotate_workspace(
        self,
        workspace_id: str,
        *,
        remove_user_ids: list[str] | None = None,
    ) -> WorkspaceCustodyResolution:
        """Mint and publish the next epoch for every retained member."""
        current = self.resolve_workspace(workspace_id)
        if current.current_epoch >= 2**53 - 1:
            raise WorkspaceRecipientKeyError("the workspace cannot advance its key epoch")
        next_epoch = current.current_epoch + 1
        removed = set(remove_user_ids or [])
        members = self._client.list_workspace_members(workspace_id).members
        workspace_key = generate_workspace_key()
        wraps = [
            self._wrap_for_recipient(
                workspace_id, member.user_id, workspace_key, next_epoch
            ).to_dict()
            for member in members
            if member.user_id not in removed
        ]
        self._client.rotate_workspace_key_epoch(
            workspace_id,
            expected_epoch=current.current_epoch,
            new_epoch=next_epoch,
            wraps=wraps,
            remove_user_ids=sorted(removed),
        )
        return self.resolve_workspace(workspace_id)

    def incoming_invitations(self) -> list[WorkspaceInvitation]:
        """Return the caller's invitation inbox."""
        return self._client.list_incoming_invitations()

    def outgoing_invitations(self, workspace_id: str) -> list[WorkspaceInvitation]:
        """Return the owner's outgoing invitation list."""
        return self._client.list_workspace_invitations(workspace_id)

    def inviter_public_key(self, invitation: WorkspaceInvitation) -> UserPublicKeyRecord:
        """Return the inviter's validated public fingerprint record."""
        return self.public_key(invitation.created_by)

    def raw_wrap(self, wrap: dict[str, Any]) -> RecipientWorkspaceKeyWrap:
        """Validate a wire wrap for callers that display or inspect it."""
        return RecipientWorkspaceKeyWrap.from_dict(wrap)
