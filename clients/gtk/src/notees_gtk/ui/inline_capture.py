"""Headless inline capture triggers and token producers."""

from __future__ import annotations

from dataclasses import dataclass

from notees_gtk.core.protocol.dates import parse_date_node_id
from notees_gtk.core.protocol.ids import new_uuid7

__all__ = ["CaptureTrigger", "class_link_token", "mention_token", "typed_capture"]

_SIGILS = {"@": "mention", "#": "tag", "+": "class"}


@dataclass(frozen=True)
class CaptureTrigger:
    """One typed capture's kind and sigil offset."""

    kind: str
    start: int


def typed_capture(text: str, caret: int, node_id: str) -> CaptureTrigger | None:
    """Return the sigil immediately before the caret when it starts a capture."""
    if caret <= 0 or caret > len(text):
        return None
    sigil = text[caret - 1]
    kind = _SIGILS.get(sigil)
    if kind is None:
        return None
    start = caret - 1
    if start > 0 and (text[start - 1].isalnum() or text[start - 1] == "_"):
        return None
    if kind == "class" and parse_date_node_id(node_id) is not None:
        return None
    return CaptureTrigger(kind=kind, start=start)


def mention_token(node_id: str) -> dict[str, str]:
    """Create a bare mention whose label resolves live in every projection."""
    return {"type": "mention", "targetNodeId": node_id, "linkId": new_uuid7()}


def class_link_token(class_id: str) -> dict[str, str]:
    """Create an inline class reference; membership is a separate write."""
    return {"type": "class_link", "classId": class_id}
