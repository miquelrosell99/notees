"""Synchronous REST client for a Notees server (relay protocol v2).

Covers the endpoints the sync engine drives: v2 relay endpoints under
``/api/relay/v2 `` (WIRE.md: batch submit, catch-up, snapshot probe/download/
upload, stats) plus the object/assets API (CAS upload/download/info with the
 encrypted-upload fields), the workspace listing and key routes, and
the login path (kept for servers that still issue bearer sessions; the v2
relay authenticates with a single-user API key, ``X-API-Key ``). All relay
request/response bodies are camelCase JSON; envelopes travel inside them per
the protocol models.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from notees_gtk.core.api.errors import NetworkError, QuarantinedError, classify_response
from notees_gtk.core.protocol.models import (
    BatchRequest,
    BatchResponse,
    CatchUpPaginatedResponse,
    CatchUpRequest,
    WireEnvelope,
    check_payload_size,
)

__all__ = [
    "MAX_BATCH_SIZE",
    "AssetInfo",
    "AssetUploadResult",
    "AuthResult",
    "CardsAlgorithm",
    "DEFAULT_CARDS_ALGORITHM",
    "NoteesClient",
    "RelayStats",
    "SnapshotMeta",
    "SnapshotUploadResult",
    "UserPrefs",
    "WorkspaceRef",
    "normalize_user_prefs",
]

#: Maximum envelopes per ``POST /batch `` submission (WIRE.md).
MAX_BATCH_SIZE = 1000

#: Base path of the v2 relay API (WIRE.md).
RELAY_V2_BASE = "/api/relay/v2"

#: The spaced-repetition scheduler for the memorization-cards surface
#: (``prefs.ts `` ``CardsAlgorithm `` parity).
CardsAlgorithm = Literal["sm2", "fsrs"]

#: The algorithm when neither the prefs store nor the device cache carried
#: one (``prefs.ts `` ``DEFAULT_CARDS_ALGORITHM `` parity).
DEFAULT_CARDS_ALGORITHM: CardsAlgorithm = "fsrs"


class AuthResult(BaseModel):
    """Successful authentication: bearer token plus the server user record.

    Mirrors the server's login response — ``token ``, ``expiresAt `` (epoch
    millis), ``user ``, and the password-derived ``kdf `` record (kept on the
    model; consumers that don't need it ignore it). Reads stay additive-tolerant
    (the server may extend the response); missing ``token ``/ ``expiresAt `` fail
    validation, which is what catches a drifted contract.
    """

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    token: str
    expires_at: int
    user: dict[str, Any]
    kdf: dict[str, Any] | None = None


class WorkspaceRef(BaseModel):
    """Workspace membership entry from ``GET /api/workspaces ``.

    The server sends ``id ``, ``name `` (null when unnamed), ``role ``,
    ``createdAt ``, the relay ``envelopeCount `` / ``latestSeq `` stats, and
    ``encrypted `` (a workspace_key row exists — the workspace is
    client-encrypted); the ref carries what the chrome addresses workspaces
    by.
    """

    id: str
    name: str | None = None
    encrypted: bool = False
    latest_seq: int = 0
    envelope_count: int = 0


class SnapshotMeta(BaseModel):
    """Snapshot metadata from ``GET /api/relay/v2/snapshot `` (WIRE.md v4).

    Wire shape: ``snapshotId ``, ``hasSnapshot ``, ``restoreEpoch ``, ``upToSeq ``
    (null when no snapshot exists), ``keyEpoch `` (default 0), ``sealed ``, plus
    the optional log-pruning fields ``oldestSeq `` and ``prunedEnvelopeCount ``.
    """

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    snapshot_id: str
    has_snapshot: bool
    restore_epoch: int
    up_to_seq: int | None
    key_epoch: int = 0
    sealed: bool = False
    oldest_seq: int | None = None
    pruned_envelope_count: int | None = None
    legacy_envelope_count: int = 0
    legacy_max_seq: int = 0
    latest_seq: int | None = None


class LegacyCatchUpEntry(BaseModel):
    """One archived pre-v4 envelope from ``POST /legacy-catch-up`` (clear v3 metadata + sealed ``$e`` payload)."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    seq: int
    id: str
    workspace_id: str
    key_epoch: int = 0
    actor_id: str
    device_id: str
    client: str | None = None
    hlc: dict[str, int]
    timestamp: str
    op_type: str
    affected_node_ids: list[str] = Field(default_factory=list)
    payload: dict[str, Any]


class LegacyCatchUpResponse(BaseModel):
    """One page of archived pre-v4 envelopes."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    envelopes: list[LegacyCatchUpEntry]
    next_after_seq: int | None
    has_more: bool
    total_remaining: int


class SnapshotUploadResult(BaseModel):
    """Acknowledgement of ``PUT /snapshot/data `` (201): the server's checkpoint."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    snapshot_id: str
    workspace_id: str
    up_to_seq: int
    key_epoch: int = 0


class RelayStats(BaseModel):
    """Seq-based relay statistics from ``GET /api/relay/v2/stats `` (WIRE.md v4)."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    envelope_count: int
    snapshot_count: int
    compacted_operation_count: int
    latest_seq: int
    restore_epoch: int
    legacy_envelope_count: int = 0
    latest_snapshot_seq: int | None = None
    latest_snapshot_key_epoch: int | None = None
    oldest_seq: int | None = None
    pruned_envelope_count: int | None = None


class AssetInfo(BaseModel):
    """Asset metadata from ``GET /api/assets/:id/info ``.

    Wire shape: ``assetId ``, ``hash ``, ``mimeType ``, ``size ``, ``originalName ``,
    ``refs `` (the CAS ref count), and — ``iv ``: the b64u 12-byte GCM
    nonce of a sealed upload, ``None `` for plaintext assets (server metadata,
    never op-log state). The mime type of a sealed asset is the DECLARED type
    (sniffing is skipped on encrypted uploads).
    """

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    asset_id: str
    hash: str
    mime_type: str
    size: int
    original_name: str
    refs: int
    iv: str | None = None
    key_epoch: int = 0


class AssetUploadResult(BaseModel):
    """Acknowledgement of ``POST /api/assets `` (201).

    Carries the same metadata as :class:`AssetInfo` plus the optional
    ``objectId `` when the upload attached to an object, and ``iv ``:
    the b64u nonce just stored as asset metadata on an encrypted upload,
    ``None `` on a plaintext one.
    """

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    asset_id: str
    hash: str
    mime_type: str
    size: int
    original_name: str
    refs: int
    iv: str | None = None
    object_id: str | None = None
    key_epoch: int = 0


@dataclass(frozen=True)
class AssetDownload:
    """Raw stored asset bytes plus their external seal metadata from download headers."""

    data: bytes
    iv: str | None
    key_epoch: int


def _as_id_list(input_value: Any) -> tuple[str, ...]:
    """The prefs string-list filter (``prefs.ts `` ``normalizeUserPrefs ``
    ``asIds `` port): a list keeps its string entries, anything else is empty."""
    if not isinstance(input_value, list):
        return ()
    return tuple(entry for entry in input_value if isinstance(entry, str))


@dataclass(frozen=True)
class UserPrefs:
    """Per-user UI prefs (the ``prefs.ts `` ``UserPrefs `` port): favorites /
    recents are server-side UI state, ``cards_algorithm `` is the
    memorization-cards scheduler. Tuples keep the record immutable."""

    favorites: tuple[str, ...]
    recents: tuple[str, ...]
    cards_algorithm: CardsAlgorithm


def normalize_user_prefs(body: Any) -> UserPrefs:
    """Server body → :class:`UserPrefs` (the ``prefs.ts:123 ``
    ``normalizeUserPrefs `` port).

    Field grammar is tolerant exactly like the web's normalize (list filters
    keep strings, ``cardsAlgorithm `` accepts only ``"sm2" ``/anything-else →
    ``"fsrs" ``), but a body that is not a JSON object at all fails loud —
    the response is never half-read.

    Raises:
        ValueError: the body is not a JSON object.
    """
    if not isinstance(body, dict):
        raise ValueError(f"malformed prefs body: expected a JSON object, got {type(body).__name__}")
    raw_algorithm = body.get("cardsAlgorithm")
    cards_algorithm: CardsAlgorithm = "sm2" if raw_algorithm == "sm2" else DEFAULT_CARDS_ALGORITHM
    return UserPrefs(
        favorites=_as_id_list(body.get("favorites")),
        recents=_as_id_list(body.get("recents")),
        cards_algorithm=cards_algorithm,
    )


class NoteesClient:
    """Synchronous REST client for a Notees server.

    Args:
        base_url: Server base URL; a trailing slash is stripped.
        token: Optional bearer token applied to every request (login path).
        api_key: Optional single-user API key (``X-API-Key ``) applied to every
            request; this is the v2 relay auth mode and works without login.
        transport: Optional httpx transport (e.g. ``httpx.MockTransport `` in tests).
        timeout: Per-request timeout in seconds.

    Attributes:
        base_url: The normalized base URL requests are sent against.
    """

    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        api_key: str | None = None,
        transport: httpx.BaseTransport | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._token = token
        self._api_key = api_key
        headers: dict[str, str] = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if api_key:
            headers["X-API-Key"] = api_key
        self._client = httpx.Client(base_url=self.base_url, transport=transport, timeout=timeout, headers=headers)

    # ------------------------------------------------------------------- auth

    def login(self, email: str, password: str) -> AuthResult:
        """Log in and store the issued bearer token for subsequent requests.

        The v2 relay does not need this: an API key passed to the constructor
        (or persisted via ``config_store.save_api_key ``) authenticates every
        relay endpoint directly.

        The login body is exactly ``{email, password} ``: the server schema is
        strict (extra keys are rejected with 422), and session lifetime is
        server-owned — 30-day sessions with sliding renewal, with no
        remember-me or 2FA fields (the Flutter client documents the same
        contract).

        Args:
            email: Account email.
            password: Account password.

        Returns:
            The validated authentication result.

        Raises:
            ApiError: The login request failed.
        """
        data = self._post_json("/api/auth/login", {"email": email, "password": password})
        result = AuthResult.model_validate(data)
        self._token = result.token
        self._client.headers["Authorization"] = f"Bearer {result.token}"
        return result
    def ws_token(self) -> str | None:
        """Return the credential for the WebSocket ``Authorization: Bearer ``
        upgrade header.

        Prefers the API key (v2 relay auth); falls back to the bearer token
        from login. ``None `` when the client is unauthenticated.
        """
        return self._api_key or self._token

    def unlock(self, email: str, password: str) -> dict[str, Any]:
        """Re-derive the master key in-session (``POST /api/auth/unlock `` —
        the W2 unlock re-prompt port).

        The caller already holds a live credential (a remembered session or
        an API key), so this endpoint mints NO session — it answers ``{kdf} ``
        only. It is a password oracle all the same: the SAME per-IP counter
        and per-account lockout as login, so a 429 carries the server's
        retry detail and a wrong password answers 401.

        Args:
            email: Account email.
            password: Account password.

        Returns:
            The validated ``kdf `` record body (feed to
            :class:`notees_gtk.core.protocol.crypto.KdfRecord`).

        Raises:
            AuthenticationError: 401 ``invalid_credentials ``.
            RateLimitedError: 429 — the per-IP counter or the account
                lockout (``account_locked ``; the detail carries the retry).
            ApiError: The request failed otherwise.
            ValueError: The server answered a malformed body.
        """
        data = self._post_json("/api/auth/unlock", {"email": email, "password": password})
        kdf = data.get("kdf") if isinstance(data, dict) else None
        if not isinstance(kdf, dict):
            raise ValueError(f"malformed unlock body: expected {{kdf}}, got {data!r}")
        return kdf

    # -------------------------------------------------------- account security

    def fetch_me(self) -> dict[str, Any]:
        """Return the current account profile."""
        data = self._get_json("/api/auth/me")
        if not isinstance(data, dict):
            raise ValueError("malformed account profile")
        return data

    def update_profile(self, fields: dict[str, Any]) -> dict[str, Any]:
        """Update profile fields and return the server-canonical profile."""
        data = self._send("PATCH", "/api/auth/me", json=fields).json()
        if not isinstance(data, dict):
            raise ValueError("malformed account profile")
        return data

    def change_password(self, current_password: str, new_password: str, new_kdf_record: dict[str, Any]) -> None:
        """Install a same-master-key password rewrap."""
        self._post_json(
            "/api/auth/change-password",
            {"currentPassword": current_password, "newPassword": new_password, "newKdfRecord": new_kdf_record},
        )

    def list_recovery_codes(self) -> list[dict[str, Any]]:
        """List opaque recovery record ids and creation stamps."""
        data = self._get_json("/api/auth/recovery-codes")
        codes = data.get("codes") if isinstance(data, dict) else None
        if not isinstance(codes, list):
            raise ValueError("malformed recovery-code list")
        return [code for code in codes if isinstance(code, dict)]

    def install_recovery_codes(self, records: list[dict[str, Any]]) -> int:
        """Replace the recovery set with opaque client-generated records."""
        data = self._post_json("/api/auth/recovery-codes", {"records": records})
        count = data.get("count") if isinstance(data, dict) else None
        if not isinstance(count, int):
            raise ValueError("malformed recovery install response")
        return count

    def list_api_keys(self) -> list[dict[str, Any]]:
        """List the account's user-machine credentials."""
        data = self._get_json("/api/api-keys")
        keys = data.get("apiKeys") if isinstance(data, dict) else None
        if not isinstance(keys, list):
            raise ValueError("malformed API-key list")
        return [key for key in keys if isinstance(key, dict)]

    def create_api_key(self, name: str) -> dict[str, Any]:
        """Mint one user-machine credential, returning its token once."""
        data = self._post_json("/api/api-keys", {"name": name})
        if not isinstance(data, dict) or not isinstance(data.get("token"), str) or not isinstance(data.get("apiKey"), dict):
            raise ValueError("malformed API-key creation response")
        return data

    def install_api_key_custody(self, key_id: str, custody: dict[str, str]) -> None:
        """Install the opaque master-key wrap for a user-machine credential."""
        self._send("POST", f"/api/api-keys/{key_id}/custody", json=custody)

    def revoke_api_key(self, key_id: str) -> None:
        """Revoke one user-machine credential."""
        self._send("DELETE", f"/api/api-keys/{key_id}")

    # -------------------------------------------------------------- workspaces

    def list_workspaces(self) -> list[WorkspaceRef]:
        """List the current user's workspaces.

        ``GET /api/workspaces `` answers ``{ "workspaces": [...] } `` — one entry
        per membership with ``id ``, ``name `` (null when unnamed), ``role ``,
        ``createdAt ``, and the relay ``envelopeCount `` / ``latestSeq `` stats.
        """
        data = self._get_json("/api/workspaces")
        return [WorkspaceRef.model_validate(item) for item in data["workspaces"]]

    def create_workspace(self, *, name: str, wrapped_key: str, workspace_id: str | None = None) -> dict[str, Any]:
        """Create an independently keyed target workspace."""
        body: dict[str, Any] = {"name": name, "wrappedKey": wrapped_key}
        if workspace_id is not None:
            body["id"] = workspace_id
        result: dict[str, Any] = self._post_json("/api/workspaces", body)
        return result

    # -------------------------------------------------------- workspace key

    def fetch_workspace_key(self, workspace_id: str) -> str | None:
        """Fetch the workspace's E2EE wrapped key (``GET /workspaces/:id/key ``).

        The server stores ONE opaque wrapped-key string per workspace (the
        client wrapped the workspace key with its account master key; the
        server never sees either key). Keys are user custody: an API-key
        principal (operator) is 403 on this route, as is a non-member.

        Returns:
            The wrapped key string, or ``None `` on 404 — either no key is
            stored yet (the caller ensures one with :meth:`store_workspace_key`)
            or the membership does not exist (existence is never revealed).

        Raises:
            ForbiddenError: Authenticated principal may not read the key.
            ApiError: The request failed otherwise.
        """
        try:
            data = self._get_json(f"/api/workspaces/{workspace_id}/key")
        except QuarantinedError as exc:
            if exc.status == 404:
                return None
            raise
        wrapped = data.get("wrappedKey") if isinstance(data, dict) else None
        if not isinstance(wrapped, str) or not wrapped:
            raise ValueError(f"malformed workspace key body: expected {{wrappedKey}}, got {data!r}")
        return wrapped

    def store_workspace_key(self, workspace_id: str, wrapped_key: str) -> str:
        """Ensure the workspace's wrapped key (``PUT /workspaces/:id/key ``).

        First write wins: the server NEVER overwrites an existing key row —
        a concurrent sibling's PUT that lands first answers 409, and the
        loser must adopt the winner's wrapped key (a blind upsert would
        permanently split the workspace's keys). This method encodes that
        rule: on 409 it re-GETs and returns the stored (winner's) key.

        Args:
            workspace_id: Workspace to key.
            wrapped_key: The b64u ``iv ‖ tag ‖ ct `` record to store when the
                workspace is not yet keyed.

        Returns:
            The wrapped key now authoritatively stored — ``wrapped_key `` on
            a first write, the winner's on a 409 adopt.

        Raises:
            ForbiddenError: Authenticated principal may not write the key.
            ApiError: The request failed otherwise.
        """
        try:
            self._send("PUT", f"/api/workspaces/{workspace_id}/key", json={"wrappedKey": wrapped_key})
        except QuarantinedError as exc:
            if exc.status != 409:
                raise
            winner = self.fetch_workspace_key(workspace_id)
            if winner is None:  # pragma: no cover — a 409 implies the row exists
                raise QuarantinedError("409 without a stored key", status=409) from exc
            return winner
        return wrapped_key

    def fetch_account_keypair(self) -> dict[str, str] | None:
        """Fetch the account X25519 keypair (``GET /api/auth/me/keys ``), or ``None `` on 404."""
        try:
            data = self._get_json("/api/auth/me/keys")
        except QuarantinedError as exc:
            if exc.status == 404:
                return None
            raise
        if not isinstance(data, dict) or not isinstance(data.get("wrappedPrivateKey"), str):
            raise ValueError(f"malformed account keypair body: {data!r}")
        return {"publicKey": str(data["publicKey"]), "wrappedPrivateKey": data["wrappedPrivateKey"]}

    def fetch_workspace_keyring(self, workspace_id: str) -> dict[str, Any] | None:
        """Fetch this member's epoch wraps (``GET /api/workspaces/:id/keys ``), or ``None `` on 404."""
        try:
            data = self._get_json(f"/api/workspaces/{workspace_id}/keys")
        except QuarantinedError as exc:
            if exc.status == 404:
                return None
            raise
        if not isinstance(data, dict) or not isinstance(data.get("activeEpoch"), int) or not isinstance(data.get("keys"), list):
            raise ValueError(f"malformed workspace keyring body: {data!r}")
        return data

    def store_account_keypair(self, public_key: str, wrapped_private_key: str) -> None:
        """Publish the account X25519 public key + master-wrapped seed (``PUT /api/auth/me/keys ``)."""
        try:
            self._send(
                "PUT",
                "/api/auth/me/keys",
                json={"publicKey": public_key, "wrappedPrivateKey": wrapped_private_key},
            )
        except QuarantinedError as exc:
            if exc.status != 409:
                raise

    def lookup_user(self, email: str) -> dict[str, Any]:
        """Look up an account + its X25519 public key by email (``GET /api/users/lookup ``)."""
        data = self._get_json("/api/users/lookup", params={"email": email})
        if not isinstance(data, dict) or not isinstance(data.get("id"), str):
            raise ValueError(f"malformed user lookup body: {data!r}")
        return data

    def list_workspace_members(self, workspace_id: str) -> dict[str, Any]:
        """List workspace members and the active epoch (``GET /api/workspaces/:id/members ``)."""
        data = self._get_json(f"/api/workspaces/{workspace_id}/members")
        if not isinstance(data, dict) or not isinstance(data.get("members"), list):
            raise ValueError(f"malformed workspace members body: {data!r}")
        return data

    def invite_workspace_member(
        self,
        workspace_id: str,
        email: str,
        role: str,
        keys: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Add a member with every epoch key sealed to their X25519 public key."""
        result: dict[str, Any] = self._post_json(
            f"/api/workspaces/{workspace_id}/members",
            {"email": email, "role": role, "keys": keys},
        )
        return result

    def rotate_workspace_keys(
        self,
        workspace_id: str,
        keys: list[dict[str, str]],
        *,
        reason: str = "manual",
        remove_user_id: str | None = None,
    ) -> dict[str, Any]:
        """Rotate the workspace keyring for the listed members (optionally removing one)."""
        body: dict[str, Any] = {"reason": reason, "keys": keys}
        if remove_user_id is not None:
            body["removeUserId"] = remove_user_id
        result: dict[str, Any] = self._post_json(f"/api/workspaces/{workspace_id}/keys/rotate", body)
        return result

    def remove_workspace_member(
        self,
        workspace_id: str,
        user_id: str,
        keys: list[dict[str, str]],
    ) -> dict[str, Any]:
        """Remove a member and atomically rotate the keyring for the remaining members."""
        response = self._send(
            "DELETE",
            f"/api/workspaces/{workspace_id}/members/{user_id}",
            json={"keys": keys},
        )
        result: dict[str, Any] = response.json()
        return result

    # -------------------------------------------------------- sharing and grants

    def list_shares(self, *, node_id: str | None = None, kind: str | None = None) -> dict[str, Any]:
        """List digest-only share lifecycle rows, never live tokens or artifacts."""
        params: dict[str, Any] = {}
        if node_id is not None:
            params["nodeId"] = node_id
        if kind is not None:
            params["kind"] = kind
        result: dict[str, Any] = self._get_json("/api/sharing/shares", params=params)
        return result

    def create_share(self, body: dict[str, Any]) -> dict[str, Any]:
        """Mint one public snapshot or live link from a client-sealed artifact."""
        result: dict[str, Any] = self._post_json("/api/shares", body)
        return result

    def reseal_share(self, share_id: str, body: dict[str, Any]) -> dict[str, Any]:
        """Replace a link's sealed artifact and rotate its one-time token."""
        result: dict[str, Any] = self._post_json(f"/api/sharing/shares/{share_id}/reseal", body)
        return result

    def revoke_share(self, share_id: str) -> dict[str, Any]:
        """Revoke any unified share row by its digest-only id."""
        result: dict[str, Any] = self._send("DELETE", f"/api/sharing/shares/{share_id}").json()
        return result

    def purge_share_artifact(self, share_id: str) -> None:
        """Revoke a share and delete its stored ciphertext, retaining its audit tombstone."""
        self._send("DELETE", f"/api/sharing/shares/{share_id}/artifact")

    def create_confidential_share(self, body: dict[str, Any]) -> dict[str, Any]:
        """Publish password-sealed HTML and KDF metadata for one recipient."""
        result: dict[str, Any] = self._post_json("/api/confidential-shares", body)
        return result

    def sharing_inbox(self) -> dict[str, Any]:
        """Read grants and confidential shares addressed to the authenticated user."""
        result: dict[str, Any] = self._get_json("/api/sharing/inbox")
        return result

    def confidential_artifact(self, share_id: str) -> dict[str, Any]:
        """Fetch one recipient's ciphertext and KDF record for local decryption."""
        result: dict[str, Any] = self._get_json(f"/api/confidential-shares/{share_id}/artifact")
        return result

    def create_grant(self, body: dict[str, Any]) -> dict[str, Any]:
        """Grant read or edit access to one node's subtree."""
        result: dict[str, Any] = self._post_json("/api/grants", body)
        return result

    def list_grants(self, node_id: str) -> dict[str, Any]:
        """List a node's live read/edit grants."""
        result: dict[str, Any] = self._get_json("/api/grants", params={"nodeId": node_id})
        return result

    def revoke_grant(self, grant_id: str) -> dict[str, Any]:
        """Revoke a per-node grant immediately."""
        result: dict[str, Any] = self._send("DELETE", f"/api/grants/{grant_id}").json()
        return result

    def list_subtree_keys(self, workspace_id: str) -> dict[str, Any]:
        """List subtree key wraps available to this member."""
        result: dict[str, Any] = self._get_json(f"/api/workspaces/{workspace_id}/subtree-keys")
        return result

    def put_subtree_key(self, workspace_id: str, key_id: str, body: dict[str, Any]) -> dict[str, Any]:
        """Register a subtree key sealed independently for every workspace member."""
        result: dict[str, Any] = self._send("PUT", f"/api/workspaces/{workspace_id}/subtree-keys/{key_id}", json=body).json()
        return result

    def create_shared_space(self, body: dict[str, Any]) -> dict[str, Any]:
        """Link a source subtree to an independently keyed target workspace."""
        result: dict[str, Any] = self._post_json("/api/shared-spaces", body)
        return result

    def list_shared_spaces(self, workspace_id: str, *, target: bool = False) -> dict[str, Any]:
        """List source or target shared-space links for a managed workspace."""
        key = "sharedWorkspaceId" if target else "sourceWorkspaceId"
        result: dict[str, Any] = self._get_json("/api/shared-spaces", params={key: workspace_id})
        return result

    def shared_space_state(self, shared_space_id: str) -> dict[str, Any]:
        """Read a shared-space link and its current source-owner leader lease."""
        result: dict[str, Any] = self._get_json(f"/api/shared-spaces/{shared_space_id}/state")
        return result

    def shared_space_history(self, shared_space_id: str) -> dict[str, Any]:
        """Read lifecycle and leader-transition history without content payloads."""
        result: dict[str, Any] = self._get_json(f"/api/shared-spaces/{shared_space_id}/history")
        return result

    def revoke_shared_space(self, shared_space_id: str) -> dict[str, Any]:
        """Revoke a shared-space link without deleting either workspace's log."""
        result: dict[str, Any] = self._send("DELETE", f"/api/shared-spaces/{shared_space_id}").json()
        return result

    def acquire_shared_space_leader(self, shared_space_id: str, leader_id: str) -> dict[str, Any]:
        """Acquire the single source-owner mirror lease."""
        result: dict[str, Any] = self._post_json(
            f"/api/shared-spaces/{shared_space_id}/leader/acquire", {"leaderId": leader_id}
        )
        return result

    def renew_shared_space_leader(self, shared_space_id: str, leader_id: str) -> dict[str, Any]:
        """Renew the current source-owner mirror lease."""
        result: dict[str, Any] = self._post_json(
            f"/api/shared-spaces/{shared_space_id}/leader/renew", {"leaderId": leader_id}
        )
        return result

    def release_shared_space_leader(self, shared_space_id: str, leader_id: str) -> dict[str, Any]:
        """Release the current source-owner mirror lease."""
        result: dict[str, Any] = self._send(
            "DELETE", f"/api/shared-spaces/{shared_space_id}/leader", json={"leaderId": leader_id}
        ).json()
        return result

    # ------------------------------------------------------------------ prefs

    def get_prefs(self) -> UserPrefs:
        """Fetch the account's per-user UI prefs (``GET /api/me/prefs ``, the
        ``client-server.ts:54 `` port — header auth as the other methods).

        Raises:
            ValueError: The server answered a malformed body.
            ApiError: The request failed (offline/unreachable surfaces as
                :class:`NetworkError` — the caller falls back to the device
                cache, the web's honest-offline posture).
        """
        return normalize_user_prefs(self._get_json("/api/me/prefs"))

    def patch_prefs(
        self,
        *,
        cards_algorithm: CardsAlgorithm | None = None,
        favorites: tuple[str, ...] | None = None,
        recents: tuple[str, ...] | None = None,
    ) -> UserPrefs:
        """Merge-patch UI prefs, preserving every field not supplied.

        Raises:
            ValueError: ``cards_algorithm `` is not ``"sm2" ``/ ``"fsrs" ``.
            ApiError: The request failed.
        """
        if cards_algorithm is not None and cards_algorithm not in ("sm2", "fsrs"):
            raise ValueError(f"cards_algorithm must be 'sm2' or 'fsrs', got {cards_algorithm!r}")
        body: dict[str, Any] = {}
        if cards_algorithm is not None:
            body["cardsAlgorithm"] = cards_algorithm
        if favorites is not None:
            body["favorites"] = list(favorites)
        if recents is not None:
            body["recents"] = list(recents)
        data = self._send("PUT", "/api/me/prefs", json=body).json()
        return normalize_user_prefs(data)

    # ------------------------------------------------------------------- relay

    def submit_batch(
        self,
        envelopes: list[WireEnvelope],
        *,
        actor_id: str | None = None,
        write_capability: str | None = None,
    ) -> list[str]:
        """Submit a batch of envelopes to the relay, returning the server-saved ids.

        Duplicate envelope ids are silently ignored server-side, so
        ``savedIds `` may omit ids that were sent (retry-safe). Client-side
        pre-checks (WIRE.md limits) raise ``ValueError `` before any request
        is made: at most :data:`MAX_BATCH_SIZE` envelopes, each payload at most
        :data:`MAX_ENVELOPE_SIZE_BYTES` bytes serialized.

        Args:
            envelopes: Envelopes to submit.

        Returns:
            The envelope ids the server stored for this batch.

        Raises:
            ValueError: A client-side pre-check failed.
            ApiError: The server rejected the batch.
        """
        if len(envelopes) > MAX_BATCH_SIZE:
            raise ValueError(f"Batch of {len(envelopes)} envelopes exceeds MAX_BATCH_SIZE ({MAX_BATCH_SIZE})")
        for envelope in envelopes:
            check_payload_size(envelope.payload)
        body = BatchRequest(envelopes=envelopes).model_dump(mode="json", by_alias=True, exclude_none=True)
        headers: dict[str, str] = {}
        if actor_id is not None:
            headers["X-Actor-Id"] = actor_id
        if write_capability is not None:
            headers["X-Write-Capability"] = write_capability
        response = self._send("POST", f"{RELAY_V2_BASE}/batch", json=body, headers=headers or None)
        return list(BatchResponse.model_validate(response.json()).saved_ids)

    def catch_up(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> CatchUpPaginatedResponse:
        """Fetch one page of envelopes newer than the seq cursor (WIRE.md).

        Args:
            workspace_id: Workspace to catch up on.
            after_seq: Exclusive seq cursor; ``0 `` fetches from the beginning.
            limit: Page size, clamped server-side to [1, 10,000].
        """
        body = CatchUpRequest(workspace_id=workspace_id, after_seq=after_seq, limit=limit).model_dump(
            mode="json", by_alias=True
        )
        data = self._post_json(f"{RELAY_V2_BASE}/catch-up", body)
        return CatchUpPaginatedResponse.model_validate(data)

    def catch_up_legacy(self, workspace_id: str, after_seq: int = 0, limit: int = 1000) -> LegacyCatchUpResponse:
        """Fetch one page of archived pre-v4 envelopes (v4 migration import, WIRE.md)."""
        body = CatchUpRequest(workspace_id=workspace_id, after_seq=after_seq, limit=limit).model_dump(
            mode="json", by_alias=True
        )
        data = self._post_json(f"{RELAY_V2_BASE}/legacy-catch-up", body)
        return LegacyCatchUpResponse.model_validate(data)

    def snapshot_probe(self, workspace_id: str) -> SnapshotMeta:
        """Probe the newest snapshot's metadata without downloading it (WIRE.md)."""
        data = self._get_json(f"{RELAY_V2_BASE}/snapshot", params={"workspaceId": workspace_id})
        return SnapshotMeta.model_validate(data)

    def snapshot_data(self, workspace_id: str) -> bytes:
        """Download the newest snapshot blob as raw bytes (WIRE.md)."""
        response = self._send("GET", f"{RELAY_V2_BASE}/snapshot/data", params={"workspaceId": workspace_id})
        return response.content

    def upload_snapshot(
        self,
        workspace_id: str,
        data: bytes,
        *,
        up_to_seq: int,
        key_epoch: int = 0,
    ) -> SnapshotUploadResult:
        """Upload a client-produced sealed checkpoint covering ``up_to_seq `` under ``key_epoch `` (WIRE.md v4)."""
        if up_to_seq < 0 or key_epoch < 0:
            raise ValueError("up_to_seq and key_epoch must be non-negative")
        params: dict[str, Any] = {"workspaceId": workspace_id, "upToSeq": up_to_seq, "keyEpoch": key_epoch}
        response = self._send("PUT", f"{RELAY_V2_BASE}/snapshot/data", params=params, content=data)
        return SnapshotUploadResult.model_validate(response.json())

    def upload_snapshot_part(self, workspace_id: str, upload: str, index: int, data: bytes) -> None:
        """Stage one part of a multipart snapshot upload (WIRE.md).

        Optional transport — large checkpoints only; the single
        :meth:`upload_snapshot` stays the default path. ``upload `` is a
        client-generated uuid naming the multipart upload; ``index `` is
        zero-based and each index stages exactly once (a duplicate index is
        rejected 422). The part body is binary; 201 acknowledges
        ``{upload, index} ``.
        """
        if index < 0:
            raise ValueError(f"part index must be non-negative, got {index}")
        if not data:
            raise ValueError("snapshot part must be a non-empty binary body")
        params = {"workspaceId": workspace_id, "upload": upload, "index": index}
        self._send("PUT", f"{RELAY_V2_BASE}/snapshot/data/part", params=params, content=data)

    def commit_snapshot(
        self,
        workspace_id: str,
        upload: str,
        *,
        parts: int,
        up_to_seq: int,
        key_epoch: int = 0,
    ) -> SnapshotUploadResult:
        """Commit a multipart sealed checkpoint covering ``up_to_seq `` under ``key_epoch `` (WIRE.md v4)."""
        if parts <= 0:
            raise ValueError(f"parts must be positive, got {parts}")
        if up_to_seq < 0 or key_epoch < 0:
            raise ValueError("up_to_seq and key_epoch must be non-negative")
        params: dict[str, Any] = {
            "workspaceId": workspace_id,
            "upload": upload,
            "parts": parts,
            "upToSeq": up_to_seq,
            "keyEpoch": key_epoch,
        }
        response = self._send("POST", f"{RELAY_V2_BASE}/snapshot/data/commit", params=params)
        return SnapshotUploadResult.model_validate(response.json())

    def stats(self, workspace_id: str) -> RelayStats:
        """Return the relay stats document for a workspace (WIRE.md)."""
        data = self._get_json(f"{RELAY_V2_BASE}/stats", params={"workspaceId": workspace_id})
        return RelayStats.model_validate(data)

    # ---------------------------------------------------------- source metadata

    def resolve_source(self, kind: str, value: str) -> dict[str, Any]:
        """Resolve one classified source input through the server's provider boundary."""
        if kind not in {"doi", "isbn", "arxiv", "pmid", "ads", "url"}:
            raise ValueError(f"unsupported source identifier kind: {kind}")
        if kind == "url":
            data = self._send("POST", "/api/resolve/pdf", params={"url": value}).json()
        else:
            data = self._get_json("/api/resolve", params={kind: value})
        if not isinstance(data, dict):
            raise ValueError("malformed source resolver response")
        return data

    # ----------------------------------------------------------------- assets

    def post_asset(
        self,
        data: bytes,
        *,
        filename: str,
        mime_type: str,
        iv: str,
        key_epoch: int = 0,
        workspace_id: str | None = None,
    ) -> AssetUploadResult:
        """Upload sealed bytes to CAS (``POST /api/assets ``, multipart; E2EE-only).

        ``data `` is the sealed ``tag ‖ ct `` blob (see
        :func:`notees_gtk.core.protocol.crypto.seal_asset_if_keyed`) and the
        upload DECLARES itself — ``encrypted ``, ``mimeType ``, and the b64u
        ``iv `` multipart fields. Plaintext uploads are refused server-side
        (422). Attaching to a node is a sealed ``asset.attach `` op authored
        through the sync engine.

        Args:
            data: The sealed ``tag ‖ ct `` blob to store.
            filename: The file part's name (``originalName `` server-side).
            mime_type: Declared plaintext MIME type (metadata only).
            iv: b64u 12-byte GCM nonce of the sealed blob.
            workspace_id: Optional ``X-Workspace-Id `` (else the server default).

        Raises:
            ValueError: ``mime_type `` or ``iv `` is empty.
            ApiError: The server rejected the upload.
        """
        if not mime_type or not iv:
            raise ValueError("a sealed asset upload must declare its mime_type and iv")
        if key_epoch < 0:
            raise ValueError("key_epoch must be nonnegative")
        fields = {"encrypted": "1", "mimeType": mime_type, "iv": iv, "keyEpoch": str(key_epoch)}
        headers = {"X-Workspace-Id": workspace_id} if workspace_id is not None else None
        response = self._send(
            "POST",
            "/api/assets",
            files={"file": (filename, data)},
            data=fields,
            headers=headers,
        )
        return AssetUploadResult.model_validate(response.json())

    def get_asset(self, asset_id: str, *, workspace_id: str | None = None) -> bytes:
        """Download an asset's raw stored bytes (``GET /api/assets/:id ``).

        The bytes are exactly what CAS stores — plaintext or the sealed
        ``tag ‖ ct `` blob; openness is the caller's job via the asset info's
        ``iv `` (see :func:`notees_gtk.core.protocol.crypto.open_asset_if_sealed`).
        """
        return self.download_asset(asset_id, workspace_id=workspace_id).data

    def download_asset(self, asset_id: str, *, workspace_id: str | None = None) -> AssetDownload:
        """Download raw asset bytes plus the ``x-notees-asset-iv`` / ``x-notees-asset-key-epoch`` headers."""
        headers = {"X-Workspace-Id": workspace_id} if workspace_id is not None else None
        response = self._send("GET", f"/api/assets/{asset_id}", headers=headers)
        raw_epoch = response.headers.get("x-notees-asset-key-epoch")
        return AssetDownload(
            data=response.content,
            iv=response.headers.get("x-notees-asset-iv"),
            key_epoch=int(raw_epoch) if raw_epoch is not None else 0,
        )

    def get_asset_info(self, asset_id: str) -> AssetInfo:
        """Fetch an asset's metadata (``GET /api/assets/:id/info ``).

        ``iv `` present means the bytes are sealed — download + decrypt needs
        the workspace key, and without one the caller's honest-fallback
        surface applies (never a throw).
        """
        data = self._get_json(f"/api/assets/{asset_id}/info")
        return AssetInfo.model_validate(data)

    # ----------------------------------------------------------------- plumbing

    def _send(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        """Send one request, translating transport failures and error statuses."""
        try:
            response = self._client.request(method, path, **kwargs)
        except httpx.HTTPError as exc:
            raise NetworkError(str(exc)) from exc
        classify_response(response)
        return response

    def _get_json(self, path: str, *, params: dict[str, Any] | None = None) -> Any:
        return self._send("GET", path, params=params).json()

    def _post_json(self, path: str, body: dict[str, Any]) -> Any:
        return self._send("POST", path, json=body).json()
