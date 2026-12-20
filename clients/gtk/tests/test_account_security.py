"""Regression pins for local custody generation and account API contracts."""

from __future__ import annotations

import json

import httpx

from notees_gtk.core.account_security import build_recovery_records, machine_key_custody, recovery_key_verifier
from notees_gtk.core.api import NoteesClient
from notees_gtk.core.protocol.crypto import (
    b64u_decode,
    create_kdf_record,
    master_key_fp,
    scrypt_key_bytes,
    unwrap_workspace_key,
)


def test_recovery_records_and_machine_custody_unwrap_locally() -> None:
    """Every generated recovery/machine wrap opens the same master without exposing it."""
    master = b"\x42" * 32
    generated = build_recovery_records(master)
    assert len(generated) == 8
    assert len({code for code, _record in generated}) == 8
    for code, record in generated:
        recovery_key = scrypt_key_bytes(code, b64u_decode(record["salt"]), 16384, 8, 1)
        assert unwrap_workspace_key(recovery_key, record["wrappedRecovery"]) == master
        assert recovery_key_verifier(recovery_key) == record["verifier"]
        assert code not in json.dumps(record)
        assert master_key_fp(master) not in json.dumps(record)
    custody = machine_key_custody(master, "nk_test", salt=b"\x01" * 16)
    derived = scrypt_key_bytes("nk_test", b"\x01" * 16, 16384, 8, 1)
    assert unwrap_workspace_key(derived, custody["wrappedMaster"]) == master


def test_kdf_record_carries_same_master_fingerprint() -> None:
    master = b"\x24" * 32
    record = create_kdf_record(master, "new-password")
    assert record.key_fp == master_key_fp(master)
    assert record.to_dict()["keyFp"] == master_key_fp(master)


def test_account_api_wire_shapes() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        route = (request.method, request.url.path)
        if route == ("GET", "/api/auth/me"):
            return httpx.Response(200, json={"id": "user", "displayName": None})
        if route == ("PATCH", "/api/auth/me"):
            return httpx.Response(200, json={"id": "user", "displayName": "Test User"})
        if route == ("POST", "/api/auth/change-password"):
            return httpx.Response(200, json={"ok": True})
        if route == ("GET", "/api/auth/recovery-codes"):
            return httpx.Response(200, json={"codes": [{"id": "recovery", "createdAt": 1}]})
        if route == ("POST", "/api/auth/recovery-codes"):
            return httpx.Response(200, json={"ok": True, "count": 1})
        if route == ("GET", "/api/api-keys"):
            return httpx.Response(200, json={"apiKeys": [{"id": "key", "name": "Machine"}]})
        if route == ("POST", "/api/api-keys"):
            return httpx.Response(201, json={"apiKey": {"id": "key", "name": "Machine"}, "token": "nk_once"})
        if route == ("POST", "/api/api-keys/key/custody"):
            return httpx.Response(204)
        if route == ("DELETE", "/api/api-keys/key"):
            return httpx.Response(200, json={"ok": True})
        raise AssertionError(route)

    client = NoteesClient("http://test", transport=httpx.MockTransport(handler))
    assert client.fetch_me()["id"] == "user"
    assert client.update_profile({"displayName": "Test User"})["displayName"] == "Test User"
    client.change_password("current", "new-password", {"keyFp": "same"})
    assert client.list_recovery_codes()[0]["id"] == "recovery"
    assert client.install_recovery_codes([{"id": "recovery"}]) == 1
    assert client.list_api_keys()[0]["name"] == "Machine"
    created = client.create_api_key("Machine")
    client.install_api_key_custody("key", {"salt": "salt", "wrappedMaster": "wrap"})
    client.revoke_api_key("key")
    assert created["token"] == "nk_once"
    bodies = [json.loads(request.content) for request in requests if request.content]
    assert {"currentPassword": "current", "newPassword": "new-password", "newKdfRecord": {"keyFp": "same"}} in bodies
    assert {"records": [{"id": "recovery"}]} in bodies
    assert {"salt": "salt", "wrappedMaster": "wrap"} in bodies
