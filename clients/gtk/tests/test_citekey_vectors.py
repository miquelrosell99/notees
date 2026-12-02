"""The shared citekey golden vectors, run against the GTK port.

``packages/domain/fixtures/sources/citekey-pattern.json`` +
``citekey-generate.json`` + ``citekey-derive.json`` (SCHEMA.md "Sources —
shared parity contracts" and "Citations — citekey authority") are the single
language-independent source the TypeScript reference suite
(``packages/domain/test/sources-golden.test.ts``) and this suite both
consume: the pattern compile + render, the generation + collision suffixing,
and the derived-citekey authority's read contract (pinned reservation first,
then node-id-order collision assignment). The ported citation-entry reads
(``publicationYear`` / ``citationEntryFromRows`` /
``agentCitationNameFromRows``) pin against ``source-display.json``'s year +
entry vectors (the venue vectors need the source class-bindings manifest the
GTK client does not carry — not ported).

The files are read from the monorepo checkout (the GTK client lives in-tree;
CI checks the whole repo out) — never vendored, so drift is impossible by
construction.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from notees_gtk.core.citekey import (
    CitekeyEntry,
    compile_citekey_pattern,
    generate_citekey,
)
from notees_gtk.core.citekey_derive import (
    DerivedCitekeyNode,
    derive_library_citekeys,
    derived_citekey_fingerprint,
)
from notees_gtk.core.citekey_library import (
    AUTHORS_PROPERTY_ID,
    FAMILY_NAME_PROPERTY_ID,
    GIVEN_NAME_PROPERTY_ID,
    LINKED_AUTHORS_PROPERTY_ID,
    PUBLICATION_DATE_PROPERTY_ID,
    CitationRow,
    agent_citation_name_from_rows,
    citation_entry_from_rows,
    publication_year,
)

VECTORS_DIR = Path(__file__).resolve().parents[3] / "packages" / "domain" / "fixtures" / "sources"


def _vectors(name: str) -> dict[str, Any]:
    return json.loads((VECTORS_DIR / name).read_text(encoding="utf-8"))


def _entry(raw: dict[str, Any]) -> CitekeyEntry:
    return CitekeyEntry(authors=tuple(raw["authors"]), year=raw["year"], title=raw["title"])


# --- citekey-pattern.json -----------------------------------------------------


def test_citekey_pattern_vectors() -> None:
    for vector in _vectors("citekey-pattern.json")["vectors"]:
        compiled = compile_citekey_pattern(vector["pattern"])
        expect = vector["expect"]
        if expect["ok"]:
            assert compiled.ok, f"{vector['name']}: expected compile, got: {compiled.error}"
            assert compiled.render is not None
            assert compiled.render(_entry(vector["entry"])) == expect["rendered"], vector["name"]
        else:
            assert not compiled.ok, f"{vector['name']}: expected the compile to fail"
            assert compiled.error is not None and expect["errorContains"] in compiled.error, vector["name"]


# --- citekey-generate.json ----------------------------------------------------


def test_citekey_generate_vectors() -> None:
    for vector in _vectors("citekey-generate.json")["vectors"]:
        generated = generate_citekey(vector["pattern"], _entry(vector["entry"]), vector["existing"])
        assert generated == vector["expect"], vector["name"]


# --- citekey-derive.json ------------------------------------------------------


def _derive_node(raw: dict[str, Any]) -> DerivedCitekeyNode:
    return DerivedCitekeyNode(
        node_id=raw["nodeId"],
        entry=_entry(raw["entry"]),
        pinned_key=raw.get("pinnedKey"),
    )


def test_citekey_derive_vectors() -> None:
    for vector in _vectors("citekey-derive.json")["vectors"]:
        nodes = [_derive_node(raw) for raw in vector["nodes"]]
        derived = derive_library_citekeys(vector["pattern"], nodes)
        assert derived == vector["expect"], vector["name"]
        # Determinism: any input order derives the identical map.
        shuffled = derive_library_citekeys(vector["pattern"], list(reversed(nodes)))
        assert shuffled == vector["expect"], vector["name"]


def test_the_fingerprint_covers_every_derivation_input() -> None:
    """The cache-invalidation contract (mirrors the TS reference suite)."""
    base = [
        DerivedCitekeyNode(node_id="a", entry=CitekeyEntry(authors=("Lovelace, Ada",), year=1843, title="Notes")),
        DerivedCitekeyNode(
            node_id="b", entry=CitekeyEntry(authors=("Curie, Marie",), year=1903, title="Radium"), pinned_key="curie"
        ),
    ]
    fingerprint = derived_citekey_fingerprint(None, base)
    # Input order never changes the fingerprint.
    assert derived_citekey_fingerprint(None, list(reversed(base))) == fingerprint
    # The pattern is an input.
    assert derived_citekey_fingerprint("[auth]", base) != fingerprint
    # A metadata edit is an input.
    edited = [
        DerivedCitekeyNode(node_id="a", entry=CitekeyEntry(authors=("Lovelace, Ada",), year=1844, title="Notes")),
        base[1],
    ]
    assert derived_citekey_fingerprint(None, edited) != fingerprint
    # A pin flip is an input.
    unpinned = [base[0], DerivedCitekeyNode(node_id="b", entry=base[1].entry, pinned_key=None)]
    assert derived_citekey_fingerprint(None, unpinned) != fingerprint
    # A member joining/leaving (the collision set) is an input.
    assert derived_citekey_fingerprint(None, [base[0]]) != fingerprint
    joined = [
        *base,
        DerivedCitekeyNode(node_id="c", entry=CitekeyEntry(authors=(), year=None, title="")),
    ]
    assert derived_citekey_fingerprint(None, joined) != fingerprint


def test_wiping_the_cache_and_recomputing_yields_identical_output() -> None:
    nodes = [
        DerivedCitekeyNode(node_id="a", entry=CitekeyEntry(authors=("Lovelace, Ada",), year=1843, title="Notes")),
        DerivedCitekeyNode(node_id="b", entry=CitekeyEntry(authors=("Lovelace, Ada",), year=1843, title="Notes")),
    ]
    first = derive_library_citekeys(None, nodes)
    recomputed = derive_library_citekeys(None, nodes)
    assert recomputed == first


# --- source-display.json (the ported citation-entry reads) ---------------------

_SCHEMA_IDS = {
    "authors": AUTHORS_PROPERTY_ID,
    "linkedAuthors": LINKED_AUTHORS_PROPERTY_ID,
    "publicationDate": PUBLICATION_DATE_PROPERTY_ID,
    "givenName": GIVEN_NAME_PROPERTY_ID,
    "familyName": FAMILY_NAME_PROPERTY_ID,
}


def _display_rows(rows: list[dict[str, Any]]) -> list[CitationRow]:
    return [CitationRow(schema_id=_SCHEMA_IDS[row["schema"]], value=row["value"]) for row in rows]


def test_publication_year_vectors() -> None:
    for vector in _vectors("source-display.json")["yearVectors"]:
        assert publication_year(vector["value"]) == vector["expect"], vector["name"]


def test_citation_entry_vectors() -> None:
    for vector in _vectors("source-display.json")["entryVectors"]:
        agents = vector["agents"]

        def agent_name(agent_id: str, agents: dict[str, Any] = agents) -> str | None:
            agent = agents.get(agent_id)
            if agent is None:
                return None
            name = agent_citation_name_from_rows(_display_rows(agent["rows"]))
            return agent["title"] if name is None else name

        entry = citation_entry_from_rows(
            _display_rows(vector["rows"]),
            agent_name=agent_name,
            title=vector["title"],
        )
        expect = vector["expect"]
        assert list(entry.authors) == expect["authors"], vector["name"]
        assert entry.year == expect["year"], vector["name"]
        assert entry.title == expect["title"], vector["name"]
