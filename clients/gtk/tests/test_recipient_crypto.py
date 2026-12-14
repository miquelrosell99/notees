"""Cross-client recipient identity and workspace-key wrap contracts."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from notees_gtk.core.protocol.crypto import b64u_decode, b64u_encode
from notees_gtk.core.protocol.recipient_crypto import (
    RECIPIENT_WRAP_SUITE,
    RecipientKeyContext,
    RecipientWorkspaceKeyWrap,
    account_agreement_public_key_fingerprint,
    export_account_agreement_private_key,
    export_account_agreement_public_key,
    generate_account_agreement_key_pair,
    import_account_agreement_private_key,
    import_account_agreement_public_key,
    open_workspace_key_for_recipient,
    recipient_wrap_hkdf_context,
    unwrap_account_agreement_private_key,
    wrap_account_agreement_private_key,
    wrap_workspace_key_for_recipient,
)

VECTOR_PATH = Path(__file__).resolve().parents[3] / "packages" / "protocol" / "test-vectors" / "recipient-crypto.json"


@pytest.fixture()
def vector() -> dict[str, Any]:
    return json.loads(VECTOR_PATH.read_text(encoding="utf-8"))


@pytest.fixture()
def context(vector: dict[str, Any]) -> RecipientKeyContext:
    raw = vector["recipientWrap"]
    return RecipientKeyContext(
        workspace_id=raw["workspaceId"],
        recipient_id=raw["recipientId"],
        key_epoch=raw["keyEpoch"],
    )


@pytest.fixture()
def vector_wrap(vector: dict[str, Any]) -> RecipientWorkspaceKeyWrap:
    raw = vector["recipientWrap"]
    record = {
        key: raw[key]
        for key in (
            "suite",
            "version",
            "workspaceId",
            "recipientId",
            "keyEpoch",
            "ephemeralPublicJwk",
            "salt",
            "sealedKey",
        )
    }
    return RecipientWorkspaceKeyWrap.from_dict(record)


def test_known_vector_pins_canonical_fingerprint_and_hkdf_context(
    vector: dict[str, Any], context: RecipientKeyContext
) -> None:
    assert account_agreement_public_key_fingerprint(vector["account"]["publicJwk"]) == vector["account"]["fingerprint"]
    assert recipient_wrap_hkdf_context(context) == vector["recipientWrap"]["hkdfContext"]


def test_known_vector_opens_both_independently_sealed_keys(
    vector: dict[str, Any], context: RecipientKeyContext, vector_wrap: RecipientWorkspaceKeyWrap
) -> None:
    account = vector["account"]
    private_key = unwrap_account_agreement_private_key(
        b64u_decode(account["masterKeyB64u"]), account["wrappedPrivateKey"]
    )
    assert export_account_agreement_private_key(private_key) == account["privateJwk"]
    assert open_workspace_key_for_recipient(private_key, vector_wrap, context) == b64u_decode(
        vector["recipientWrap"]["workspaceKeyB64u"]
    )


def test_generated_identity_jwks_and_wraps_round_trip(context: RecipientKeyContext) -> None:
    pair = generate_account_agreement_key_pair()
    public_jwk = export_account_agreement_public_key(pair.public_key)
    private_jwk = export_account_agreement_private_key(pair.private_key)
    assert import_account_agreement_public_key(public_jwk).public_numbers() == pair.public_key.public_numbers()
    imported_private = import_account_agreement_private_key(private_jwk)
    assert export_account_agreement_private_key(imported_private) == private_jwk

    master_key = bytes(range(32))
    wrapped_private = wrap_account_agreement_private_key(master_key, pair.private_key)
    unwrapped_private = unwrap_account_agreement_private_key(master_key, wrapped_private)
    workspace_key = bytes(range(0x20, 0x40))
    first = wrap_workspace_key_for_recipient(pair.public_key, workspace_key, context)
    second = wrap_workspace_key_for_recipient(pair.public_key, workspace_key, context)
    assert first.suite == RECIPIENT_WRAP_SUITE and first.version == 1
    assert first.ephemeral_public_jwk != second.ephemeral_public_jwk
    assert first.salt != second.salt and first.sealed_key != second.sealed_key
    assert open_workspace_key_for_recipient(unwrapped_private, first, context) == workspace_key


@pytest.mark.parametrize("field", ["workspace_id", "recipient_id", "key_epoch"])
def test_wrong_expected_context_fails_before_opening(
    field: str,
    vector: dict[str, Any],
    context: RecipientKeyContext,
    vector_wrap: RecipientWorkspaceKeyWrap,
) -> None:
    private_key = unwrap_account_agreement_private_key(
        b64u_decode(vector["account"]["masterKeyB64u"]), vector["account"]["wrappedPrivateKey"]
    )
    replacement = context.key_epoch + 1 if field == "key_epoch" else f"other-{field.replace('_', '-')}"
    with pytest.raises(ValueError, match="context does not match"):
        open_workspace_key_for_recipient(private_key, vector_wrap, replace(context, **{field: replacement}))


def test_wrong_recipient_private_key_fails_authentication(
    vector: dict[str, Any], context: RecipientKeyContext, vector_wrap: RecipientWorkspaceKeyWrap
) -> None:
    other = generate_account_agreement_key_pair()
    with pytest.raises(ValueError, match="unwrap failed"):
        open_workspace_key_for_recipient(other.private_key, vector_wrap, context)


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("suite", "other-suite", "suite"),
        ("version", 2, "version"),
        ("keyEpoch", -1, "nonnegative"),
        ("keyEpoch", 1.5, "nonnegative"),
        ("salt", "AAECAwQFBgcICQoLDA0ODw==", "canonical base64url"),
        ("sealedKey", "", "nonempty"),
    ],
)
def test_wrap_record_drift_fails_loud(
    field: str,
    value: Any,
    message: str,
    vector: dict[str, Any],
    vector_wrap: RecipientWorkspaceKeyWrap,
) -> None:
    raw = vector_wrap.to_dict()
    raw[field] = value
    with pytest.raises(ValueError, match=message):
        RecipientWorkspaceKeyWrap.from_dict(raw)


@pytest.mark.parametrize("mutation", ["unknown", "missing", "private-ephemeral"])
def test_wrap_record_requires_the_exact_public_shape(
    mutation: str, vector_wrap: RecipientWorkspaceKeyWrap
) -> None:
    raw = vector_wrap.to_dict()
    if mutation == "unknown":
        raw["extra"] = True
    elif mutation == "missing":
        del raw["salt"]
    else:
        raw["ephemeralPublicJwk"] = {**raw["ephemeralPublicJwk"], "d": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI"}
    with pytest.raises(ValueError):
        RecipientWorkspaceKeyWrap.from_dict(raw)


def test_tampered_recipient_ciphertext_fails_authentication(
    vector: dict[str, Any], context: RecipientKeyContext, vector_wrap: RecipientWorkspaceKeyWrap
) -> None:
    private_key = unwrap_account_agreement_private_key(
        b64u_decode(vector["account"]["masterKeyB64u"]), vector["account"]["wrappedPrivateKey"]
    )
    sealed = bytearray(b64u_decode(vector_wrap.sealed_key))
    sealed[-1] ^= 1
    tampered = replace(vector_wrap, sealed_key=b64u_encode(bytes(sealed)))
    with pytest.raises(ValueError, match="unwrap failed"):
        open_workspace_key_for_recipient(private_key, tampered, context)


def test_private_account_wrap_rejects_the_wrong_master_key(vector: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match="private-key unwrap failed"):
        unwrap_account_agreement_private_key(bytes(32), vector["account"]["wrappedPrivateKey"])
