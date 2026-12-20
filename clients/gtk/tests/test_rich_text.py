"""Regression pins for lossless rich-text editor serialization."""

from __future__ import annotations

import json

from notees_gtk.ui.rich_text import (
    build_rich_model,
    insert_hard_break,
    remap_spans,
    slice_spans,
    splice_atomic_span,
    toggle_marks,
    tokens_from_rich_buffer,
)


def test_rich_tokens_roundtrip_marks_mentions_and_atomic_content() -> None:
    source = [
        {"type": "text", "text": "plain "},
        {"type": "text", "text": "bold", "marks": ["bold"]},
        {"type": "mention", "targetNodeId": "019c0000-0000-7000-8000-000000000001"},
        {"type": "hard_break"},
        {"type": "math", "expression": "E=mc^2"},
        {"type": "query", "queryAst": {"version": 2}},
    ]
    model = build_rich_model(json.dumps(source), resolve_name=lambda _id: "Target")
    assert model.text == "plain boldTarget\nE=mc^2Live query"
    assert tokens_from_rich_buffer(model.text, model.spans) == source


def test_editing_plain_span_preserves_mention_and_marks() -> None:
    source = [
        {"type": "text", "text": "bold", "marks": ["bold"]},
        {"type": "mention", "targetNodeId": "019c0000-0000-7000-8000-000000000001", "customLabel": "Project"},
    ]
    model = build_rich_model(json.dumps(source), resolve_name=lambda _id: "Target")
    edited = model.text.replace("bold", "strong")
    assert tokens_from_rich_buffer(edited, model.spans) == [
        {"type": "text", "text": "strong", "marks": ["bold"]},
        source[1],
    ]


def test_toggle_marks_splits_only_the_selected_plain_span() -> None:
    model = build_rich_model(json.dumps([{"type": "text", "text": "format me"}]), resolve_name=lambda _id: None)
    marked = toggle_marks(model.spans, 0, 6, "bold")
    assert tokens_from_rich_buffer("format me", marked) == [{"type": "text", "text": "format", "marks": ["bold"]}, {"type": "text", "text": " me"}]
    unmarked = toggle_marks(marked, 0, 6, "bold")
    assert tokens_from_rich_buffer("format me", unmarked) == [{"type": "text", "text": "format me"}]


def test_hard_breaks_and_adjacent_marked_runs_merge_correctly() -> None:
    model = build_rich_model(json.dumps([{"type": "text", "text": "one"}, {"type": "hard_break"}, {"type": "text", "text": "two"}]), resolve_name=lambda _id: None)
    assert tokens_from_rich_buffer(model.text, model.spans) == [
        {"type": "text", "text": "one"},
        {"type": "hard_break"},
        {"type": "text", "text": "two"},
    ]


def test_insert_hard_break_replaces_the_selection_and_preserves_surrounding_marks() -> None:
    model = build_rich_model(json.dumps([{"type": "text", "text": "abcdef", "marks": ["bold"]}]), resolve_name=lambda _id: None)
    spans = insert_hard_break(model.spans, 2, 4)
    assert tokens_from_rich_buffer("ab\nef", spans) == [
        {"type": "text", "text": "ab", "marks": ["bold"]},
        {"type": "hard_break"},
        {"type": "text", "text": "ef", "marks": ["bold"]},
    ]


def test_slice_spans_preserves_split_marks_and_complete_atomic_tokens() -> None:
    mention = {"type": "mention", "targetNodeId": "019c0000-0000-7000-8000-000000000001", "customLabel": "Project"}
    model = build_rich_model(
        json.dumps([{"type": "text", "text": "bold", "marks": ["bold"]}, mention, {"type": "text", "text": "tail"}]),
        resolve_name=lambda _id: None,
    )
    assert tokens_from_rich_buffer("bold", slice_spans(model.spans, 0, 4)) == [{"type": "text", "text": "bold", "marks": ["bold"]}]
    assert tokens_from_rich_buffer("Projecttail", slice_spans(model.spans, 4, len(model.text))) == [mention, {"type": "text", "text": "tail"}]


def test_successive_edits_do_not_duplicate_or_detach_atomic_tokens() -> None:
    mention = {"type": "mention", "targetNodeId": "019c0000-0000-7000-8000-000000000001", "customLabel": "Project"}
    model = build_rich_model(json.dumps([{"type": "text", "text": "bold", "marks": ["bold"]}, mention]), resolve_name=lambda _id: None)
    first_text = "strongProject"
    first_spans = remap_spans(first_text, model.spans)
    assert tokens_from_rich_buffer(first_text, first_spans) == [{"type": "text", "text": "strong", "marks": ["bold"]}, mention]
    second_text = "strongerProject"
    second_spans = remap_spans(second_text, first_spans)
    assert tokens_from_rich_buffer(second_text, second_spans) == [{"type": "text", "text": "stronger", "marks": ["bold"]}, mention]


def test_insertions_at_span_boundaries_belong_to_one_plain_run() -> None:
    model = build_rich_model(json.dumps([{"type": "text", "text": "one"}, {"type": "text", "text": "two", "marks": ["italic"]}]), resolve_name=lambda _id: None)
    edited = "one!two"
    assert tokens_from_rich_buffer(edited, model.spans) == [
        {"type": "text", "text": "one!"},
        {"type": "text", "text": "two", "marks": ["italic"]},
    ]


def test_atomic_capture_splice_preserves_surrounding_marks_and_existing_tokens() -> None:
    """Inserting a mention must not flatten either neighboring marks or older atoms."""
    existing = {"type": "math", "expression": "x^2"}
    mention = {"type": "mention", "targetNodeId": "target", "linkId": "link"}
    model = build_rich_model(
        json.dumps([{"type": "text", "text": "ab", "marks": ["bold"]}, existing, {"type": "text", "text": "cd", "marks": ["italic"]}]),
        resolve_name=lambda _id: None,
    )
    spans = splice_atomic_span(model.spans, 2, 2, mention, "Target")
    text = "abTargetx^2cd"
    assert tokens_from_rich_buffer(text, spans) == [
        {"type": "text", "text": "ab", "marks": ["bold"]},
        mention,
        existing,
        {"type": "text", "text": "cd", "marks": ["italic"]},
    ]


def test_empty_capture_splice_removes_only_the_trigger_range() -> None:
    """Tag/class assignment removes its sigil without changing the document AST elsewhere."""
    model = build_rich_model(json.dumps([{"type": "text", "text": "a #b", "marks": ["bold"]}]), resolve_name=lambda _id: None)
    spans = splice_atomic_span(model.spans, 2, 3, None, "")
    assert tokens_from_rich_buffer("a b", spans) == [{"type": "text", "text": "a b", "marks": ["bold"]}]
