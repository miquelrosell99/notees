"""Regression pins for whiteboard layout parsing, geometry, and writes."""

from __future__ import annotations

from notees_gtk.ui.whiteboard_model import (
    align_boxes,
    anchor_points,
    distribute_boxes,
    drag_world_point,
    eraser_hit,
    layout_bounds,
    layout_from_content_ast,
    marquee_hit,
    normalize_rect,
    parse_whiteboard_layout,
    serialize_whiteboard_layout,
    snap_to_anchor,
    snap_to_grid,
    stroke_bounds,
    with_whiteboard_layout,
    without_whiteboard_card,
)


def layout() -> dict:
    return parse_whiteboard_layout(
        {
            "cards": {"card": {"x": 0, "y": 0, "w": 100, "h": 80}, "ignored": {"x": "bad"}},
            "shapes": [
                {"id": "rect", "kind": "rect", "x": 150, "y": 20, "w": 50, "h": 40, "color": "yellow", "strokeWidth": 4},
                {"id": "bad", "kind": "unknown", "x": 0, "y": 0, "w": 1, "h": 1},
            ],
            "strokes": [{"id": "pen", "points": [0, 100, 100, 100], "highlight": True, "width": 12}],
            "unknown": "drop",
        }
    )


def test_parser_drops_malformed_entries_and_keeps_typed_fields() -> None:
    parsed = layout()
    assert list(parsed["cards"]) == ["card"]
    assert len(parsed["shapes"]) == 1 and parsed["shapes"][0]["strokeWidth"] == 4
    assert parsed["strokes"][0]["highlight"] is True
    assert "unknown" not in parsed
    assert layout_from_content_ast([{"type": "text", "text": "no board"}], 0)["cards"] == {}


def test_marquee_bounds_and_eraser_use_world_geometry() -> None:
    parsed = layout()
    assert layout_bounds(parsed, ["card"]) == {"x": 0, "y": 0, "w": 200, "h": 100}
    assert marquee_hit(parsed, ["card"], {"x": 90, "y": 70, "w": 20, "h": 20}) == ["card"]
    assert eraser_hit(parsed, {"x": 50, "y": 100}, 2)["strokeIds"] == ["pen"]
    assert eraser_hit(parsed, {"x": 155, "y": 25}, 1)["shapeIds"] == ["rect"]
    assert stroke_bounds([]) is None
    assert normalize_rect(10, 20, -5, -10) == {"x": 5, "y": 10, "w": 5, "h": 10}


def test_drag_offsets_are_relative_to_the_gesture_origin() -> None:
    """GTK drag-update offsets must not be mistaken for absolute pointer positions."""
    assert drag_world_point((100, 80), (40, 20), {"x": 10, "y": 20, "k": 2}) == (80, 70)


def test_alignment_distribution_and_anchor_snap_match_canvas_transforms() -> None:
    boxes = [
        {"id": "a", "x": 0, "y": 0, "w": 20, "h": 20},
        {"id": "b", "x": 50, "y": 50, "w": 20, "h": 20},
        {"id": "c", "x": 100, "y": 100, "w": 20, "h": 20},
    ]
    assert align_boxes(boxes, "left")["b"]["x"] == 0
    assert align_boxes(boxes, "bottom")["a"]["y"] == 100
    assert distribute_boxes(boxes, "horizontal")["b"]["x"] == 50
    assert distribute_boxes(boxes, "vertical")["b"]["y"] == 50
    parsed = layout()
    anchors = anchor_points(parsed, ["card"])
    assert snap_to_anchor({"x": 49, "y": -2}, anchors, 5) == {"x": 50, "y": 0}
    assert snap_to_grid(37) == 48


def test_layout_write_preserves_other_tokens_and_drops_runtime_state() -> None:
    source = [{"type": "text", "text": "Keep"}, {"type": "whiteboard", "layout": {}}]
    parsed = layout()
    parsed["selection"] = ["card"]
    written = with_whiteboard_layout(source, 1, parsed)
    assert written[0] == source[0]
    assert written[1]["layout"]["cards"]["card"]["w"] == 100
    assert "selection" not in written[1]["layout"]
    assert "selection" not in parsed or parsed["selection"] == ["card"]


def test_card_deletion_removes_geometry_without_touching_other_content() -> None:
    """Deleting a node must also remove its board token reference."""
    source = [
        {"type": "text", "text": "Keep"},
        {"type": "whiteboard", "layout": serialize_whiteboard_layout(layout())},
    ]
    written = without_whiteboard_card(source, "card")
    assert written is not None
    assert written[0] == source[0]
    assert written[1]["layout"]["cards"] == {}
    assert written[1]["layout"]["shapes"] == source[1]["layout"]["shapes"]
    assert source[1]["layout"]["cards"]["card"]["w"] == 100
    assert without_whiteboard_card(source, "missing") is None
