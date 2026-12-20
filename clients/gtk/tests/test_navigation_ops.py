"""Regression pins for navigation, creation, quick capture, and prefs."""

from __future__ import annotations

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.ui.navigation_ops import (
    DeepLinkTarget,
    NavigationHistory,
    class_create_envelope,
    deep_link_uri,
    object_create_envelope,
    parse_deep_link,
    quick_capture_envelopes,
    recently_opened,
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
