"""Regression pins for typed inline capture boundaries and token identities."""

from __future__ import annotations

from notees_gtk.ui.inline_capture import CaptureTrigger, class_link_token, mention_token, typed_capture


def test_sigils_open_only_at_word_boundaries() -> None:
    assert typed_capture("Hello @", 7, "node") == CaptureTrigger(kind="mention", start=6)
    assert typed_capture("#", 1, "node") == CaptureTrigger(kind="tag", start=0)
    assert typed_capture("A +", 3, "node") == CaptureTrigger(kind="class", start=2)
    assert typed_capture("name@example", 5, "node") is None
    assert typed_capture("under_score+", 11, "node") is None
    assert typed_capture("plain", 5, "node") is None


def test_date_chain_nodes_never_open_class_capture() -> None:
    day = "00000000-0000-0000-00dd-202612200000"
    assert typed_capture("+", 1, day) is None
    assert typed_capture("@", 1, day) == CaptureTrigger(kind="mention", start=0)


def test_capture_tokens_keep_membership_and_inline_identity_separate() -> None:
    mention = mention_token("target")
    assert mention["type"] == "mention" and mention["targetNodeId"] == "target" and mention["linkId"]
    assert class_link_token("class") == {"type": "class_link", "classId": "class"}
