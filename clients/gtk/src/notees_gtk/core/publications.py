"""Client-sealed public, confidential, and live publication workflows."""

from __future__ import annotations

import html
import json
import secrets
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import parse_content_ast
from notees_gtk.core.protocol.crypto import (
    SCRYPT_MAX_N,
    SCRYPT_MAX_P,
    SCRYPT_MAX_R,
    SCRYPT_MIN_N,
    SCRYPT_N,
    SCRYPT_P,
    SCRYPT_R,
    b64u_decode,
    b64u_encode,
    decrypt_bytes,
    encrypt_bytes,
    generate_workspace_key,
    scrypt_key_bytes,
)
from notees_gtk.core.protocol.features import system_class_uuid
from notees_gtk.core.sharing import capability_envelope, ensure_subtree_key
from notees_gtk.core.sync.engine import EnvelopeCrypto, SyncEngine
from notees_gtk.data.store import LocalStore, NodeRow
from notees_gtk.ui.export_ops import serialize_inline

__all__ = [
    "PublicationResult",
    "ShareArtifactContext",
    "create_node_grant",
    "decrypt_live_bundle",
    "generate_confidential_passphrase",
    "html_for_node",
    "live_bundle_nodes",
    "open_confidential_artifact",
    "open_share_artifact",
    "publish_confidential",
    "publish_live",
    "publish_snapshot",
    "reseal_snapshot",
    "seal_share_html",
]


@dataclass(frozen=True)
class ShareArtifactContext:
    """Revision binding authenticated with a versioned share artifact."""

    workspace_id: str
    node_id: str
    source_revision: int
    sealed_at: int

    def aad(self) -> bytes:
        """Return the exact web-compatible additional authenticated data."""
        return f"notees-share-v2:{self.workspace_id}:{self.node_id}:{self.source_revision}:{self.sealed_at}".encode()

    def body(self, data: str) -> dict[str, Any]:
        """Build the versioned ciphertext envelope and its matching revision fields."""
        return {
            "version": 2,
            "workspaceId": self.workspace_id,
            "nodeId": self.node_id,
            "sourceRevision": self.source_revision,
            "sealedAt": self.sealed_at,
            "data": data,
        }


@dataclass(frozen=True)
class PublicationResult:
    """A mint response and the full one-time fragment-bearing link."""

    entry: dict[str, Any]
    url: str


def _context(store: LocalStore, workspace_id: str, node_id: str) -> ShareArtifactContext:
    root = store.node(workspace_id, node_id)
    if root is None or not root.is_active:
        raise ValueError("Share root is missing or trashed.")
    if root.is_class:
        raise ValueError("Classes are not shareable — share a page or a block.")
    return ShareArtifactContext(
        workspace_id=workspace_id,
        node_id=node_id,
        source_revision=store.cursor(workspace_id),
        sealed_at=int(time.time() * 1000),
    )


def seal_share_html(html_bytes: bytes, key_bytes: bytes, context: ShareArtifactContext) -> str:
    """Seal HTML under a fresh key and bind it to its revision envelope."""
    if len(key_bytes) != 32:
        raise ValueError("share key must be 32 raw bytes")
    iv = secrets.token_bytes(12)
    sealed = AESGCM(key_bytes).encrypt(iv, html_bytes, context.aad())
    raw = b64u_encode(iv + sealed[-16:] + sealed[:-16])
    return json.dumps(context.body(raw), separators=(",", ":"), ensure_ascii=False)


def generate_confidential_passphrase() -> str:
    """Generate the same 26-symbol, five-group passphrase shape as the web client."""
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    symbols = "".join(alphabet[byte % len(alphabet)] for byte in secrets.token_bytes(26))
    return "-".join(symbols[index : index + 5] for index in range(0, len(symbols), 5))


def _artifact_parts(artifact: str) -> tuple[bytes, ShareArtifactContext | None]:
    if artifact.lstrip().startswith("{"):
        parsed = json.loads(artifact)
        if not isinstance(parsed, dict) or parsed.get("version") != 2 or not isinstance(parsed.get("data"), str):
            raise ValueError("Invalid sealed share envelope.")
        context = ShareArtifactContext(
            workspace_id=str(parsed["workspaceId"]),
            node_id=str(parsed["nodeId"]),
            source_revision=int(parsed["sourceRevision"]),
            sealed_at=int(parsed["sealedAt"]),
        )
        raw = b64u_decode(parsed["data"])
    else:
        context = None
        raw = b64u_decode(artifact)
    if len(raw) < 29:
        raise ValueError("Invalid sealed share payload.")
    return raw, context


def open_share_artifact(artifact: str, key: bytes) -> bytes:
    """Open a versioned or raw AES-GCM share artifact with its fragment key."""
    raw, context = _artifact_parts(artifact)
    iv, tag, ct = raw[:12], raw[12:28], raw[28:]
    try:
        return AESGCM(key).decrypt(iv, ct + tag, context.aad() if context is not None else None)
    except InvalidTag as exc:
        raise ValueError("wrong share key or tampered artifact") from exc


def open_confidential_artifact(artifact: str, password: str, salt: str, kdf: Mapping[str, Any]) -> bytes:
    """Decrypt password-sealed HTML locally, failing loudly on authentication errors."""
    if kdf.get("algorithm") != "scrypt":
        raise ValueError("unsupported confidential-share KDF")
    n, r, p = int(kdf["N"]), int(kdf["r"]), int(kdf["p"])
    if not SCRYPT_MIN_N <= n <= SCRYPT_MAX_N or n & (n - 1) or not 1 <= r <= SCRYPT_MAX_R or not 1 <= p <= SCRYPT_MAX_P:
        raise ValueError("confidential-share KDF parameters are outside the accepted window")
    key = scrypt_key_bytes(password, b64u_decode(salt), n=n, r=r, p=p)
    try:
        return open_share_artifact(artifact, key)
    except ValueError as exc:
        raise ValueError("wrong password or tampered confidential share") from exc


def html_for_node(root: NodeRow, children: Callable[[str], Sequence[NodeRow]]) -> bytes:
    """Render one complete active embedded subtree as self-contained inert HTML."""
    if not root.is_active or root.is_class:
        raise ValueError("Share root must be an active page or block.")

    def walk(parent_id: str, path: frozenset[str]) -> str:
        rows = [
            row
            for row in children(parent_id)
            if row.is_active and row.is_embedded and system_class_uuid("comment") not in row.class_ids and row.id not in path
        ]
        if not rows:
            return ""
        items = []
        for row in rows:
            content = html.escape(serialize_inline(row.content)) or "(empty)"
            items.append(f"<li><p>{content}</p>{walk(row.id, path | {row.id})}</li>")
        return "<ul>" + "".join(items) + "</ul>"

    title = html.escape(root.content_plain.strip() or "Untitled")
    document = (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        f"<title>{title}</title><style>body{{max-width:48rem;margin:3rem auto;padding:0 1rem;"
        "font:16px/1.6 system-ui,sans-serif;color:#202124}li{{margin:.65rem 0}}ul{{padding-left:1.5rem}}"
        "p{{margin:0}}@media(prefers-color-scheme:dark){body{background:#191c20;color:#e4e2e6}}</style>"
        f"</head><body><main><h1>{title}</h1>{walk(root.id, frozenset({root.id}))}</main></body></html>"
    )
    return document.encode("utf-8")


def live_bundle_nodes(root: NodeRow, children: Callable[[str], Sequence[NodeRow]]) -> list[dict[str, Any]]:
    """Collect the web live viewer's deterministic subtree bootstrap records."""
    output: list[dict[str, Any]] = []

    def walk(row: NodeRow, position: str, path: frozenset[str]) -> None:
        if row.id in path:
            return
        output.append(
            {
                "id": row.id,
                "parentId": row.parent_id,
                "contentAst": parse_content_ast(row.content),
                "isEmbedded": row.is_embedded,
                "isClass": row.is_class,
                "isActive": row.is_active,
                "listStyle": row.list_style,
                "position": position,
            }
        )
        for index, child in enumerate(children(row.id)):
            walk(child, str(index).zfill(6), path | {row.id})

    walk(root, "000000", frozenset())
    return output


def _policy(expires_at: int | None, max_accesses: int | None) -> dict[str, int]:
    body: dict[str, int] = {}
    if expires_at is not None:
        body["expiresAt"] = expires_at
    if max_accesses is not None:
        body["maxAccesses"] = max_accesses
    return body


def publish_snapshot(
    client: NoteesClient,
    store: LocalStore,
    *,
    workspace_id: str,
    node_id: str,
    expires_at: int | None = None,
    max_accesses: int | None = None,
) -> PublicationResult:
    """Publish a fresh-key static snapshot and return its one-time full link."""
    root = store.node(workspace_id, node_id)
    if root is None:
        raise ValueError("Share root is missing or trashed.")
    context = _context(store, workspace_id, node_id)
    key = generate_workspace_key()
    artifact = seal_share_html(html_for_node(root, lambda parent: store.children(workspace_id, parent)), key, context)
    response = client.create_share(
        {
            "nodeId": node_id,
            "artifact": artifact,
            "sourceRevision": context.source_revision,
            "sealedAt": context.sealed_at,
            **_policy(expires_at, max_accesses),
        }
    )
    entry = response["share"]
    return PublicationResult(entry=entry, url=f"{client.base_url}{entry['urlPath']}#{b64u_encode(key)}")


def reseal_snapshot(
    client: NoteesClient,
    store: LocalStore,
    *,
    workspace_id: str,
    node_id: str,
    share_id: str,
) -> PublicationResult:
    """Replace a static artifact and rotate its link while revoking the predecessor."""
    root = store.node(workspace_id, node_id)
    if root is None:
        raise ValueError("Share root is missing or trashed.")
    context = _context(store, workspace_id, node_id)
    key = generate_workspace_key()
    artifact = seal_share_html(html_for_node(root, lambda parent: store.children(workspace_id, parent)), key, context)
    response = client.reseal_share(
        share_id,
        {"artifact": artifact, "sourceRevision": context.source_revision, "sealedAt": context.sealed_at},
    )
    entry = response["share"]
    return PublicationResult(entry=entry, url=f"{client.base_url}{entry['urlPath']}#{b64u_encode(key)}")


def publish_confidential(
    client: NoteesClient,
    store: LocalStore,
    *,
    workspace_id: str,
    node_id: str,
    recipient_email: str,
    display_name: str,
    password: str,
    expires_at: int | None = None,
    max_accesses: int | None = None,
) -> dict[str, Any]:
    """Publish password-sealed HTML with only ciphertext and KDF metadata on the relay."""
    if not recipient_email.strip() or not password:
        raise ValueError("Recipient email and password are required.")
    root = store.node(workspace_id, node_id)
    if root is None:
        raise ValueError("Share root is missing or trashed.")
    context = _context(store, workspace_id, node_id)
    salt = secrets.token_bytes(16)
    key = scrypt_key_bytes(password, salt)
    artifact = seal_share_html(html_for_node(root, lambda parent: store.children(workspace_id, parent)), key, context)
    return client.create_confidential_share(
        {
            "nodeId": node_id,
            "recipientEmail": recipient_email.strip(),
            "displayName": display_name or "Shared page",
            "artifact": artifact,
            "salt": b64u_encode(salt),
            "kdf": {"algorithm": "scrypt", "N": SCRYPT_N, "r": SCRYPT_R, "p": SCRYPT_P},
            "sourceRevision": context.source_revision,
            "sealedAt": context.sealed_at,
            **_policy(expires_at, max_accesses),
        }
    )


def publish_live(
    client: NoteesClient,
    engine: SyncEngine,
    store: LocalStore,
    master_key: bytes,
    *,
    workspace_id: str,
    node_id: str,
    actor_id: str,
    device_id: str,
    clock: Clock,
    expires_at: int | None = None,
    max_accesses: int | None = None,
) -> PublicationResult:
    """Publish a subtree-keyed live read-only bundle and its live-update link."""
    key_id, subtree_key, upgraded = ensure_subtree_key(client, master_key, workspace_id, node_id, engine.crypto)
    engine.set_crypto(upgraded)
    binding = capability_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        key_id=key_id,
        root_node_id=node_id,
        role="edit",
        clock=clock,
    )
    store.enqueue(binding)
    store.apply_remote(binding)
    engine.sync()
    root = store.node(workspace_id, node_id)
    if root is None or not root.is_active or root.is_class:
        raise ValueError("Share root must be an active page or block.")
    bundle = json.dumps(
        {
            "v": 1,
            "rootNodeId": node_id,
            "html": html_for_node(root, lambda parent: store.children(workspace_id, parent)).decode("utf-8"),
            "nodes": live_bundle_nodes(root, lambda parent: store.children(workspace_id, parent)),
        },
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    response = client.create_share(
        {
            "nodeId": node_id,
            "artifact": b64u_encode(encrypt_bytes(subtree_key, bundle)),
            "mode": "live",
            "keyId": key_id,
            **_policy(expires_at, max_accesses),
        }
    )
    entry = response["share"]
    return PublicationResult(entry=entry, url=f"{client.base_url}{entry['urlPath']}#{b64u_encode(subtree_key)}")


def create_node_grant(
    client: NoteesClient,
    crypto: EnvelopeCrypto,
    master_key: bytes,
    *,
    workspace_id: str,
    node_id: str,
    recipient_email: str,
    role: str,
) -> tuple[dict[str, Any], EnvelopeCrypto]:
    """Create a read/edit subtree grant and return the upgraded local keyring."""
    _key_id, _raw, upgraded = ensure_subtree_key(client, master_key, workspace_id, node_id, crypto, role=role)
    result = client.create_grant({"nodeId": node_id, "granteeEmail": recipient_email.strip(), "role": role})
    return result, upgraded


def decrypt_live_bundle(artifact: str, key: bytes) -> dict[str, Any]:
    """Open a live bootstrap bundle for cross-client verification."""
    parsed = json.loads(decrypt_bytes(key, b64u_decode(artifact)).decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("invalid live bundle")
    return parsed
