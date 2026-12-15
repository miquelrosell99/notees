"""Live end-to-end test: the real keyed Python client stack against the REAL server.

Cross-implementation contact over the wire: the GTK client's real
``NoteesClient`` + keyed ``SyncEngine`` + ``LocalStore`` sync against the
actual TypeScript server process (``apps/server/dist/server.js`` from the
Notees monorepo) — sealed HTTP batch/catch-up, sealed snapshot upload, and
the WebSocket acceleration path.

Prerequisite (otherwise the module skips cleanly):

    pnpm --filter @notees/server... build   # at the monorepo root (NOTEES_V2_ROOT overrides)

The flow mirrors a two-device E2EE sync scenario:

1. spawn the server on an ephemeral port with a fixed API key (fresh data dir);
2. Device A locally applies + enqueues a small workspace (two classes with an
   extends edge, a page with two blocks — one carrying a mention token — and
   a property value) and pushes SEALED envelopes over HTTP;
3. Device B catches up and decrypts — B's store dump must equal A's for every
   derived table;
4. server content reads (``/api/resolve``, ``/api/classes``,
   ``/api/properties/:id/values``) refuse 404 — content reads are client-side
   under E2EE, so names, children, and class membership are asserted on the
   GTK mirror, while ``GET /api/operations`` audits the sealed wire log (no
   plaintext payload leaks) and the keyed client decrypts it back to the
   exact mention-token content;
5. Device B subscribes over WS; Device A pushes another block — B must receive
   it through the live ops frame;
6. a fresh Device C re-pulls the whole log from seq 0 and must converge to the
   identical dump (replay determinism against the live server log).

A second test exercises keyed schema, binding, and value writes: all three
converge into both keyed clients through the GTK engine's sealed write path
(the server's stripped projection cannot see a sealed class), and Device B's
effective-properties read model derives defaults and authored values.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import socket
import sqlite3
import subprocess
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import pytest
from conftest import wait_until

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.api.errors import ApiError
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.crypto import (
    KdfRecord,
    WorkspaceKeyCrypto,
    b64u_decode,
    b64u_encode,
    unwrap_master_key,
)
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.core.recipient_custody import (
    FingerprintVerificationRequiredError,
    RecipientCustody,
    WorkspaceHandoffRequiredError,
)
from notees_gtk.core.sync import SyncEngine
from notees_gtk.data.store import LocalStore

V2_ROOT = Path(os.environ.get("NOTEES_V2_ROOT") or Path(__file__).resolve().parents[3])
SERVER_JS = V2_ROOT / "apps" / "server" / "dist" / "server.js"

pytestmark = [
    pytest.mark.skipif(
        not SERVER_JS.exists(), reason="monorepo server not built (run: pnpm --filter @notees/server build)"
    ),
    pytest.mark.skipif(shutil.which("node") is None, reason="node runtime not available"),
]

#: Fixed API key (nk_ + 32 chars); the actor id is derived from it server-side.
API_KEY = "nk_" + "k" * 32
BASE_URL_SUFFIX = "notees:workspace:default"
#: Fixed harness workspace key (the TS test-suite constant) — E2EE is the only mode.
TEST_CRYPTO = WorkspaceKeyCrypto(bytes([0x42] * 32))


def _derive_uuid(namespace: str) -> str:
    """Port of the server's deriveUuid (sha256, uuid5 layout, version/variant bits)."""
    digest = bytearray(hashlib.sha256(namespace.encode()).digest())
    digest[6] = (digest[6] & 0x0F) | 0x50
    digest[8] = (digest[8] & 0x3F) | 0x80
    hex_str = bytes(digest[:16]).hex()
    return f"{hex_str[0:8]}-{hex_str[8:12]}-{hex_str[12:16]}-{hex_str[16:20]}-{hex_str[20:32]}"


WORKSPACE_ID = _derive_uuid(BASE_URL_SUFFIX)
ACTOR_ID = _derive_uuid(f"notees:actor:{API_KEY}")

#: Fixed node ids (a fresh server data dir per test run keeps them unique).
CLASS_SOURCE = "0192b000-0000-7000-8000-0000000000a1"
CLASS_ANNOTATED = "0192b000-0000-7000-8000-0000000000a2"
PAGE_MAIN = "0192b000-0000-7000-8000-0000000000b1"
PAGE_TARGET = "0192b000-0000-7000-8000-0000000000b2"
BLOCK_ONE = "0192b000-0000-7000-8000-0000000000c1"
BLOCK_TWO = "0192b000-0000-7000-8000-0000000000c2"
BLOCK_LIVE = "0192b000-0000-7000-8000-0000000000c3"
PROPERTY_SCHEMA = "0192b000-0000-7000-8000-0000000000d1"
PROPERTY_SCHEMA_PRIORITY = "0192b000-0000-7000-8000-0000000000d2"
CLASS_KIND = "0192b000-0000-7000-8000-0000000000a3"
PAGE_PROPS = "0192b000-0000-7000-8000-0000000000b3"
PAGE_DEFAULTS = "0192b000-0000-7000-8000-0000000000b4"

#: Every derived-state table the two client stores must converge on.
#: (relay_operations.applied_at and sync_watermark are per-device bookkeeping
#: and legitimately differ; relay_outbox must simply be empty on both.)
DUMP_TABLES = (
    "nodes",
    "node_child_order",
    "class_member_set",
    "class_extends",
    "class_hierarchy",
    "class",
    "class_property",
    "property_schema",
    "property_value",
    "property_value_tombstone",
    "node_asset",
    "collection_member",
    "trash",
)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_until_healthy(proc: subprocess.Popen[str], url: str, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    last_error: str | None = None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            output = proc.stdout.read() if proc.stdout is not None else ""
            pytest.fail(f"server exited early (code {proc.returncode}):\n{output}")
        try:
            response = httpx.get(url, timeout=1.0)
            if response.status_code == 200:
                return
        except httpx.HTTPError as exc:
            last_error = str(exc)
        time.sleep(0.1)
    pytest.fail(f"server did not become healthy within {timeout}s: {last_error}")


@pytest.fixture
def server_url(tmp_path: Path) -> Iterator[str]:
    """Spawn the real server on an ephemeral port; kill it in teardown."""
    port = _free_port()
    env = {
        **os.environ,
        "NOTEES_DATA_DIR": str(tmp_path / "server-data"),
        "NOTEES_PORT": str(port),
        "NOTEES_HOST": "127.0.0.1",
        "NOTEES_API_KEY": API_KEY,
        "NOTEES_SIGNUP_ENABLED": "true",
        "NOTEES_LOG": "false",
    }
    proc = subprocess.Popen(
        ["node", str(SERVER_JS)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        _wait_until_healthy(proc, f"http://127.0.0.1:{port}/healthz")
        yield f"http://127.0.0.1:{port}"
    finally:
        proc.terminate()  # SIGTERM → the server shuts down cleanly.
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


@dataclass
class Device:
    """One client instance: real REST client + engine + store on a temp dir."""

    name: str
    client: NoteesClient
    store: LocalStore
    engine: SyncEngine
    clock: Clock
    device_id: str

    def produce(self, op_type: str, payload: dict[str, Any], *, affected: tuple[str, ...] = ()) -> None:
        """Local-apply + enqueue, mirroring the editor's optimistic flow."""
        envelope = new_envelope(
            workspace_id=WORKSPACE_ID,
            actor_id=ACTOR_ID,
            device_id=self.device_id,
            op_type=op_type,
            payload=payload,
            clock=self.clock,
            client="gtk",
            affected_node_ids=affected,
        )
        self.store.apply_remote(envelope)
        self.store.enqueue(envelope)

    def close(self) -> None:
        self.engine.stop_realtime()
        self.store.close()


@pytest.fixture
def device_factory(server_url: str, tmp_path: Path) -> Iterator[Any]:
    devices: list[Device] = []

    def make_device(name: str) -> Device:
        directory = tmp_path / name
        directory.mkdir()
        client = NoteesClient(server_url, api_key=API_KEY)
        store = LocalStore(directory / "store.db")
        clock = Clock(device_id=f"{name}-device")
        engine = SyncEngine(
            client,
            store,
            actor_id=ACTOR_ID,
            workspace_id=WORKSPACE_ID,
            clock=clock,
            crypto=TEST_CRYPTO,
        )
        device = Device(name, client, store, engine, clock, f"{name}-device")
        devices.append(device)
        return device

    yield make_device
    for device in devices:
        device.close()


def _store_dump(store: LocalStore) -> dict[str, list[tuple[str, ...]]]:
    """All derived-state tables, rows stringified and sorted (order-independent)."""
    path = str(store._conn.execute("PRAGMA database_list").fetchone()[2])  # noqa: SLF001
    dump: dict[str, list[tuple[str, ...]]] = {}
    with sqlite3.connect(path) as raw:
        for table in DUMP_TABLES:
            rows = raw.execute(f'SELECT * FROM "{table}"').fetchall()
            dump[table] = sorted(tuple(str(value) for value in row) for row in rows)
    return dump


def _seed_device_a(device: Device) -> None:
    """The shared workspace: classes + extends, a page with two blocks (one
    carrying a mention token), class membership, and a property value."""
    device.produce(
        "class.create",
        {"classId": CLASS_SOURCE, "contentAst": [{"type": "text", "text": "Source"}]},
        affected=(CLASS_SOURCE,),
    )
    device.produce(
        "class.create",
        {"classId": CLASS_ANNOTATED, "contentAst": [{"type": "text", "text": "Annotated"}]},
        affected=(CLASS_ANNOTATED,),
    )
    device.produce(
        "class.setExtends",
        {"classId": CLASS_ANNOTATED, "parentClassIds": [CLASS_SOURCE]},
        affected=(CLASS_ANNOTATED,),
    )
    device.produce(
        "object.create",
        {
            "objectId": PAGE_MAIN,
            "contentAst": [{"type": "text", "text": "Live Page"}],
            "classIds": [CLASS_SOURCE],
            "parentId": None,
        },
        affected=(PAGE_MAIN,),
    )
    device.produce(
        "object.create",
        {
            "objectId": PAGE_TARGET,
            "contentAst": [{"type": "text", "text": "Target Page"}],
            "parentId": None,
        },
        affected=(PAGE_TARGET,),
    )
    device.produce(
        "object.create",
        {
            "objectId": BLOCK_ONE,
            "parentId": PAGE_MAIN,
            "contentAst": [
                {"type": "text", "text": "See "},
                {"type": "mention", "targetNodeId": PAGE_TARGET, "customLabel": "Target Page"},
                {"type": "text", "text": " for context."},
            ],
        },
        affected=(BLOCK_ONE, PAGE_TARGET),
    )
    device.produce(
        "object.create",
        {
            "objectId": BLOCK_TWO,
            "parentId": PAGE_MAIN,
            "contentAst": [{"type": "text", "text": "Second block."}],
        },
        affected=(BLOCK_TWO,),
    )
    device.produce(
        "propertySchema.create",
        {"propertySchemaId": PROPERTY_SCHEMA, "name": "Status", "type": "select"},
    )
    device.produce(
        "property.set",
        {
            "objectId": PAGE_MAIN,
            "propertySchemaId": PROPERTY_SCHEMA,
            "value": "open",
            "idx": 0,
            "metadata": {"since": "2026"},
        },
        affected=(PAGE_MAIN,),
    )


def test_live_server_end_to_end(server_url: str, device_factory: Any) -> None:
    # --- 1+2: Device A seeds the workspace locally and pushes over HTTP. ---
    device_a = device_factory("device-a")
    _seed_device_a(device_a)
    push = device_a.engine.push()
    assert push.quarantined == 0
    assert push.sent == 9

    # --- 3: Device B catches up; both stores must converge byte-for-byte. ---
    device_b = device_factory("device-b")
    pull = device_b.engine.pull()
    assert pull.applied == 9
    assert device_b.engine.realtime_latest_seq is None
    assert _store_dump(device_a.store) == _store_dump(device_b.store)
    page_row = device_b.store.node(WORKSPACE_ID, PAGE_MAIN)
    assert page_row is not None
    assert page_row.content_plain == "Live Page"  # title-is-content
    assert page_row.class_ids == (CLASS_SOURCE,)
    block_one = device_b.store.node(WORKSPACE_ID, BLOCK_ONE)
    assert block_one is not None and block_one.parent_id == PAGE_MAIN
    assert block_one.content_plain == "See Target Page for context."

    # --- 4: E2EE read boundary — server content reads refuse 404 (content
    # reads are client-side); the client mirror answers them, and the
    # operation feed audits the SEALED wire log.
    for path, params in [
        ("/api/resolve", {"name": "Live Page"}),
        ("/api/classes", None),
        (f"/api/classes/{CLASS_SOURCE}", None),
        (f"/api/properties/{PROPERTY_SCHEMA}/values", None),
    ]:
        with pytest.raises(ApiError) as refused:
            device_a.client._get_json(path, params=params)
        assert refused.value.status == 404
        assert refused.value.code == "not_found"

    # Client-side reads on the keyed mirror: page blocks, OR-Set class
    # membership, and title-is-content.
    assert [row.id for row in device_b.store.children(WORKSPACE_ID, PAGE_MAIN)] == [BLOCK_ONE, BLOCK_TWO]
    assert [row.id for row in device_b.store.class_members(WORKSPACE_ID, CLASS_SOURCE)] == [PAGE_MAIN]
    assert device_b.store.class_members(WORKSPACE_ID, CLASS_ANNOTATED) == []

    # The operation feed carries only SEALED payloads on the wire; the keyed
    # client opens the block's create envelope with the mention token intact.
    feed = device_a.client._get_json(
        "/api/operations",
        params={"workspaceId": WORKSPACE_ID, "afterSeq": 0, "limit": 100},
    )
    assert feed["hasMore"] is False
    for item in feed["operations"]:
        assert set(item["payload"]) == {"$e"}
    block_create_wire = next(
        item
        for item in feed["operations"]
        if item["opType"] == "object.create" and BLOCK_ONE in item["affectedNodeIds"]
    )
    block_create = TEST_CRYPTO.decrypt_envelope(RelayEnvelope.model_validate(block_create_wire))
    assert block_create.payload["contentAst"] == [
        {"type": "text", "text": "See "},
        {"type": "mention", "targetNodeId": PAGE_TARGET, "customLabel": "Target Page"},
        {"type": "text", "text": " for context."},
    ]
    assert block_create.payload["parentId"] == PAGE_MAIN

    # --- 5: realtime — B subscribes, A pushes a new block over HTTP. ---
    device_b.engine.start_realtime()
    assert wait_until(lambda: device_b.engine.realtime_latest_seq is not None, timeout=10)
    device_a.produce(
        "object.create",
        {
            "objectId": BLOCK_LIVE,
            "parentId": PAGE_MAIN,
            "contentAst": [{"type": "text", "text": "Arrived over the socket."}],
        },
        affected=(BLOCK_LIVE,),
    )
    live_push = device_a.engine.push()
    assert live_push.sent == 1
    assert wait_until(lambda: device_b.store.node(WORKSPACE_ID, BLOCK_LIVE) is not None, timeout=10)
    live_row = device_b.store.node(WORKSPACE_ID, BLOCK_LIVE)
    assert live_row is not None and live_row.content_plain == "Arrived over the socket."
    device_b.engine.stop_realtime()

    # The live frame converged to the same state as the push path.
    assert _store_dump(device_a.store) == _store_dump(device_b.store)

    # --- 6: a fresh Device C replays the whole log from seq 0. ---
    device_c = device_factory("device-c")
    replay = device_c.engine.pull()
    assert replay.applied == 10
    assert _store_dump(device_a.store) == _store_dump(device_c.store)


def test_live_property_writes_and_effective_defaults(server_url: str, device_factory: Any) -> None:
    """Keyed schema, binding, and value writes converge on the real server.

    1. A keyed ``propertySchema.create`` with a schema-level default converges
       into both client stores.
    2. The server's ``POST /api/classes/:id/properties`` refuses 404 on a
       sealed class (its ``class.create`` is sealed, so the server's stripped
       projection cannot see it); the ``class.property.set`` binding and the
       ``property.set`` value therefore ride the GTK engine's sealed write
       path and land identically on every replica.
    3. Device B's effective-properties read model shows the derived default
       for a classed node without an authored value, and the authored row
       (which shadows the default) tagged with the binding class; the
       server's ``/api/properties/:id/values`` content read refuses 404.
    """
    device_a = device_factory("device-a")
    device_a.produce(
        "class.create",
        {"classId": CLASS_KIND, "contentAst": [{"type": "text", "text": "Kind"}]},
        affected=(CLASS_KIND,),
    )
    device_a.produce(
        "object.create",
        {
            "objectId": PAGE_PROPS,
            "contentAst": [{"type": "text", "text": "Props Page"}],
            "classIds": [CLASS_KIND],
            "parentId": None,
        },
        affected=(PAGE_PROPS,),
    )
    device_a.produce(
        "object.create",
        {
            "objectId": PAGE_DEFAULTS,
            "contentAst": [{"type": "text", "text": "Defaults Page"}],
            "classIds": [CLASS_KIND],
            "parentId": None,
        },
        affected=(PAGE_DEFAULTS,),
    )
    push = device_a.engine.push()
    assert push.quarantined == 0
    assert push.sent == 3

    device_b = device_factory("device-b")
    assert device_b.engine.pull().applied == 3
    assert _store_dump(device_a.store) == _store_dump(device_b.store)

    # --- 1: property schema create through the keyed write path. ---
    device_a.produce(
        "propertySchema.create",
        {
            "propertySchemaId": PROPERTY_SCHEMA_PRIORITY,
            "name": "Priority",
            "type": "select",
            "options": [{"id": "low", "label": "low"}, {"id": "medium", "label": "medium"}],
            "defaultValue": "medium",
        },
    )
    assert device_a.engine.push().sent == 1
    assert device_b.engine.pull().applied == 1
    assert device_a.engine.pull().applied == 0
    assert _store_dump(device_a.store) == _store_dump(device_b.store)

    # --- 2: class binding + property value through the keyed write path. ---
    with pytest.raises(ApiError) as sealed_binding:
        device_a.client._post_json(
            f"/api/classes/{CLASS_KIND}/properties",
            {"propertySchemaId": PROPERTY_SCHEMA_PRIORITY, "active": True},
        )
    assert sealed_binding.value.status == 404

    device_a.produce(
        "class.property.set",
        {"classId": CLASS_KIND, "propertySchemaId": PROPERTY_SCHEMA_PRIORITY, "active": True},
        affected=(CLASS_KIND,),
    )
    device_a.produce(
        "property.set",
        {
            "objectId": PAGE_PROPS,
            "propertySchemaId": PROPERTY_SCHEMA_PRIORITY,
            "value": "high",
            "idx": 0,
            "metadata": {"via": "relay"},
        },
        affected=(PAGE_PROPS,),
    )
    assert device_a.engine.push().sent == 2
    assert device_b.engine.pull().applied == 2
    assert device_a.engine.pull().applied == 0
    assert _store_dump(device_a.store) == _store_dump(device_b.store)

    authored_b = device_b.store.get_effective_properties(PAGE_PROPS)
    assert [(row.source, row.value, row.metadata, row.bound_by) for row in authored_b] == [
        ("authored", "high", {"via": "relay"}, CLASS_KIND)
    ]

    # --- 3: the effective read model — derived default + authored shadow. ---
    defaults_b = device_b.store.get_effective_properties(PAGE_DEFAULTS)
    assert [(row.source, row.value, row.bound_by) for row in defaults_b] == [
        ("default", "medium", CLASS_KIND)
    ]

    authored_after = device_b.store.get_effective_properties(PAGE_PROPS)
    assert [(row.source, row.bound_by) for row in authored_after] == [("authored", CLASS_KIND)]

    with pytest.raises(ApiError) as values_refused:
        device_a.client._get_json(f"/api/properties/{PROPERTY_SCHEMA_PRIORITY}/values")
    assert values_refused.value.status == 404


def test_live_login_and_workspace_listing(server_url: str) -> None:
    """The user-facing login path against the real server.

    Regression cover for the sign-in contract: the client once sent a
    speculative ``remember_me`` key (the server\'s strict schema 422\'d it)
    and parsed an imagined OAuth-ish response (``AuthResult`` validation
    error). The real contract: ``POST /api/setup`` seeds the first account,
    ``POST /api/auth/login`` with exactly ``{email, password}`` answers
    ``{token, expiresAt, user, kdf}``, and ``GET /api/workspaces`` (no
    trailing slash) lists the memberships.
    """
    response = httpx.post(
        f"{server_url}/api/setup",
        json={"email": "live@example.com", "password": "correct-horse-9"},
    )
    assert response.status_code == 201, response.text

    client = NoteesClient(server_url)
    result = client.login("live@example.com", "correct-horse-9")

    assert result.token.startswith("nt_")
    assert result.expires_at > 0
    assert result.user["email"] == "live@example.com"

    workspaces = client.list_workspaces()
    assert len(workspaces) == 1
    assert workspaces[0].id



def test_live_two_account_invitation_rotation_and_removal(server_url: str, tmp_path: Path) -> None:
    """Two real accounts share mixed-epoch content, then removal closes writes."""
    owner_password = "owner-live-password-9"
    recipient_password = "recipient-live-password-7"
    owner_setup = httpx.post(
        f"{server_url}/api/setup",
        json={"email": "owner-live@example.com", "password": owner_password},
    )
    assert owner_setup.status_code == 201, owner_setup.text
    recipient_signup = httpx.post(
        f"{server_url}/api/auth/signup",
        json={"email": "recipient-live@example.com", "password": recipient_password},
    )
    assert recipient_signup.status_code == 201, recipient_signup.text

    owner_client = NoteesClient(server_url)
    owner_auth = owner_client.login("owner-live@example.com", owner_password)
    recipient_client = NoteesClient(server_url)
    recipient_auth = recipient_client.login("recipient-live@example.com", recipient_password)
    assert owner_auth.kdf is not None and recipient_auth.kdf is not None
    owner_master = unwrap_master_key(owner_password, KdfRecord.from_dict(owner_auth.kdf))
    recipient_master = unwrap_master_key(recipient_password, KdfRecord.from_dict(recipient_auth.kdf))
    assert owner_master != recipient_master
    owner_id = str(owner_auth.user["id"])
    recipient_id = str(recipient_auth.user["id"])
    owner_custody = RecipientCustody(owner_client, owner_master, user_id=owner_id)
    recipient_custody = RecipientCustody(recipient_client, recipient_master, user_id=recipient_id)
    owner_identity = owner_custody.ensure_account_identity()
    recipient_identity = recipient_custody.ensure_account_identity()
    assert owner_identity.fingerprint != recipient_identity.fingerprint
    assert owner_identity.public_jwk != recipient_identity.public_jwk

    workspace_id = new_uuid7()
    owner_initial = owner_custody.create_workspace(workspace_id, name="Live recipient custody")
    workspace_key = owner_initial.keys[0]
    assert workspace_key not in (owner_master, recipient_master)
    pending_invitation = owner_custody.invite(
        workspace_id,
        email="recipient-live@example.com",
        role="editor",
    )
    assert pending_invitation.status == "awaiting-key"
    incoming = recipient_custody.incoming_invitations()
    assert len(incoming) == 1 and incoming[0].status == "awaiting-key"
    with pytest.raises(WorkspaceHandoffRequiredError):
        recipient_custody.accept_invitation(
            incoming[0], verified_inviter_fingerprint=owner_identity.fingerprint
        )
    handed_off = owner_custody.handoff_invitation(workspace_id, pending_invitation)
    assert handed_off.status == "pending" and [raw["keyEpoch"] for raw in handed_off.wraps] == [0]
    incoming = recipient_custody.incoming_invitations()
    with pytest.raises(FingerprintVerificationRequiredError):
        recipient_custody.accept_invitation(
            incoming[0], verified_inviter_fingerprint="not-the-owner-fingerprint"
        )
    recipient_initial = recipient_custody.accept_invitation(
        incoming[0], verified_inviter_fingerprint=owner_identity.fingerprint
    )
    assert recipient_initial.keys[0] == workspace_key

    owner_store = LocalStore(tmp_path / "owner.db")
    recipient_store = LocalStore(tmp_path / "recipient.db")
    restored_store = LocalStore(tmp_path / "restored.db")
    owner_clock = Clock("owner-live-device")
    recipient_clock = Clock("recipient-live-device")
    owner_provider = owner_custody.refreshing_crypto(workspace_id)
    recipient_provider = recipient_custody.refreshing_crypto(workspace_id)
    owner_engine = SyncEngine(
        owner_client,
        owner_store,
        actor_id=owner_id,
        workspace_id=workspace_id,
        clock=owner_clock,
        crypto=owner_provider,
    )
    recipient_engine = SyncEngine(
        recipient_client,
        recipient_store,
        actor_id=recipient_id,
        workspace_id=workspace_id,
        clock=recipient_clock,
        crypto=recipient_provider,
    )
    page_id = new_uuid7()
    try:
        created = new_envelope(
            workspace_id=workspace_id,
            actor_id=owner_id,
            device_id="owner-live-device",
            op_type="object.create",
            payload={
                "objectId": page_id,
                "classIds": [],
                "contentAst": [{"type": "text", "text": "epoch zero"}],
                "isEmbedded": False,
            },
            clock=owner_clock,
            affected_node_ids=(page_id,),
        )
        owner_store.enqueue(created)
        assert owner_engine.push().sent == 1
        assert recipient_engine.pull().applied == 1
        recipient_row = recipient_store.node(workspace_id, page_id)
        assert recipient_row is not None and recipient_row.content_plain == "epoch zero"

        old_asset = owner_provider.seal_asset(b"epoch-zero asset")
        old_asset_result = owner_client.post_asset(
            old_asset.sealed.blob,
            filename="epoch-zero.txt",
            mime_type="text/plain",
            iv=b64u_encode(old_asset.sealed.iv),
            key_epoch=old_asset.key_epoch,
            workspace_id=workspace_id,
        )
        assert old_asset_result.key_epoch == 0

        rotated = owner_custody.rotate_workspace(workspace_id)
        assert rotated.current_epoch == 1 and set(rotated.keys) == {0, 1}
        updated = new_envelope(
            workspace_id=workspace_id,
            actor_id=recipient_id,
            device_id="recipient-live-device",
            op_type="object.update",
            payload={
                "objectId": page_id,
                "contentAst": [{"type": "text", "text": "epoch one"}],
            },
            clock=recipient_clock,
            affected_node_ids=(page_id,),
        )
        recipient_store.enqueue(updated)
        assert recipient_engine.push().sent == 1
        assert recipient_provider.current_epoch == 1
        assert owner_engine.pull().applied == 1
        owner_row = owner_store.node(workspace_id, page_id)
        assert owner_row is not None and owner_row.content_plain == "epoch one"
        assert owner_provider.current_epoch == 1

        owner_engine.pull()
        snapshot = owner_client.snapshot_probe(workspace_id)
        assert snapshot.key_epoch == 1
        restored_provider = recipient_custody.refreshing_crypto(workspace_id)
        restored_engine = SyncEngine(
            recipient_client,
            restored_store,
            actor_id=recipient_id,
            workspace_id=workspace_id,
            crypto=restored_provider,
        )
        assert restored_engine.maybe_restore_snapshot() is True
        restored_row = restored_store.node(workspace_id, page_id)
        assert restored_row is not None and restored_row.content_plain == "epoch one"

        old_download = recipient_client.download_asset(old_asset_result.asset_id, workspace_id=workspace_id)
        assert old_download.key_epoch == 0
        assert recipient_provider.open_asset(
            b64u_decode(old_download.iv or ""), old_download.data, old_download.key_epoch
        ) == b"epoch-zero asset"
        new_asset = recipient_provider.seal_asset(b"epoch-one asset")
        new_asset_result = recipient_client.post_asset(
            new_asset.sealed.blob,
            filename="epoch-one.txt",
            mime_type="text/plain",
            iv=b64u_encode(new_asset.sealed.iv),
            key_epoch=new_asset.key_epoch,
            workspace_id=workspace_id,
        )
        assert new_asset_result.key_epoch == 1
        new_download = owner_client.download_asset(new_asset_result.asset_id, workspace_id=workspace_id)
        assert new_download.key_epoch == 1
        assert owner_provider.open_asset(
            b64u_decode(new_download.iv or ""), new_download.data, new_download.key_epoch
        ) == b"epoch-one asset"

        owner_custody.rotate_workspace(workspace_id, remove_user_ids=[recipient_id])
        refused = new_envelope(
            workspace_id=workspace_id,
            actor_id=recipient_id,
            device_id="recipient-live-device",
            op_type="object.update",
            payload={
                "objectId": page_id,
                "contentAst": [{"type": "text", "text": "must not leave the outbox"}],
            },
            clock=recipient_clock,
            affected_node_ids=(page_id,),
        )
        recipient_store.enqueue(refused)
        with pytest.raises(WorkspaceHandoffRequiredError):
            recipient_engine.push()
        pending = recipient_store.pending_outbox(workspace_id)
        assert [item.id for item in pending] == [refused.id]
    finally:
        owner_store.close()
        recipient_store.close()
        restored_store.close()


def test_live_post_rotation_invitation_replays_every_epoch_without_snapshot(
    server_url: str, tmp_path: Path
) -> None:
    """A member invited at epoch 1 replays epochs 0 and 1 from the log alone."""
    owner_password = "owner-post-rotation-password-9"
    recipient_password = "recipient-post-rotation-password-7"
    owner_setup = httpx.post(
        f"{server_url}/api/setup",
        json={"email": "owner-post-rotation@example.com", "password": owner_password},
    )
    assert owner_setup.status_code == 201, owner_setup.text
    recipient_signup = httpx.post(
        f"{server_url}/api/auth/signup",
        json={"email": "recipient-post-rotation@example.com", "password": recipient_password},
    )
    assert recipient_signup.status_code == 201, recipient_signup.text

    owner_client = NoteesClient(server_url)
    owner_auth = owner_client.login("owner-post-rotation@example.com", owner_password)
    recipient_client = NoteesClient(server_url)
    recipient_auth = recipient_client.login("recipient-post-rotation@example.com", recipient_password)
    assert owner_auth.kdf is not None and recipient_auth.kdf is not None
    owner_master = unwrap_master_key(owner_password, KdfRecord.from_dict(owner_auth.kdf))
    recipient_master = unwrap_master_key(recipient_password, KdfRecord.from_dict(recipient_auth.kdf))
    owner_id = str(owner_auth.user["id"])
    recipient_id = str(recipient_auth.user["id"])
    owner_custody = RecipientCustody(owner_client, owner_master, user_id=owner_id)
    recipient_custody = RecipientCustody(recipient_client, recipient_master, user_id=recipient_id)
    owner_identity = owner_custody.ensure_account_identity()
    recipient_custody.ensure_account_identity()

    workspace_id = new_uuid7()
    owner_custody.create_workspace(workspace_id, name="Post-rotation invitation")
    owner_store = LocalStore(tmp_path / "post-rotation-owner.db")
    recipient_store = LocalStore(tmp_path / "post-rotation-recipient.db")
    owner_clock = Clock("post-rotation-owner-device")
    owner_provider = owner_custody.refreshing_crypto(workspace_id)
    owner_engine = SyncEngine(
        owner_client,
        owner_store,
        actor_id=owner_id,
        workspace_id=workspace_id,
        clock=owner_clock,
        crypto=owner_provider,
    )
    epoch_zero_page = new_uuid7()
    epoch_one_page = new_uuid7()
    try:
        epoch_zero = new_envelope(
            workspace_id=workspace_id,
            actor_id=owner_id,
            device_id="post-rotation-owner-device",
            op_type="object.create",
            payload={
                "objectId": epoch_zero_page,
                "classIds": [],
                "contentAst": [{"type": "text", "text": "written at epoch zero"}],
                "isEmbedded": False,
            },
            clock=owner_clock,
            affected_node_ids=(epoch_zero_page,),
        )
        owner_store.enqueue(epoch_zero)
        assert owner_engine.push().sent == 1

        rotated = owner_custody.rotate_workspace(workspace_id)
        assert rotated.current_epoch == 1 and set(rotated.keys) == {0, 1}
        epoch_one = new_envelope(
            workspace_id=workspace_id,
            actor_id=owner_id,
            device_id="post-rotation-owner-device",
            op_type="object.create",
            payload={
                "objectId": epoch_one_page,
                "classIds": [],
                "contentAst": [{"type": "text", "text": "written at epoch one"}],
                "isEmbedded": False,
            },
            clock=owner_clock,
            affected_node_ids=(epoch_one_page,),
        )
        owner_store.enqueue(epoch_one)
        assert owner_engine.push().sent == 1
        assert owner_provider.current_epoch == 1
        assert owner_client.snapshot_probe(workspace_id).has_snapshot is False

        invited = owner_custody.invite(
            workspace_id,
            email="recipient-post-rotation@example.com",
            role="editor",
            recipient_user_id=recipient_id,
        )
        assert invited.status == "pending"
        assert [raw["keyEpoch"] for raw in invited.wraps] == [0, 1]
        incoming = recipient_custody.incoming_invitations()
        assert len(incoming) == 1
        with pytest.raises(FingerprintVerificationRequiredError):
            recipient_custody.accept_invitation(
                incoming[0], verified_inviter_fingerprint="not-the-owner-fingerprint"
            )
        accepted = recipient_custody.accept_invitation(
            incoming[0], verified_inviter_fingerprint=owner_identity.fingerprint
        )
        assert accepted.current_epoch == 1 and accepted.keys == rotated.keys

        recipient_engine = SyncEngine(
            recipient_client,
            recipient_store,
            actor_id=recipient_id,
            workspace_id=workspace_id,
            clock=Clock("post-rotation-recipient-device"),
            crypto=recipient_custody.refreshing_crypto(workspace_id),
        )
        assert recipient_engine.maybe_restore_snapshot() is False
        replay = recipient_engine.pull()
        assert replay.applied == 2 and replay.cursor == 2
        old_row = recipient_store.node(workspace_id, epoch_zero_page)
        new_row = recipient_store.node(workspace_id, epoch_one_page)
        assert old_row is not None and old_row.content_plain == "written at epoch zero"
        assert new_row is not None and new_row.content_plain == "written at epoch one"
    finally:
        owner_store.close()
        recipient_store.close()
