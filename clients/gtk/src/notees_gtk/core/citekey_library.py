"""The derived-citekey read path — the GTK twin of the web engine
(``apps/web/src/features/sources/derivedCitekey.ts``), gated on the SAME
``citekeyAuthority`` settings flag (SCHEMA.md "Citations — citekey
authority").

Under ``citekeyAuthority: "derived"`` (the migration script owns the flip)
an UNPINNED citekey computes on READ from the node's current metadata — never
a semantic write; a PINNED citekey keeps its authored value (the reserved
``pinned: true`` per-value metadata) and reserves its spelling against the
library's derivations. Under the default ``"legacy"`` authority every read
here answers ``None`` and the stored values keep their authority — the
legacy behavior is byte-identical to before this module existed.

The derivation itself is :mod:`notees_gtk.core.citekey_derive` (the shared,
replica-independent contract — node-id-order collision assignment; the
golden vectors at ``packages/domain/fixtures/sources/citekey-derive.json``
pin it). This module adapts the store reads to the derivation inputs — the
dual-track citation entry (a port of ``citationEntryFromRows`` /
``publicationYear`` / ``agentCitationNameFromRows`` in the monorepo's
``packages/domain/src/source-display.ts``) and the carrier-aware citekey
text — and memoizes the library map under the domain's
``derivedCitekeyFingerprint`` (the key covers the COMPLETE derivation
inputs, so any metadata edit, pin flip, pattern change, or membership change
invalidates; wiping the cache recomputes byte-identical output —
:func:`reset_derived_citekey_cache` is the test seam proving it).

GTK ships no citekey display surface yet: the read path lands engine-first
(the displayTemplate consumption is pending the same way), so a surface that
needs a source's citekey calls :func:`derived_citekey_for` and falls back to
the stored value on ``None``.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from notees_gtk.core.citekey import CitekeyEntry
from notees_gtk.core.citekey_derive import (
    DerivedCitekeyNode,
    derive_library_citekeys,
    derived_citekey_fingerprint,
)
from notees_gtk.core.protocol.content import derive_display_name, parse_content_ast
from notees_gtk.core.protocol.features import system_class_uuid

if TYPE_CHECKING:
    from notees_gtk.data.store import EffectiveProperty, LocalStore, NodeRow

__all__ = [
    "AUTHORS_PROPERTY_ID",
    "CITEKEY_PINNED_METADATA_KEY",
    "CITEKEY_PROPERTY_ID",
    "FAMILY_NAME_PROPERTY_ID",
    "GIVEN_NAME_PROPERTY_ID",
    "LINKED_AUTHORS_PROPERTY_ID",
    "PUBLICATION_DATE_PROPERTY_ID",
    "SOURCE_CLASS_ID",
    "CitationRow",
    "agent_citation_name_from_rows",
    "chain_year_of",
    "citation_entry_from_rows",
    "citekey_authority_of",
    "citekey_is_pinned",
    "citekey_text_of",
    "derived_citekey_for",
    "derived_citekeys_for",
    "publication_year",
    "read_citekey_authority",
    "reset_derived_citekey_cache",
    "source_node_refs",
    "source_text_literals",
]

#: The source-family schema ids the citation entry reads (the fixed seed
#: UUIDs — seeds.ts ``SYSTEM_PROPERTY_UUIDS``; read constants, the GTK
#: client authors no seed envelopes).
AUTHORS_PROPERTY_ID = "00000000-0000-0000-0000-000000000012"
PUBLICATION_DATE_PROPERTY_ID = "00000000-0000-0000-0000-000000000015"
GIVEN_NAME_PROPERTY_ID = "00000000-0000-0000-0000-000000000021"
FAMILY_NAME_PROPERTY_ID = "00000000-0000-0000-0000-000000000022"
CITEKEY_PROPERTY_ID = "00000000-0000-0000-0000-000000000023"
LINKED_AUTHORS_PROPERTY_ID = "00000000-0000-0000-0006-000000000001"

#: The reserved per-value metadata key marking a citekey pinned.
CITEKEY_PINNED_METADATA_KEY = "pinned"

#: The source family base — the library membership the derivation sweeps
#: (extends-aware through the class_hierarchy closure).
SOURCE_CLASS_ID = system_class_uuid("source")


@dataclass(frozen=True)
class CitationRow:
    """The minimal effective-property row the citation reads consume (the
    domain's ``SourceDisplayRow`` plus the authored/source tag and the
    per-value metadata the pin read needs)."""

    schema_id: str
    value: Any
    source: str | None = None
    metadata: dict[str, Any] | None = None


def _row_of(effective: EffectiveProperty) -> CitationRow:
    return CitationRow(
        schema_id=effective.property_schema_id,
        value=effective.value,
        source=effective.source,
        metadata=effective.metadata,
    )


def source_text_literals(rows: Sequence[CitationRow], schema_id: str) -> list[str]:
    """Every non-empty string the rows carry for the schema, in row order."""
    return [
        row.value
        for row in rows
        if row.schema_id == schema_id and isinstance(row.value, str) and row.value.strip()
    ]


def source_node_refs(rows: Sequence[CitationRow], schema_id: str) -> list[str]:
    """Every ``{nodeId}`` ref the rows carry for the schema, in row order."""
    refs: list[str] = []
    for row in rows:
        if row.schema_id != schema_id:
            continue
        value = row.value
        if isinstance(value, dict) and isinstance(value.get("nodeId"), str):
            refs.append(value["nodeId"])
    return refs


#: The chain year straight off a date-node id's FIXED payload layout
#: (00bb-YYYY… / 00aa-YYYYMM… / 00dd-YYYYMMDD… — dates.ts, never
#: regenerated). Reads ANY content-addressed year, pre-1900 included.
_CHAIN_ID_PREFIX = re.compile(r"^00000000-0000-0000-00(?:bb|aa|dd)-(\d{4})")
_FIRST_YEAR_RUN = re.compile(r"(\d{4})")


def chain_year_of(node_id: str) -> int | None:
    """The chain year off a date-node id, or ``None`` when the id is not a
    chain node."""
    match = _CHAIN_ID_PREFIX.match(node_id)
    return int(match.group(1)) if match is not None else None


def publication_year(value: Any) -> int | None:
    """The publicationDate year: the year-node ref's chain year — a point's
    nodeId, a range's start, a plain string's first 4-digit run, a legacy
    bare date-uuid's payload."""
    if isinstance(value, str):
        from_id = chain_year_of(value)
        if from_id is not None:
            return from_id
        match = _FIRST_YEAR_RUN.search(value)
        if match is None:
            return None
        year = int(match.group(1))
        return year if year >= 1000 else None
    if isinstance(value, dict):
        point = value.get("nodeId")
        if isinstance(point, str):
            return chain_year_of(point)
        start = value.get("start")
        if isinstance(start, dict) and isinstance(start.get("nodeId"), str):
            return chain_year_of(start["nodeId"])
    return None


def agent_citation_name_from_rows(rows: Sequence[CitationRow]) -> str | None:
    """An agent's citation name from its effective rows: "Family, Given"
    from the givenName/familyName property rows, either half optional.
    ``None`` when neither row carries a value — the caller falls back to the
    agent's display title (it owns the title read)."""
    family: str | None = None
    given: str | None = None
    for row in rows:
        if row.source is not None and row.source != "authored":
            continue
        if not isinstance(row.value, str):
            continue
        if row.schema_id == FAMILY_NAME_PROPERTY_ID:
            family = row.value
        if row.schema_id == GIVEN_NAME_PROPERTY_ID:
            given = row.value
    parts = [part.strip() for part in (family, given) if part is not None and part.strip()]
    if parts:
        return ", ".join(parts)
    return None


def citation_entry_from_rows(
    rows: Sequence[CitationRow],
    *,
    agent_name: Callable[[str], str | None],
    title: str,
) -> CitekeyEntry:
    """The DUAL-TRACK citation entry for one node over its effective rows:
    authors text literals first; when none resolve, the linkedAuthors agent
    derivation through the caller's ``agent_name``; the year from the first
    publicationDate row with an extractable year; the title passes through.
    Neither track writes the other — the read only derives."""
    author_literals = source_text_literals(rows, AUTHORS_PROPERTY_ID)
    authors = (
        author_literals
        if author_literals
        else [
            name
            for name in (agent_name(ref) for ref in source_node_refs(rows, LINKED_AUTHORS_PROPERTY_ID))
            if name is not None and len(name) > 0
        ]
    )
    year: int | None = None
    for row in rows:
        if row.schema_id != PUBLICATION_DATE_PROPERTY_ID:
            continue
        extracted = publication_year(row.value)
        if extracted is not None:
            year = extracted
            break
    return CitekeyEntry(authors=tuple(authors), year=year, title=title)


def citekey_is_pinned(rows: Sequence[CitationRow]) -> bool:
    """True when ANY effective citekey row's authored metadata pins it. Only
    ``True`` pins — an explicit ``False`` (the unpin write) or absent
    metadata reads unpinned."""
    return any(
        row.schema_id == CITEKEY_PROPERTY_ID and row.metadata is not None and row.metadata.get(CITEKEY_PINNED_METADATA_KEY) is True
        for row in rows
    )


def citekey_text_of(store: LocalStore, workspace_id: str, value: Any) -> str:
    """The citekey's current text in EITHER storage shape ("" when absent,
    dead, or whitespace-only): the scalar string, or the node-backed carrier
    a manual panel edit mints (its content plaintext; a dead ref reads "")."""
    if isinstance(value, dict) and isinstance(value.get("nodeId"), str):
        node = store.node(workspace_id, value["nodeId"])
        if node is None or not node.is_active:
            return ""
        return node.content_plain.strip()
    if isinstance(value, str):
        return value.strip()
    return ""


def citekey_authority_of(settings: Mapping[str, Any] | None) -> str:
    """The citekey authority off the sources feature settings record:
    ``"derived"`` only on the explicit key, ``"legacy"`` (the default) for
    an absent row, an absent key, or any other value."""
    if settings is not None and settings.get("citekeyAuthority") == "derived":
        return "derived"
    return "legacy"


def _sources_settings(store: LocalStore, workspace_id: str) -> Mapping[str, Any] | None:
    for feature, _enabled, _physical, _logical, _actor, settings in store.feature_rows(workspace_id):
        if feature == "sources":
            return settings
    return None


def read_citekey_authority(store: LocalStore, workspace_id: str) -> str:
    """The workspace's citekey authority (the sources feature row's
    ``citekeyAuthority`` settings key; absent = ``"legacy"``)."""
    return citekey_authority_of(_sources_settings(store, workspace_id))


def _title_of(row: NodeRow) -> str:
    """The node's display title for the citation entry (title-is-content;
    the content plaintext rides the applier-derived excerpt, the AST walk
    the fallback — the sidebar's read, WITHOUT the "Untitled" label: a
    title-less source renders an empty title token, never prose)."""
    if row.content_plain:
        return derive_display_name([{"type": "text", "text": row.content_plain}], row.class_ids)
    return derive_display_name(parse_content_ast(row.content), row.class_ids)


def _agent_citation_name(store: LocalStore, workspace_id: str, agent_id: str) -> str | None:
    """An agent's citation name: the "Family, Given" derivation over its
    effective rows, the display title as the fallback (the web
    ``sourceAgentCitationName`` read contract)."""
    rows = [_row_of(row) for row in store.get_effective_properties(agent_id)]
    name = agent_citation_name_from_rows(rows)
    if name is not None:
        return name
    node = store.node(workspace_id, agent_id)
    if node is None:
        return None
    return _title_of(node)


def _derivation_node_of(store: LocalStore, workspace_id: str, member: NodeRow) -> DerivedCitekeyNode:
    """One library member's derivation input, read off the store."""
    rows = [_row_of(row) for row in store.get_effective_properties(member.id)]
    entry = citation_entry_from_rows(
        rows,
        agent_name=lambda agent_id: _agent_citation_name(store, workspace_id, agent_id),
        title=_title_of(member),
    )
    citekey_rows = [row for row in rows if row.schema_id == CITEKEY_PROPERTY_ID]
    stored_text: str | None = None
    for row in citekey_rows:
        text = citekey_text_of(store, workspace_id, row.value)
        if text != "":
            stored_text = text
            break
    pinned_key = stored_text if stored_text is not None and citekey_is_pinned(citekey_rows) else None
    return DerivedCitekeyNode(node_id=member.id, entry=entry, pinned_key=pinned_key)


# The single-slot memo: the fingerprint covers every derivation input, so a
# hit is always valid and a miss always recomputes (wiping = recomputing).
_memo: tuple[str, dict[str, str]] | None = None


def reset_derived_citekey_cache() -> None:
    """The test seam: drop the memo (the next read recomputes — identical
    output)."""
    global _memo
    _memo = None


def derived_citekeys_for(store: LocalStore, workspace_id: str) -> dict[str, str] | None:
    """The library's derived citekeys, or ``None`` under the legacy
    authority (the caller falls back to the stored-value reads). Pinned
    nodes carry their authored value in the map; unpinned nodes carry the
    derivation ("" when nothing renders)."""
    global _memo
    settings = _sources_settings(store, workspace_id)
    if citekey_authority_of(settings) != "derived":
        return None
    pattern_raw = settings.get("citekeyPattern") if settings is not None else None
    pattern = pattern_raw if isinstance(pattern_raw, str) else None
    nodes = [
        _derivation_node_of(store, workspace_id, member)
        for member in store.class_members(workspace_id, SOURCE_CLASS_ID)
        if not member.is_class
    ]
    fingerprint = derived_citekey_fingerprint(pattern, nodes)
    if _memo is not None and _memo[0] == fingerprint:
        return _memo[1]
    derived = derive_library_citekeys(pattern, nodes)
    _memo = (fingerprint, derived)
    return derived


def derived_citekey_for(store: LocalStore, workspace_id: str, node_id: str) -> str | None:
    """The derived value for ONE node, or ``None`` when the read should fall
    back to the stored value (legacy authority, or the node is not a library
    member). A derived "" is a real answer (no key renders) — callers must
    distinguish it from ``None``."""
    derived = derived_citekeys_for(store, workspace_id)
    if derived is None:
        return None
    return derived.get(node_id)
