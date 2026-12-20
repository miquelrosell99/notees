"""Integration pins for class definitions and lazy page-section reads."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import new_envelope
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.display_template import templated_title_of

WS = "019c0000-0000-7000-8000-000000000001"
CLASS = "019c0000-0000-7000-8000-000000000002"
SCHEMA = "019c0000-0000-7000-8000-000000000003"
SOURCE = "019c0000-0000-7000-8000-000000000004"
TARGET = "019c0000-0000-7000-8000-000000000005"
UNLINKED = "019c0000-0000-7000-8000-000000000006"
LINKED = "019c0000-0000-7000-8000-000000000007"


def apply(store: LocalStore, op_type: str, payload: dict[str, object]) -> None:
    affected = tuple(str(value) for key, value in payload.items() if key in {"objectId", "classId"} and value)
    store.apply_remote(
        new_envelope(
            workspace_id=WS,
            actor_id="actor",
            device_id="device",
            op_type=op_type,
            payload=payload,
            clock=Clock("device"),
            affected_node_ids=affected,
        )
    )


def test_class_template_bindings_and_page_section_reads(tmp_path: Path) -> None:
    store = LocalStore(tmp_path / "store.db")
    apply(store, "class.create", {"classId": CLASS, "displayTemplate": "@{{citekey}}", "contentAst": [{"type": "text", "text": "Source"}]})
    apply(store, "propertySchema.create", {"propertySchemaId": SCHEMA, "name": "Citekey", "type": "text", "multi": False})
    apply(store, "class.property.set", {"classId": CLASS, "propertySchemaId": SCHEMA, "pinned": True, "showInNodeRows": True})
    binding = store.class_property_bindings(CLASS)[0]
    assert binding.pinned is True
    assert binding.show_in_node_rows is True

    apply(store, "object.create", {"objectId": SOURCE, "parentId": None, "classIds": [CLASS], "contentAst": [{"type": "text", "text": "Fallback"}]})
    apply(store, "property.set", {"objectId": SOURCE, "propertySchemaId": SCHEMA, "idx": 0, "value": "doe2026"})
    row = store.node(WS, SOURCE)
    assert row is not None
    assert templated_title_of(row, store, lambda target: store.node(WS, target).content_plain if store.node(WS, target) else None) == "@doe2026"

    apply(store, "object.create", {"objectId": TARGET, "parentId": None, "contentAst": [{"type": "text", "text": "Weekly product review"}]})
    apply(store, "class.update", {"classId": CLASS, "displayTemplate": None})
    apply(
        store,
        "object.create",
        {
            "objectId": UNLINKED,
            "parentId": None,
            "contentAst": [{"type": "text", "text": "Weekly product review should be linked"}],
        },
    )
    assert store.unlinked_mentions(WS, TARGET, "Weekly product review")[0].id == UNLINKED
    apply(
        store,
        "object.create",
        {
            "objectId": LINKED,
            "parentId": TARGET,
            "isEmbedded": True,
            "contentAst": [{"type": "mention", "targetNodeId": TARGET, "customLabel": "Weekly product review"}],
        },
    )
    assert store.unlinked_mentions(WS, TARGET, "Weekly product review")[0].id == UNLINKED
    assert store.backlinks(WS, TARGET)[0].id == LINKED
    activity = store.node_activity(WS, TARGET)
    assert activity["created_at"]
    assert activity["updated_at"]


def test_page_sections_track_widgets_for_view_stack_removal() -> None:
    """Changing nodes must remove section widgets rather than their ViewStackPage wrappers."""
    pytest.importorskip("gi")
    from notees_gtk.ui.page_sections import PageSections

    removed: list[object] = []
    stack = SimpleNamespace(
        add_titled=lambda child, _name, _title: SimpleNamespace(child=child),
        remove=removed.append,
    )
    sections = SimpleNamespace(_stack=stack, _pages=[], _page_ids=[], _page_titles=SimpleNamespace(append=lambda _title: None))
    child = object()

    PageSections._add_page(sections, "comments", "Comments", child)
    for page in sections._pages:
        stack.remove(page)

    assert removed == [child]


def test_expander_sections_are_listbox_children() -> None:
    """Hosted expanders need their required ListBox parent to avoid invalid sizing and warnings."""
    gi = pytest.importorskip("gi")
    gi.require_version("Gtk", "4.0")
    gi.require_version("Adw", "1")
    from gi.repository import Adw, Gtk

    from notees_gtk.ui.page_sections import PageSections

    added: list[Gtk.Widget] = []
    stack = SimpleNamespace(add_titled=lambda child, _name, _title: added.append(child))
    sections = SimpleNamespace(
        _stack=stack,
        _pages=[],
        _page_ids=[],
        _page_titles=SimpleNamespace(append=lambda _title: None),
    )

    PageSections._add_page(sections, "comments", "Comments", Adw.ExpanderRow())

    assert len(added) == 1 and isinstance(added[0], Gtk.ListBox)
    assert sections._pages == added


def test_narrow_page_sections_use_a_dropdown_without_losing_selection() -> None:
    """The six desktop tabs must collapse to one accessible selector on phone-width pages."""
    pytest.importorskip("gi")
    from notees_gtk.ui.page_sections import PageSections

    visibility: dict[str, list[bool]] = {"tabs": [], "picker": []}
    selected: list[int] = []
    sections = SimpleNamespace(
        get_width=lambda: 390,
        _compact=False,
        _switcher_scroller=SimpleNamespace(set_visible=lambda value: visibility["tabs"].append(value)),
        _picker=SimpleNamespace(set_visible=lambda value: visibility["picker"].append(value), set_selected=selected.append),
        _stack=SimpleNamespace(get_visible_child_name=lambda: "backlinks"),
        _page_ids=["comments", "history", "backlinks"],
    )

    assert PageSections._sync_responsive_layout(sections) is True
    assert visibility == {"tabs": [False], "picker": [True]}
    assert selected == [2]

    sections.get_width = lambda: 1000
    assert PageSections._sync_responsive_layout(sections) is True
    assert visibility["tabs"] == [False, True]
    assert visibility["picker"] == [True, False]


def test_comment_composer_does_not_enforce_a_desktop_entry_minimum() -> None:
    """The comment entry must shrink into a 390px content column."""
    pytest.importorskip("gi")
    from notees_gtk.ui.page_sections import PageSections

    sections = SimpleNamespace(_on_add_comment=lambda _parent, _text: None)
    entry, _button = PageSections._composer(sections, "parent", "Add a comment")

    assert entry.get_width_chars() == 1
    assert entry.get_max_width_chars() == 40
