"""Class displayTemplate title resolution for GTK reference chrome."""

from __future__ import annotations

import re
from collections.abc import Callable

from notees_gtk.core.protocol.dates import parse_date_node_id
from notees_gtk.data.store import EffectiveProperty, LocalStore, NodeRow
from notees_gtk.ui.context_model import format_property_value

__all__ = ["templated_title_of"]

_PLACEHOLDER = re.compile(r"\{\{([^{}]*)\}\}")
_ACTIVE: set[str] = set()


def templated_title_of(row: NodeRow, store: LocalStore, title_of: Callable[[str], str | None]) -> str | None:
    """Resolve a node's first effective class template, or decline it."""
    if row.is_class or parse_date_node_id(row.id) is not None:
        return None
    template = next(
        (
            resolved
            for class_id in row.class_ids
            if (resolved := store.resolve_effective_display_template(class_id)) is not None
        ),
        None,
    )
    if template is None or row.id in _ACTIVE:
        return None
    _ACTIVE.add(row.id)
    try:
        properties = store.get_effective_properties(row.id)
        by_name: dict[str, EffectiveProperty] = {}
        for prop in properties:
            if prop.schema is None:
                continue
            by_name.setdefault(prop.schema.name.casefold(), prop)
        schemas = store.property_schema_summaries(row.workspace_id)
        option_labels = {schema.id: dict(schema.options) for schema in schemas}
        wire_keys = {schema.id: _wire_alias(schema.name) for schema in schemas if schema.id.startswith("00000000-")}
        for prop in properties:
            if prop.schema is not None and prop.schema.id in wire_keys:
                by_name.setdefault(wire_keys[prop.schema.id].casefold(), prop)

        def replace(match: re.Match[str]) -> str:
            key = match.group(1).strip().casefold()
            prop = by_name.get(key)
            if prop is None:
                return ""
            return format_property_value(prop, resolve_name=title_of, option_labels=option_labels)

        text = _PLACEHOLDER.sub(replace, template)
        return text if text.strip() and re.search(r"\w", text) else None
    finally:
        _ACTIVE.discard(row.id)


def _wire_alias(display_name: str) -> str:
    words = display_name.split()
    if not words:
        return ""
    if len(words) == 1:
        return display_name.casefold()
    return words[0].casefold() + "".join(word[:1].upper() + word[1:] for word in words[1:])
