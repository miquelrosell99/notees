"""The derived-citekey read path over the real store (``core/citekey_library``).

Mirrors the web engine suite (``apps/web/test/derived-citekey.test.tsx``)
scenario-for-scenario: under ``citekeyAuthority: "derived"`` an unpinned
citekey computes on READ (a metadata edit changes the key on the next read
with NO semantic writes), pinning preserves the override through metadata
edits, unpinning recomputes, the memo invalidates on every derivation-input
change and wiping it recomputes byte-identical output, the collision order
is the stable node-id tie-break, and the LEGACY authority (the default) is
byte-identical to before — the derived reads answer ``None`` and the stored
values rule.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

import pytest

from notees_gtk.core.citekey_library import (
    AUTHORS_PROPERTY_ID,
    CITEKEY_PROPERTY_ID,
    PUBLICATION_DATE_PROPERTY_ID,
    SOURCE_CLASS_ID,
    citekey_text_of,
    derived_citekey_for,
    derived_citekeys_for,
    read_citekey_authority,
    reset_derived_citekey_cache,
)
from notees_gtk.core.protocol.clock import Hlc
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import PROTOCOL_VERSION, RelayEnvelope
from notees_gtk.data.store import EffectiveProperty, LocalStore

WS = "ws-citekey"
ACTOR = "actor-1"
BASE_TS = datetime(2026, 1, 1, tzinfo=UTC)

SRC_A = "0192a000-0000-7000-8000-0000000000a1"
SRC_B = "0192a000-0000-7000-8000-0000000000a2"
YEAR_1843 = "00000000-0000-0000-00bb-184300000000"
CARRIER = "0192a000-0000-7000-8000-0000000000c1"


def uid(label: str) -> str:
    """Deterministic test UUID for an id label."""
    return str(uuid5(NAMESPACE_URL, f"notees-gtk/test/{label}"))


def make_env(
    op_type: str,
    payload: dict[str, Any],
    *,
    hlc: tuple[int, int],
    affected: tuple[str, ...] = (),
) -> RelayEnvelope:
    return RelayEnvelope(
        id=new_uuid7(),
        protocolVersion=PROTOCOL_VERSION,
        workspaceId=WS,
        actorId=ACTOR,
        deviceId="citekey-test-device",
        hlc=Hlc(physical=hlc[0], logical=hlc[1]),
        affectedNodeIds=list(affected),
        opType=op_type,
        payload=payload,
        timestamp=BASE_TS,
    )


@pytest.fixture
def store(tmp_path: Path) -> Iterator[LocalStore]:
    instance = LocalStore(tmp_path / "store.db")
    reset_derived_citekey_cache()
    yield instance
    instance.close()
    reset_derived_citekey_cache()


def _seed_source_family(store: LocalStore) -> None:
    """The source base class + the bibliographic schemas (global scope — the
    wiring reads authored rows, binding config is not under test)."""
    store.apply_remote(
        make_env(
            "class.create",
            {"classId": SOURCE_CLASS_ID, "contentAst": [{"type": "text", "text": "Source"}]},
            hlc=(1, 0),
            affected=(SOURCE_CLASS_ID,),
        )
    )
    store.apply_remote(
        make_env(
            "propertySchema.create",
            {"propertySchemaId": CITEKEY_PROPERTY_ID, "name": "Citekey", "type": "text"},
            hlc=(2, 0),
        )
    )
    store.apply_remote(
        make_env(
            "propertySchema.create",
            {"propertySchemaId": AUTHORS_PROPERTY_ID, "name": "Authors", "type": "text", "multi": True},
            hlc=(3, 0),
        )
    )
    store.apply_remote(
        make_env(
            "propertySchema.create",
            {"propertySchemaId": PUBLICATION_DATE_PROPERTY_ID, "name": "Publication date", "type": "datetime"},
            hlc=(4, 0),
        )
    )


def _seed_lovelace_source(store: LocalStore, node_id: str, *, hlc: int) -> None:
    """A source node with the Lovelace metadata (derives
    lovelace1843notesonthe)."""
    store.apply_remote(
        make_env(
            "object.create",
            {
                "objectId": node_id,
                "parentId": None,
                "classIds": [SOURCE_CLASS_ID],
                "contentAst": [{"type": "text", "text": "Notes on the Analytical Engine"}],
            },
            hlc=(hlc, 0),
            affected=(node_id,),
        )
    )
    if store.node(WS, YEAR_1843) is None:
        store.apply_remote(
            make_env(
                "object.create",
                {"objectId": YEAR_1843, "parentId": None, "contentAst": [{"type": "text", "text": "1843"}]},
                hlc=(hlc + 1, 0),
                affected=(YEAR_1843,),
            )
        )
    store.apply_remote(
        make_env(
            "property.set",
            {"objectId": node_id, "propertySchemaId": AUTHORS_PROPERTY_ID, "value": "Lovelace, Ada", "idx": 0},
            hlc=(hlc + 2, 0),
            affected=(node_id,),
        )
    )
    store.apply_remote(
        make_env(
            "property.set",
            {
                "objectId": node_id,
                "propertySchemaId": PUBLICATION_DATE_PROPERTY_ID,
                "value": {"nodeId": YEAR_1843},
                "idx": 0,
            },
            hlc=(hlc + 3, 0),
            affected=(node_id,),
        )
    )


def _enable_derived_authority(store: LocalStore, *, hlc: int, settings: dict[str, Any] | None = None) -> None:
    store.apply_remote(
        make_env(
            "workspace.feature.set",
            {
                "feature": "sources",
                "enabled": True,
                "settings": settings if settings is not None else {"citekeyAuthority": "derived"},
            },
            hlc=(hlc, 0),
        )
    )


def _set_citekey(
    store: LocalStore,
    node_id: str,
    value: Any,
    *,
    hlc: int,
    metadata: dict[str, Any] | None = None,
) -> None:
    payload: dict[str, Any] = {"objectId": node_id, "propertySchemaId": CITEKEY_PROPERTY_ID, "value": value, "idx": 0}
    if metadata is not None:
        payload["metadata"] = metadata
    store.apply_remote(make_env("property.set", payload, hlc=(hlc, 0), affected=(node_id,)))


def _authored_citekey_rows(store: LocalStore, node_id: str) -> list[EffectiveProperty]:
    return [
        row
        for row in store.get_effective_properties(node_id)
        if row.property_schema_id == CITEKEY_PROPERTY_ID and row.source == "authored"
    ]


def test_the_legacy_authority_default_answers_none_and_the_stored_values_rule(store: LocalStore) -> None:
    _seed_source_family(store)
    _seed_lovelace_source(store, SRC_A, hlc=10)
    _set_citekey(store, SRC_A, "storedkey", hlc=20)

    assert read_citekey_authority(store, WS) == "legacy"
    assert derived_citekeys_for(store, WS) is None
    assert derived_citekey_for(store, WS, SRC_A) is None
    rows = _authored_citekey_rows(store, SRC_A)
    assert [citekey_text_of(store, WS, row.value) for row in rows] == ["storedkey"]


def test_a_metadata_edit_changes_an_unpinned_citekey_on_the_next_read_with_no_semantic_writes(
    store: LocalStore,
) -> None:
    _seed_source_family(store)
    _enable_derived_authority(store, hlc=5)
    _seed_lovelace_source(store, SRC_A, hlc=10)

    derived = derived_citekeys_for(store, WS)
    assert derived is not None
    assert derived[SRC_A] == "lovelace1843notesonthe"
    # No authored citekey row exists — the key is computed, never written.
    assert _authored_citekey_rows(store, SRC_A) == []

    store.apply_remote(
        make_env(
            "object.update",
            {"objectId": SRC_A, "contentAst": [{"type": "text", "text": "The Difference Engine"}]},
            hlc=(30, 0),
            affected=(SRC_A,),
        )
    )
    after = derived_citekeys_for(store, WS)
    assert after is not None
    assert after[SRC_A] == "lovelace1843thedifferenceengine"
    assert _authored_citekey_rows(store, SRC_A) == []


def test_pinning_preserves_the_override_through_metadata_edits_unpinning_recomputes(store: LocalStore) -> None:
    _seed_source_family(store)
    _enable_derived_authority(store, hlc=5)
    _seed_lovelace_source(store, SRC_A, hlc=10)
    _set_citekey(store, SRC_A, "handpicked", hlc=20, metadata={"pinned": True})

    store.apply_remote(
        make_env(
            "object.update",
            {"objectId": SRC_A, "contentAst": [{"type": "text", "text": "A Retitled Work"}]},
            hlc=(30, 0),
            affected=(SRC_A,),
        )
    )
    assert derived_citekey_for(store, WS, SRC_A) == "handpicked"

    # Unpin (the explicit pinned:false write): the derivation takes over.
    _set_citekey(store, SRC_A, "handpicked", hlc=40, metadata={"pinned": False})
    assert derived_citekey_for(store, WS, SRC_A) == "lovelace1843aretitledwork"


def test_a_pinned_carrier_shaped_citekey_reserves_its_text(store: LocalStore) -> None:
    """The manual-edit storage shape (a node-backed carrier) participates in
    the pin reservation exactly like a scalar value."""
    _seed_source_family(store)
    _enable_derived_authority(store, hlc=5)
    _seed_lovelace_source(store, SRC_A, hlc=10)
    store.apply_remote(
        make_env(
            "object.create",
            {
                "objectId": CARRIER,
                "parentId": SRC_A,
                "contentAst": [{"type": "text", "text": "hand typed"}],
            },
            hlc=(20, 0),
            affected=(CARRIER,),
        )
    )
    _set_citekey(store, SRC_A, {"nodeId": CARRIER}, hlc=21, metadata={"pinned": True})

    derived = derived_citekeys_for(store, WS)
    assert derived is not None
    assert derived[SRC_A] == "hand typed"


def test_the_memo_invalidates_on_collision_set_changes_wiping_recomputes_identical_output(store: LocalStore) -> None:
    _seed_source_family(store)
    _enable_derived_authority(store, hlc=5)
    _seed_lovelace_source(store, SRC_A, hlc=10)

    initial = derived_citekeys_for(store, WS)
    assert initial is not None
    assert initial[SRC_A] == "lovelace1843notesonthe"
    # A memo hit: the same map instance while no input moved.
    assert derived_citekeys_for(store, WS) is initial

    # A colliding sibling joins: the node-id tie-break assigns the suffix
    # (SRC_A < SRC_B, so the FIRST source keeps the base).
    _seed_lovelace_source(store, SRC_B, hlc=20)
    grown = derived_citekeys_for(store, WS)
    assert grown is not None
    assert grown is not initial
    assert grown[SRC_A] == "lovelace1843notesonthe"
    assert grown[SRC_B] == "lovelace1843notesonthea"

    # Wiping the cache recomputes byte-identical output.
    reset_derived_citekey_cache()
    recomputed = derived_citekeys_for(store, WS)
    assert recomputed == grown


def test_the_settings_pattern_drives_the_derivation(store: LocalStore) -> None:
    _seed_source_family(store)
    _enable_derived_authority(
        store, hlc=5, settings={"citekeyAuthority": "derived", "citekeyPattern": "[auth:lower]"}
    )
    _seed_lovelace_source(store, SRC_A, hlc=10)

    assert derived_citekey_for(store, WS, SRC_A) == "lovelace"


def test_a_sources_row_without_the_authority_key_stays_legacy(store: LocalStore) -> None:
    _seed_source_family(store)
    _enable_derived_authority(store, hlc=5, settings={"citekeyPattern": "[auth:lower]"})
    _seed_lovelace_source(store, SRC_A, hlc=10)

    assert read_citekey_authority(store, WS) == "legacy"
    assert derived_citekeys_for(store, WS) is None
