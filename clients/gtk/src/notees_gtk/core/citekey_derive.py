"""Derived citekeys — the cutover authority model, a 1:1 port of the
monorepo's ``packages/domain/src/citekey-derive.ts`` (SCHEMA.md "Citations —
citekey authority"; the golden vectors at
``packages/domain/fixtures/sources/citekey-derive.json`` pin this suite and
the TypeScript reference suite to the same bytes).

An UNPINNED citekey is COMPUTED ON READ from the node's current metadata
(the dual-track entry), the workspace pattern, and the library's collision
order; a PINNED citekey is the authored override (the reserved
``pinned: true`` per-value metadata) and reserves its key verbatim. Neither
track writes the other: derivation never becomes a semantic write.

The collision order is the DERIVED-MODE tie-break: nodes are processed in
NODE-ID ORDER (stable, replica-independent — every client derives the same
assignment from the same log), pinned keys reserving theirs first. This
deliberately replaces the legacy sequential assignment (the stored value's
insertion order) — the cutover contract, recorded in the golden vectors.

The cache contract: a derived value may be memoized ONLY under a key
covering the COMPLETE derivation inputs — :func:`derived_citekey_fingerprint`
is that key (pattern + every node's id, pin state, and entry). Wiping the
cache and recomputing yields identical output by construction.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass

from notees_gtk.core.citekey import (
    DEFAULT_CITEKEY_PATTERN,
    CitekeyEntry,
    citekey_collision_suffix,
    render_citekey_pattern,
)

__all__ = [
    "DerivedCitekeyNode",
    "derive_library_citekeys",
    "derived_citekey_fingerprint",
]


@dataclass(frozen=True)
class DerivedCitekeyNode:
    """One library member's derivation input.

    ``pinned_key`` is the pinned override (the authored value, verbatim);
    ``None`` = unpinned.
    """

    node_id: str
    entry: CitekeyEntry
    pinned_key: str | None = None


def derive_library_citekeys(
    pattern: str | None,
    nodes: Sequence[DerivedCitekeyNode],
) -> dict[str, str]:
    """Derive the whole library's citekeys: pinned nodes keep their authored
    key (and reserve it case-insensitively); unpinned nodes render the
    pattern from their entry (absent/uncompilable pattern → the workspace
    default; a valid empty render stays empty) and take the first free
    a/b/c… suffix against the pinned keys plus the already-assigned derived
    keys, processing in node-id order. Deterministic: the same inputs yield
    the same map in any input order.
    """
    sorted_nodes = sorted(nodes, key=lambda node: node.node_id)
    out: dict[str, str] = {}
    taken: set[str] = set()
    # Pinned overrides reserve their keys first — an authored key always
    # wins its spelling, whatever the node-id order.
    for node in sorted_nodes:
        pinned = node.pinned_key
        if pinned is None or pinned.strip() == "":
            continue
        out[node.node_id] = pinned
        taken.add(pinned.strip().lower())
    for node in sorted_nodes:
        if node.node_id in out:
            continue
        stored = render_citekey_pattern(pattern, node.entry) if pattern is not None else None
        base = stored if stored is not None else (render_citekey_pattern(DEFAULT_CITEKEY_PATTERN, node.entry) or "")
        if base == "":
            out[node.node_id] = ""
            continue
        if base.lower() not in taken:
            out[node.node_id] = base
            taken.add(base.lower())
            continue
        index = 0
        while True:
            candidate = f"{base}{citekey_collision_suffix(index)}"
            if candidate.lower() not in taken:
                out[node.node_id] = candidate
                taken.add(candidate.lower())
                break
            index += 1
    return out


def derived_citekey_fingerprint(
    pattern: str | None,
    nodes: Sequence[DerivedCitekeyNode],
) -> str:
    """The cache key covering the COMPLETE derivation inputs: the pattern
    plus every node's id, pin state, and entry, sorted by node id. Two input
    sets with the same fingerprint derive the same map; ANY input change (a
    metadata edit, a pin flip, a pattern change, a member joining or leaving
    — the collision-set changes) changes the fingerprint. The serialization
    is the TS ``JSON.stringify`` shape (compact, non-ASCII raw) so the
    fingerprint is byte-identical across clients.
    """
    sorted_nodes = sorted(nodes, key=lambda node: node.node_id)
    return json.dumps(
        [
            pattern,
            [
                [node.node_id, node.pinned_key, list(node.entry.authors), node.entry.year, node.entry.title]
                for node in sorted_nodes
            ],
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )
