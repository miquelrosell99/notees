"""Regression pins for navigation, creation, quick capture, and prefs."""

from __future__ import annotations

from types import MethodType, SimpleNamespace

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.ui.navigation_ops import (
    DeepLinkTarget,
    NavigationHistory,
    ResponsiveLayout,
    class_create_envelope,
    deep_link_uri,
    object_create_envelope,
    parse_deep_link,
    quick_capture_envelopes,
    recently_opened,
    responsive_layout,
)


def test_deep_links_round_trip_and_reject_untrusted_paths() -> None:
    workspace = "019c0000-0000-7000-8000-0000000000a1"
    node = "019c0000-0000-7000-8000-0000000000b2"
    uri = deep_link_uri(workspace, node)
    assert parse_deep_link(uri) == DeepLinkTarget(workspace_id=workspace, node_id=node)
    assert parse_deep_link(f"notees://node/{node}") == DeepLinkTarget(node_id=node)
    assert parse_deep_link("https://example.invalid/node/" + node) is None
    assert parse_deep_link("notees://workspace/not-a-uuid/node/" + node) is None
    assert parse_deep_link(uri + "?next=other") is None


def test_history_truncates_forward_and_skips_duplicate_current() -> None:
    history = NavigationHistory()
    history.visit("a")
    history.visit("b")
    history.visit("b")
    assert history.back() == "a"
    assert history.forward() == "b"
    history.back()
    history.visit("c")
    assert history.forward() is None
    assert history.entries == ("a", "c")


@pytest.mark.parametrize(
    ("width", "expected"),
    [
        (1440, ResponsiveLayout()),
        (1000, ResponsiveLayout(compact_context=True)),
        (768, ResponsiveLayout(compact_navigation=True, compact_context=True, compact_chrome=True, narrow_chrome=True)),
        (
            390,
            ResponsiveLayout(compact_navigation=True, compact_context=True, compact_chrome=True, narrow_chrome=True),
        ),
        (0, ResponsiveLayout()),
    ],
)
def test_responsive_layout_thresholds(width: int, expected: ResponsiveLayout) -> None:
    """Tablet and phone widths must collapse chrome instead of enforcing desktop minimums."""
    assert responsive_layout(width) == expected


def test_recents_are_bounded_deduplicated_and_favorites_preserved() -> None:
    favorites, recents = recently_opened(("fav",), ("old", "node", "other"), "node")
    assert favorites == ("fav",)
    assert recents == ("node", "old", "other")
    _, recents = recently_opened(favorites, recents, "new")
    assert recents == ("new", "node", "old", "other")


def test_quick_capture_creates_one_embedded_block_per_nonempty_line() -> None:
    envelopes = quick_capture_envelopes(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        parent_id="019c0000-0000-7000-8000-000000001001",
        text="first\n\nsecond\r\nthird",
        clock=Clock("device"),
    )
    assert len(envelopes) == 3
    assert [envelope.payload["contentAst"] for envelope in envelopes] == [
        [{"type": "text", "text": "first"}],
        [{"type": "text", "text": "second"}],
        [{"type": "text", "text": "third"}],
    ]
    assert all(envelope.payload["parentId"] == "019c0000-0000-7000-8000-000000001001" for envelope in envelopes)
    assert all(envelope.payload["isEmbedded"] is True for envelope in envelopes)
    assert envelopes[1].payload["afterId"] == envelopes[0].payload["objectId"]
    assert envelopes[2].payload["afterId"] == envelopes[1].payload["objectId"]


def test_page_and_class_builders_use_their_distinct_ops() -> None:
    page = object_create_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        title="Page",
        clock=Clock("device"),
    )
    assert page.op_type == "object.create"
    assert page.payload["contentAst"] == [{"type": "text", "text": "Page"}]
    cls = class_create_envelope(
        workspace_id="ws",
        actor_id="actor",
        device_id="device",
        title="Class",
        clock=Clock("device"),
    )
    assert cls.op_type == "class.create"
    assert cls.payload["contentAst"] == [{"type": "text", "text": "Class"}]


def test_initial_sidebar_selection_survives_refresh_guard(monkeypatch: pytest.MonkeyPatch) -> None:
    """A hidden compact sidebar must still open Inbox without redirecting later refreshes."""
    pytest.importorskip("gi")
    from notees_gtk.ui import window as window_module

    store = SimpleNamespace(
        nodes=lambda _workspace_id: [],
        class_extends_edges=lambda: {},
        child_positions=lambda _workspace_id: {},
    )
    shown: list[str] = []
    window = SimpleNamespace(
        _workspace_id="workspace",
        _current_node_id=None,
        _refreshing_sidebar=False,
        _favorites=(),
        _recents=(),
        _prefs_loaded=False,
        _client=None,
        _history=NavigationHistory(),
        _require_store=lambda: store,
        _show_node=lambda node_id: (shown.append(node_id), setattr(window, "_current_node_id", node_id)),
        _refresh_hub=lambda: None,
        _refresh_tasks_hub=lambda: None,
        _update_history_buttons=lambda: None,
    )
    sidebar = SimpleNamespace(selected_node=lambda: "inbox")

    def set_nodes(*_args: object, **_kwargs: object) -> None:
        window._open_node("inbox")

    sidebar.set_nodes = set_nodes
    sidebar.select_node = lambda _node_id: None
    sidebar.unselect_cards = lambda: None
    sidebar.unselect_graph = lambda: None
    sidebar.unselect_tasks = lambda: None
    window._sidebar = sidebar
    window._open_node = MethodType(window_module.NoteesWindow._open_node, window)
    monkeypatch.setattr(window_module.config_store, "save_recents", lambda _recents: None)

    window_module.NoteesWindow._refresh_sidebar(window)
    assert shown == ["inbox"]
    assert window._history.entries == ("inbox",)

    window_module.NoteesWindow._refresh_sidebar(window)
    assert shown == ["inbox"]
    assert window._history.entries == ("inbox",)
