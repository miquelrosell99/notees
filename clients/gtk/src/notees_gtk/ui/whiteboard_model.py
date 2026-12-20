"""Headless whiteboard layout parsing, geometry, selection, and token writes."""

from __future__ import annotations

import math
from typing import Any

from notees_gtk.core.protocol.colors import is_color_value

__all__ = [
    "GRID_STEP",
    "align_boxes",
    "anchor_points",
    "distribute_boxes",
    "drag_world_point",
    "eraser_hit",
    "layout_bounds",
    "layout_from_content_ast",
    "marquee_hit",
    "normalize_rect",
    "parse_whiteboard_layout",
    "serialize_whiteboard_layout",
    "shape_bounds",
    "snap_to_anchor",
    "snap_to_grid",
    "stroke_bounds",
    "with_whiteboard_layout",
    "without_whiteboard_card",
]

GRID_STEP = 24
_SHAPE_KINDS = {"rect", "ellipse", "line", "arrow", "text"}


def _finite(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def _geometry(value: Any) -> dict[str, float] | None:
    if not isinstance(value, dict):
        return None
    fields: dict[str, float] = {}
    for key in ("x", "y", "w", "h"):
        parsed = _finite(value.get(key))
        if parsed is None:
            return None
        fields[key] = parsed
    return fields


def _width(value: Any) -> float | None:
    parsed = _finite(value)
    return parsed if parsed is not None and parsed > 0 else None


def _color(value: Any) -> str | None:
    return value if isinstance(value, str) and is_color_value(value) else None


def parse_whiteboard_layout(raw: Any) -> dict[str, Any]:
    """Parse layout tolerantly, dropping malformed entries and unknown fields."""
    if not isinstance(raw, dict):
        return {"cards": {}, "shapes": [], "strokes": []}
    cards: dict[str, dict[str, float]] = {}
    if isinstance(raw.get("cards"), dict):
        for node_id, value in raw["cards"].items():
            parsed = _geometry(value)
            if parsed is not None:
                cards[str(node_id)] = parsed
    shapes: list[dict[str, Any]] = []
    if isinstance(raw.get("shapes"), list):
        for value in raw["shapes"]:
            if not isinstance(value, dict) or not isinstance(value.get("id"), str) or value.get("kind") not in _SHAPE_KINDS:
                continue
            geometry = _geometry(value)
            if geometry is None:
                continue
            shape: dict[str, Any] = {"id": value["id"], "kind": value["kind"], **geometry}
            if isinstance(value.get("label"), str) and value["label"]:
                shape["label"] = value["label"]
            color = _color(value.get("color"))
            if color is not None:
                shape["color"] = color
            width = _width(value.get("strokeWidth"))
            if width is not None:
                shape["strokeWidth"] = width
            shapes.append(shape)
    strokes: list[dict[str, Any]] = []
    if isinstance(raw.get("strokes"), list):
        for value in raw["strokes"]:
            if not isinstance(value, dict) or not isinstance(value.get("id"), str) or not isinstance(value.get("points"), list):
                continue
            points = [point for point in (_finite(item) for item in value["points"]) if point is not None]
            if len(points) < 2:
                continue
            stroke: dict[str, Any] = {"id": value["id"], "points": points}
            color = _color(value.get("color"))
            if color is not None:
                stroke["color"] = color
            width = _width(value.get("width"))
            if width is not None:
                stroke["width"] = width
            if value.get("highlight") is True:
                stroke["highlight"] = True
            strokes.append(stroke)
    return {"cards": cards, "shapes": shapes, "strokes": strokes}


def serialize_whiteboard_layout(layout: dict[str, Any]) -> dict[str, Any]:
    """Serialize the typed layout without runtime-only selection state."""
    shapes = []
    for shape in layout["shapes"]:
        shape_value = {key: shape[key] for key in ("id", "kind", "x", "y", "w", "h")}
        for key in ("label", "color", "strokeWidth"):
            if key in shape and shape[key] != "":
                shape_value[key] = shape[key]
        shapes.append(shape_value)
    strokes = []
    for stroke in layout["strokes"]:
        stroke_value: dict[str, Any] = {"id": stroke["id"], "points": stroke["points"]}
        for key in ("color", "width", "highlight"):
            if key in stroke:
                stroke_value[key] = stroke[key]
        strokes.append(stroke_value)
    return {"cards": layout["cards"], "shapes": shapes, "strokes": strokes}


def layout_from_content_ast(content_ast: list[Any], token_index: int) -> dict[str, Any]:
    """Read one whiteboard token or return an empty layout."""
    if not 0 <= token_index < len(content_ast):
        return {"cards": {}, "shapes": [], "strokes": []}
    token = content_ast[token_index]
    if not isinstance(token, dict) or token.get("type") != "whiteboard":
        return {"cards": {}, "shapes": [], "strokes": []}
    return parse_whiteboard_layout(token.get("layout"))


def with_whiteboard_layout(content_ast: list[Any], token_index: int, layout: dict[str, Any]) -> list[Any]:
    """Replace only the token layout, preserving every other content token."""
    next_ast = [dict(token) if isinstance(token, dict) else token for token in content_ast]
    token = next_ast[token_index]
    if isinstance(token, dict):
        token["layout"] = serialize_whiteboard_layout(layout)
    return next_ast


def without_whiteboard_card(content_ast: list[Any], node_id: str) -> list[Any] | None:
    """Remove deleted card geometry, returning None when no board references it."""
    for index, token in enumerate(content_ast):
        if not isinstance(token, dict) or token.get("type") != "whiteboard":
            continue
        layout = layout_from_content_ast(content_ast, index)
        if node_id not in layout["cards"]:
            continue
        layout["cards"].pop(node_id)
        return with_whiteboard_layout(content_ast, index, layout)
    return None


def drag_world_point(start: tuple[float, float], offset: tuple[float, float], viewport: dict[str, float]) -> tuple[float, float]:
    """Map GTK's drag-origin-relative offsets into canvas world coordinates."""
    scale = viewport["k"]
    return (
        (start[0] + offset[0]) / scale + viewport["x"],
        (start[1] + offset[1]) / scale + viewport["y"],
    )


def normalize_rect(x: float, y: float, w: float, h: float) -> dict[str, float]:
    """Normalize a possibly negative-size drag box."""
    return {"x": min(x, x + w), "y": min(y, y + h), "w": abs(w), "h": abs(h)}


def shape_bounds(shape: dict[str, Any]) -> dict[str, float]:
    """Return a shape's normalized endpoint bounds."""
    return normalize_rect(shape["x"], shape["y"], shape["w"], shape["h"])


def stroke_bounds(points: list[float]) -> dict[str, float] | None:
    """Return a point cloud's bounds, or None for degenerate input."""
    if len(points) < 2:
        return None
    xs, ys = points[::2], points[1::2]
    return {"x": min(xs), "y": min(ys), "w": max(xs) - min(xs), "h": max(ys) - min(ys)}


def _intersects(a: dict[str, float], b: dict[str, float]) -> bool:
    return a["x"] <= b["x"] + b["w"] and b["x"] <= a["x"] + a["w"] and a["y"] <= b["y"] + b["h"] and b["y"] <= a["y"] + a["h"]


def _union(rects: list[dict[str, float]]) -> dict[str, float] | None:
    if not rects:
        return None
    left, top = min(rect["x"] for rect in rects), min(rect["y"] for rect in rects)
    right = max(rect["x"] + rect["w"] for rect in rects)
    bottom = max(rect["y"] + rect["h"] for rect in rects)
    return {"x": left, "y": top, "w": right - left, "h": bottom - top}


def layout_bounds(layout: dict[str, Any], rendered_card_ids: list[str]) -> dict[str, float] | None:
    """Return bounds of every rendered card, shape, and stroke."""
    rects = [layout["cards"][node_id] for node_id in rendered_card_ids if node_id in layout["cards"]]
    rects.extend(shape_bounds(shape) for shape in layout["shapes"])
    rects.extend(bounds for stroke in layout["strokes"] if (bounds := stroke_bounds(stroke["points"])) is not None)
    return _union(rects)


def marquee_hit(layout: dict[str, Any], rendered_card_ids: list[str], rect: dict[str, float]) -> list[str]:
    """Return card/shape/stroke ids intersecting a world-space marquee."""
    hits = [node_id for node_id in rendered_card_ids if node_id in layout["cards"] and _intersects(rect, layout["cards"][node_id])]
    hits.extend(shape["id"] for shape in layout["shapes"] if _intersects(rect, shape_bounds(shape)))
    hits.extend(stroke["id"] for stroke in layout["strokes"] if (bounds := stroke_bounds(stroke["points"])) is not None and _intersects(rect, bounds))
    return hits


def _segment_distance(x1: float, y1: float, x2: float, y2: float, px: float, py: float) -> float:
    dx, dy = x2 - x1, y2 - y1
    length_sq = dx * dx + dy * dy
    if length_sq == 0:
        return math.hypot(px - x1, py - y1)
    ratio = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / length_sq))
    return math.hypot(px - (x1 + ratio * dx), py - (y1 + ratio * dy))


def eraser_hit(layout: dict[str, Any], point: dict[str, float], radius: float) -> dict[str, list[str]]:
    """Hit shapes by grown bounds and strokes by exact segment distance."""
    shape_ids = []
    for shape in layout["shapes"]:
        bounds = shape_bounds(shape)
        if bounds["x"] - radius <= point["x"] <= bounds["x"] + bounds["w"] + radius and bounds["y"] - radius <= point["y"] <= bounds["y"] + bounds["h"] + radius:
            shape_ids.append(shape["id"])
    stroke_ids = []
    for stroke in layout["strokes"]:
        points = stroke["points"]
        for index in range(0, len(points) - 3, 2):
            if _segment_distance(points[index], points[index + 1], points[index + 2], points[index + 3], point["x"], point["y"]) <= radius:
                stroke_ids.append(stroke["id"])
                break
    return {"shapeIds": shape_ids, "strokeIds": stroke_ids}


def align_boxes(boxes: list[dict[str, Any]], mode: str) -> dict[str, dict[str, float]]:
    """Align at least two positioned boxes without changing their sizes."""
    if len(boxes) < 2:
        return {}
    left = min(box["x"] for box in boxes)
    right = max(box["x"] + box["w"] for box in boxes)
    top = min(box["y"] for box in boxes)
    bottom = max(box["y"] + box["h"] for box in boxes)
    output: dict[str, dict[str, float]] = {}
    for box in boxes:
        x, y = box["x"], box["y"]
        match mode:
            case "left":
                x = left
            case "centerX":
                x = left + (right - left) / 2 - box["w"] / 2
            case "right":
                x = right - box["w"]
            case "top":
                y = top
            case "centerY":
                y = top + (bottom - top) / 2 - box["h"] / 2
            case "bottom":
                y = bottom - box["h"]
            case _:
                raise ValueError(f"unknown alignment mode {mode}")
        output[box["id"]] = {"x": x, "y": y}
    return output


def distribute_boxes(boxes: list[dict[str, Any]], mode: str) -> dict[str, dict[str, float]]:
    """Distribute at least three boxes with equal gaps and stable endpoints."""
    if len(boxes) < 3:
        return {}
    if mode not in {"horizontal", "vertical"}:
        raise ValueError(f"unknown distribution mode {mode}")
    horizontal = mode == "horizontal"
    ordered = sorted(boxes, key=lambda box: box["x"] if horizontal else box["y"])
    first, last = ordered[0], ordered[-1]
    span = last["x"] + last["w"] - first["x"] if horizontal else last["y"] + last["h"] - first["y"]
    total = sum(box["w"] if horizontal else box["h"] for box in ordered)
    gap = (span - total) / (len(ordered) - 1)
    cursor = first["x"] if horizontal else first["y"]
    output: dict[str, dict[str, float]] = {}
    for box in ordered:
        output[box["id"]] = {"x": cursor if horizontal else box["x"], "y": box["y"] if horizontal else cursor}
        cursor += (box["w"] if horizontal else box["h"]) + gap
    return output


def anchor_points(layout: dict[str, Any], rendered_card_ids: list[str]) -> list[dict[str, float]]:
    """Return card edge/center anchors and shape edge anchors."""
    anchors: list[dict[str, float]] = []
    for node_id in rendered_card_ids:
        geometry = layout["cards"].get(node_id)
        if geometry is None:
            continue
        anchors.extend(
            [
                {"x": geometry["x"] + geometry["w"] / 2, "y": geometry["y"]},
                {"x": geometry["x"] + geometry["w"], "y": geometry["y"] + geometry["h"] / 2},
                {"x": geometry["x"] + geometry["w"] / 2, "y": geometry["y"] + geometry["h"]},
                {"x": geometry["x"], "y": geometry["y"] + geometry["h"] / 2},
                {"x": geometry["x"] + geometry["w"] / 2, "y": geometry["y"] + geometry["h"] / 2},
            ]
        )
    for shape in layout["shapes"]:
        bounds = shape_bounds(shape)
        anchors.extend(
            [
                {"x": bounds["x"] + bounds["w"] / 2, "y": bounds["y"]},
                {"x": bounds["x"] + bounds["w"], "y": bounds["y"] + bounds["h"] / 2},
                {"x": bounds["x"] + bounds["w"] / 2, "y": bounds["y"] + bounds["h"]},
                {"x": bounds["x"], "y": bounds["y"] + bounds["h"] / 2},
            ]
        )
    return anchors


def snap_to_anchor(point: dict[str, float], anchors: list[dict[str, float]], radius: float) -> dict[str, float]:
    """Snap to the nearest anchor within radius, preserving the point otherwise."""
    best = None
    best_distance = radius
    for anchor in anchors:
        distance = math.hypot(anchor["x"] - point["x"], anchor["y"] - point["y"])
        if distance <= best_distance:
            best, best_distance = anchor, distance
    return best or point


def snap_to_grid(value: float, step: float = GRID_STEP) -> float:
    """Snap one world coordinate to the visible grid."""
    return round(value / step) * step
