"""Headless command-palette ranking and result records."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

__all__ = ["PaletteCommand", "PaletteNode", "PaletteResult", "rank_palette_results"]


@dataclass(frozen=True)
class PaletteCommand:
    """One executable command and its search keywords."""

    id: str
    label: str
    keywords: str = ""


@dataclass(frozen=True)
class PaletteNode:
    """One navigable node result."""

    id: str
    label: str


@dataclass(frozen=True)
class PaletteResult:
    """One ranked command or node row."""

    kind: str
    id: str
    label: str
    detail: str


def _score(query: str, label: str, keywords: str) -> int | None:
    if not query:
        return 1
    folded = label.casefold()
    if folded == query:
        return 1000
    if folded.startswith(query):
        return 800 - min(len(label), 200)
    if query in folded:
        return 600 - min(len(label), 200)
    if query in keywords.casefold():
        return 400 - min(len(keywords), 200)
    return None


def rank_palette_results(
    commands: Sequence[PaletteCommand],
    nodes: Sequence[PaletteNode],
    query: str,
    *,
    limit: int = 40,
) -> tuple[PaletteResult, ...]:
    """Rank commands above node matches, then by specificity and label."""
    folded_query = query.strip().casefold()
    scored: list[tuple[int, int, str, PaletteResult]] = []
    for command in commands:
        score = _score(folded_query, command.label, command.keywords)
        if score is not None:
            scored.append((0, -score, command.label.casefold(), PaletteResult("command", command.id, command.label, "Command")))
    for node in nodes:
        score = _score(folded_query, node.label, "")
        if score is not None:
            scored.append((1, -score, node.label.casefold(), PaletteResult("node", node.id, node.label, "Open node")))
    scored.sort(key=lambda item: item[:3])
    return tuple(item[3] for item in scored[:limit])
