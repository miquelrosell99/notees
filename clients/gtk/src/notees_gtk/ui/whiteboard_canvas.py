"""Native Cairo whiteboard with layout-token gestures and live card editing."""

from __future__ import annotations

import copy
import math
from collections.abc import Callable
from dataclasses import dataclass

import cairo
import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gdk, GLib, Gtk, Pango, PangoCairo

from notees_gtk.core.protocol.content import parse_content_ast
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.data.store import LocalStore, NodeRow
from notees_gtk.ui.ast_render import WhiteboardRefView
from notees_gtk.ui.rich_text import build_rich_model, tokens_from_rich_buffer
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
    shape_bounds,
    snap_to_anchor,
    snap_to_grid,
    stroke_bounds,
)

__all__ = ["WhiteboardCallbacks", "WhiteboardCanvas"]

_TOOLS = (
    ("select", "Select"),
    ("card", "Card"),
    ("sticky", "Sticky"),
    ("rect", "Rect"),
    ("ellipse", "Ellipse"),
    ("line", "Line"),
    ("arrow", "Arrow"),
    ("stroke", "Pen"),
    ("highlighter", "Marker"),
    ("eraser", "Eraser"),
    ("text", "Text"),
    ("connector", "Connect"),
)
_COLORS = ("default", "yellow", "green", "blue", "red", "purple")
_PAINT = {
    "default": (0.16, 0.18, 0.2),
    "yellow": (0.75, 0.58, 0.08),
    "green": (0.12, 0.48, 0.28),
    "blue": (0.15, 0.35, 0.72),
    "red": (0.72, 0.2, 0.2),
    "purple": (0.48, 0.25, 0.65),
}


@dataclass(frozen=True)
class WhiteboardCallbacks:
    """Operation-log write seam supplied by the window."""

    on_layout: Callable[[str, int, dict], None]
    on_create_card: Callable[[str, str, dict, str | None], None]
    on_delete_card: Callable[[str], None]
    on_card_color: Callable[[str, str | None], None]
    on_card_content: Callable[[str, list], None]
    on_open_node: Callable[[str], None]


class WhiteboardCanvas(Gtk.Box):
    """Edit one whiteboard token with coalesced layout writes per gesture."""

    def __init__(self, *, store: LocalStore, workspace_id: str, reference: WhiteboardRefView, callbacks: WhiteboardCallbacks) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self._store = store
        self._workspace_id = workspace_id
        self._reference = reference
        self._callbacks = callbacks
        self._tool = "select"
        row = self._row()
        self._layout = layout_from_content_ast(parse_content_ast(row.content if row is not None else []), reference.token_index)
        self._viewport = {"x": 0.0, "y": 0.0, "k": 1.0}
        self._selected: list[str] = []
        self._drag: dict | None = None
        self._grid = True
        self._color = "default"
        self._width = 4
        self._editor_card: str | None = None
        self._updating = False

        palette = Gtk.FlowBox(selection_mode=Gtk.SelectionMode.NONE, max_children_per_line=12, column_spacing=3, row_spacing=3)
        self._tool_buttons: dict[str, Gtk.ToggleButton] = {}
        for tool, label in _TOOLS:
            button = Gtk.ToggleButton(label=label, tooltip_text=label)
            button.update_property([Gtk.AccessibleProperty.LABEL], [label])
            button.connect("toggled", self._select_tool, tool)
            self._tool_buttons[tool] = button
            palette.append(button)
        self._tool_buttons["select"].set_active(True)
        self.append(palette)

        actions = Gtk.FlowBox(selection_mode=Gtk.SelectionMode.NONE, max_children_per_line=12, column_spacing=3, row_spacing=3)
        for label, callback in (
            ("Delete", self._delete_selection),
            ("Front", lambda: self._z_order(front=True)),
            ("Back", lambda: self._z_order(front=False)),
            ("Open card", self._open_selected_card),
        ):
            button = Gtk.Button(label=label)
            button.connect("clicked", lambda _button, fn=callback: fn())
            actions.append(button)
        self._color_dropdown = Gtk.DropDown(model=Gtk.StringList.new(_COLORS), selected=0)
        self._color_dropdown.connect("notify::selected", self._apply_color)
        actions.append(self._color_dropdown)
        self._width_dropdown = Gtk.DropDown(model=Gtk.StringList.new(["2", "4", "8", "12"]), selected=1)
        self._width_dropdown.connect("notify::selected", self._apply_width)
        actions.append(self._width_dropdown)
        self._align_dropdown = Gtk.DropDown(model=Gtk.StringList.new(["Align left", "Center X", "Align right", "Align top", "Center Y", "Align bottom", "Distribute X", "Distribute Y"]), selected=0)
        self._align_dropdown.connect("notify::selected", self._align_selection)
        actions.append(self._align_dropdown)
        self._grid_button = Gtk.ToggleButton(label="Grid", active=True)
        self._grid_button.connect("toggled", self._toggle_grid)
        actions.append(self._grid_button)
        for label, delta in (("−", -0.25), ("+", 0.25)):
            button = Gtk.Button(label=label)
            button.connect("clicked", lambda _button, amount=delta: self._zoom(amount))
            actions.append(button)
        self._zoom_label = Gtk.Label(label="100%")
        actions.append(self._zoom_label)
        self.append(actions)

        self._area = Gtk.DrawingArea(hexpand=True, vexpand=True, height_request=320, can_focus=True)
        self._area.set_draw_func(self._draw)
        drag = Gtk.GestureDrag(button=1)
        drag.connect("drag-begin", self._drag_begin)
        drag.connect("drag-update", self._drag_update)
        drag.connect("drag-end", self._drag_end)
        self._area.add_controller(drag)
        pan = Gtk.GestureDrag(button=2)
        pan.connect("drag-begin", self._pan_begin)
        pan.connect("drag-update", self._pan_update)
        pan.connect("drag-end", self._pan_end)
        self._area.add_controller(pan)
        click = Gtk.GestureClick(button=1)
        click.connect("pressed", self._click)
        self._area.add_controller(click)
        context = Gtk.GestureClick(button=3)
        context.connect("pressed", self._context_menu)
        self._area.add_controller(context)
        scroll = Gtk.EventControllerScroll.new(Gtk.EventControllerScrollFlags.VERTICAL)
        scroll.connect("scroll", self._scroll)
        self._area.add_controller(scroll)
        keys = Gtk.EventControllerKey()
        keys.connect("key-pressed", self._key_pressed)
        self._area.add_controller(keys)
        self.append(self._area)
        self._minimap = Gtk.DrawingArea(width_request=140, height_request=86, can_focus=False)
        self._minimap.set_draw_func(self._draw_minimap)
        self.append(self._minimap)
        self._editor_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4, visible=False)
        self.append(self._editor_box)
        self._unsubscribe = store.subscribe(self._refresh)
        self.connect("destroy", lambda _widget: self.close())

    def close(self) -> None:
        self._unsubscribe()

    def _row(self) -> NodeRow | None:
        return self._store.node(self._workspace_id, self._reference.host_node_id)

    def _children(self) -> list[NodeRow]:
        return self._store.children(self._workspace_id, self._reference.host_node_id)

    def _refresh(self) -> None:
        GLib.idle_add(self._reload)

    def _reload(self) -> bool:
        if self._drag is None:
            row = self._row()
            self._layout = layout_from_content_ast(parse_content_ast(row.content if row is not None else []), self._reference.token_index)
            self._redraw()
        return False

    def _redraw(self) -> None:
        self._area.queue_draw()
        self._minimap.queue_draw()
        self._zoom_label.set_label(f"{round(self._viewport['k'] * 100)}%")

    def _screen(self, x: float, y: float) -> tuple[float, float]:
        return (x - self._viewport["x"]) * self._viewport["k"], (y - self._viewport["y"]) * self._viewport["k"]

    def _world(self, x: float, y: float) -> tuple[float, float]:
        return x / self._viewport["k"] + self._viewport["x"], y / self._viewport["k"] + self._viewport["y"]

    def _paint(self, context: cairo.Context, color: str, width: float, *, highlight: bool = False) -> None:
        red, green, blue = _PAINT.get(color, _PAINT["default"])
        context.set_source_rgba(red, green, blue, 0.32 if highlight else 1)
        context.set_line_width(width * self._viewport["k"])

    def _draw(self, _area: Gtk.DrawingArea, context: cairo.Context, width: int, height: int) -> None:
        context.set_source_rgb(0.12, 0.13, 0.15)
        context.paint()
        if self._grid:
            step = 24 * self._viewport["k"]
            if step >= 4:
                context.set_source_rgba(0.5, 0.52, 0.55, 0.35)
                context.set_line_width(1)
                x = -self._viewport["x"] * self._viewport["k"] % step
                y = -self._viewport["y"] * self._viewport["k"] % step
                while x < width:
                    while y < height:
                        context.arc(x, y, 1, 0, math.tau)
                        context.fill()
                        y += step
                    x += step
                    y = -self._viewport["y"] * self._viewport["k"] % step
        for index, row in enumerate(self._children()):
            geometry = self._layout["cards"].get(row.id) or self._auto_slot(index)
            self._draw_card(context, row, geometry)
        for shape in self._layout["shapes"]:
            self._draw_shape(context, shape)
        for stroke in self._layout["strokes"]:
            self._draw_stroke(context, stroke)
        if self._drag is not None and self._drag["mode"] == "marquee":
            rect = self._drag["rect"]
            x, y = self._screen(rect["x"], rect["y"])
            context.rectangle(x, y, rect["w"] * self._viewport["k"], rect["h"] * self._viewport["k"])
            context.set_source_rgba(0.2, 0.5, 0.85, 0.2)
            context.fill_preserve()
            context.set_source_rgb(0.2, 0.5, 0.85)
            context.set_line_width(1)
            context.stroke()

    def _auto_slot(self, index: int) -> dict[str, float]:
        offset = 48 + index % 8 * 40
        return {"x": offset, "y": offset, "w": 240.0, "h": 120.0}

    def _draw_card(self, context: cairo.Context, row: NodeRow, geometry: dict[str, float]) -> None:
        x, y = self._screen(geometry["x"], geometry["y"])
        w, h = geometry["w"] * self._viewport["k"], geometry["h"] * self._viewport["k"]
        context.rectangle(x, y, w, h)
        if row.color == "yellow":
            context.set_source_rgba(0.85, 0.78, 0.35, 0.85)
        else:
            context.set_source_rgba(0.94, 0.94, 0.92, 0.95)
        context.fill_preserve()
        context.set_source_rgb(0.2, 0.5, 0.85) if row.id in self._selected else context.set_source_rgba(0.6, 0.62, 0.64, 0.8)
        context.set_line_width(2 if row.id in self._selected else 1)
        context.stroke()
        layout = Pango.Layout(self._area.get_pango_context())
        layout.set_text(row.content_plain or "Untitled", -1)
        layout.set_width(int(max(10, w - 16) * Pango.SCALE))
        layout.set_wrap(Pango.WrapMode.WORD_CHAR)
        context.move_to(x + 8, y + 8)
        context.set_source_rgb(0.12, 0.13, 0.15)
        PangoCairo.show_layout(context, layout)

    def _draw_shape(self, context: cairo.Context, shape: dict) -> None:
        bounds = shape_bounds(shape)
        x, y = self._screen(bounds["x"], bounds["y"])
        w, h = bounds["w"] * self._viewport["k"], bounds["h"] * self._viewport["k"]
        self._paint(context, shape.get("color", "default"), shape.get("strokeWidth", 2))
        kind = shape["kind"]
        if kind == "rect":
            context.rectangle(x, y, w, h)
            context.stroke()
        elif kind == "ellipse":
            context.save()
            context.translate(x + w / 2, y + h / 2)
            context.scale(max(w / 2, 0.01), max(h / 2, 0.01))
            context.arc(0, 0, 1, 0, math.tau)
            context.restore()
            context.stroke()
        elif kind in {"line", "arrow"}:
            context.move_to(x, y)
            context.line_to(x + w, y + h)
            context.stroke()
            if kind == "arrow":
                angle = math.atan2(h, w)
                for offset in (-0.55, 0.55):
                    context.move_to(x + w, y + h)
                    context.line_to(x + w - 14 * math.cos(angle + offset), y + h - 14 * math.sin(angle + offset))
                    context.stroke()
        elif kind == "text":
            layout = Pango.Layout(self._area.get_pango_context())
            layout.set_text(shape.get("label", "Text"), -1)
            layout.set_width(int(max(20, w) * Pango.SCALE))
            context.move_to(x, y)
            PangoCairo.show_layout(context, layout)
        if shape["id"] in self._selected:
            context.rectangle(x - 3, y - 3, w + 6, h + 6)
            context.set_source_rgb(0.2, 0.5, 0.85)
            context.set_line_width(1)
            context.stroke()

    def _draw_stroke(self, context: cairo.Context, stroke: dict) -> None:
        points = stroke["points"]
        if len(points) < 2:
            return
        self._paint(context, stroke.get("color", "default"), stroke.get("width", 2), highlight=stroke.get("highlight", False))
        context.move_to(*self._screen(points[0], points[1]))
        for index in range(2, len(points), 2):
            context.line_to(*self._screen(points[index], points[index + 1]))
        context.stroke()

    def _draw_minimap(self, _area: Gtk.DrawingArea, context: cairo.Context, width: int, height: int) -> None:
        context.set_source_rgb(0.16, 0.17, 0.19)
        context.paint()
        bounds = layout_bounds(self._layout, [row.id for row in self._children()])
        if bounds is None:
            return
        scale = min(width / max(bounds["w"], 1), height / max(bounds["h"], 1)) * 0.85
        for shape in self._layout["shapes"]:
            rect = shape_bounds(shape)
            context.rectangle(rect["x"] * scale, rect["y"] * scale, rect["w"] * scale, rect["h"] * scale)
            context.set_source_rgba(0.5, 0.65, 0.8, 0.6)
            context.fill()
        for row in self._children():
            geometry = self._layout["cards"].get(row.id)
            if geometry is None:
                continue
            context.rectangle(geometry["x"] * scale, geometry["y"] * scale, geometry["w"] * scale, geometry["h"] * scale)
            context.set_source_rgba(0.8, 0.8, 0.75, 0.8)
            context.fill()
        context.rectangle(self._viewport["x"] * scale, self._viewport["y"] * scale, self._area.get_width() / self._viewport["k"] * scale, self._area.get_height() / self._viewport["k"] * scale)
        context.set_source_rgb(0.2, 0.5, 0.85)
        context.set_line_width(1)
        context.stroke()

    def _toggle_grid(self, button: Gtk.ToggleButton) -> None:
        self._grid = button.get_active()
        self._redraw()

    def _select_tool(self, button: Gtk.ToggleButton, tool: str) -> None:
        if not button.get_active():
            return
        for id, other in self._tool_buttons.items():
            if id != tool:
                other.set_active(False)
        self._tool = tool
        self._drag = None

    def _reset_tool(self) -> None:
        self._tool_buttons["select"].set_active(True)
        self._select_tool(self._tool_buttons["select"], "select")

    def _click(self, _gesture: Gtk.GestureClick, n_press: int, x: float, y: float) -> None:
        if self._tool not in {"card", "sticky", "text"}:
            if n_press == 2 and self._tool == "select":
                card = self._card_at(*self._world(x, y))
                if card is not None:
                    self._edit_card(card)
            return
        wx, wy = self._world(x, y)
        if self._tool in {"card", "sticky"}:
            geometry = {"x": wx, "y": wy, "w": 180.0 if self._tool == "sticky" else 240.0, "h": 180.0 if self._tool == "sticky" else 120.0}
            self._callbacks.on_create_card(self._reference.host_node_id, "Sticky note" if self._tool == "sticky" else "New card", geometry, "yellow" if self._tool == "sticky" else None)
            self._reset_tool()
        else:
            self._prompt_text(wx, wy)

    def _drag_begin(self, _gesture: Gtk.GestureDrag, x: float, y: float) -> None:
        self._area.grab_focus()
        wx, wy = self._world(x, y)
        if self._tool == "select":
            selected = self._object_at(wx, wy)
            if selected is not None:
                if selected not in self._selected:
                    self._selected = [selected]
                self._drag = {"mode": "objects", "start": (wx, wy), "latest": copy.deepcopy(self._layout), "moved": False}
            else:
                self._selected = []
                self._drag = {"mode": "marquee", "start": (wx, wy), "rect": {"x": wx, "y": wy, "w": 0.0, "h": 0.0}}
        elif self._tool in {"rect", "ellipse", "line", "arrow", "connector"}:
            self._drag = {"mode": "shape", "start": (wx, wy), "current": (wx, wy)}
        elif self._tool in {"stroke", "highlighter"}:
            self._drag = {"mode": "stroke", "points": [wx, wy], "id": new_uuid7()}
        elif self._tool == "eraser":
            self._drag = {"mode": "erase", "shapes": set(), "strokes": set()}
            self._erase_at(wx, wy)
        if self._drag is not None:
            self._drag["pointer"] = (x, y)

    def _drag_update(self, _gesture: Gtk.GestureDrag, x: float, y: float) -> None:
        if self._drag is None:
            return
        wx, wy = drag_world_point(self._drag["pointer"], (x, y), self._viewport)
        mode = self._drag["mode"]
        if mode == "marquee":
            sx, sy = self._drag["start"]
            self._drag["rect"] = normalize_rect(sx, sy, wx - sx, wy - sy)
            self._selected = marquee_hit(self._layout, [row.id for row in self._children()], self._drag["rect"])
        elif mode == "objects":
            sx, sy = self._drag["start"]
            dx, dy = wx - sx, wy - sy
            self._drag["moved"] = self._drag["moved"] or abs(dx) + abs(dy) > 1
            self._layout = copy.deepcopy(self._drag["latest"])
            for node_id in self._selected:
                if node_id in self._layout["cards"]:
                    self._layout["cards"][node_id]["x"] += dx
                    self._layout["cards"][node_id]["y"] += dy
                for shape in self._layout["shapes"]:
                    if shape["id"] == node_id:
                        shape["x"] += dx
                        shape["y"] += dy
                for stroke in self._layout["strokes"]:
                    if stroke["id"] == node_id:
                        stroke["points"] = [point + (dx if index % 2 == 0 else dy) for index, point in enumerate(stroke["points"])]
        elif mode == "shape":
            self._drag["current"] = (wx, wy)
        elif mode == "stroke":
            self._drag["points"].extend([wx, wy])
        elif mode == "erase":
            self._erase_at(wx, wy)
        self._redraw()

    def _drag_end(self, _gesture: Gtk.GestureDrag, _x: float, _y: float) -> None:
        if self._drag is None:
            return
        mode = self._drag["mode"]
        if mode == "objects" and self._drag["moved"]:
            self._commit()
        elif mode == "shape":
            sx, sy = self._drag["start"]
            cx, cy = self._drag["current"]
            if self._tool == "connector":
                anchors = anchor_points(self._layout, [row.id for row in self._children()])
                sx, sy = snap_to_anchor({"x": sx, "y": sy}, anchors, 14)["x"], snap_to_anchor({"x": sx, "y": sy}, anchors, 14)["y"]
                cx, cy = snap_to_anchor({"x": cx, "y": cy}, anchors, 14)["x"], snap_to_anchor({"x": cx, "y": cy}, anchors, 14)["y"]
            rect = normalize_rect(sx, sy, cx - sx, cy - sy)
            if rect["w"] + rect["h"] < 6:
                rect = {"x": sx, "y": sy, "w": 120.0, "h": 80.0}
            kind = "arrow" if self._tool == "connector" else self._tool
            self._layout["shapes"].append(
                {
                    "id": new_uuid7(),
                    "kind": kind,
                    **rect,
                    **({"color": self._color} if self._color != "default" else {}),
                    "strokeWidth": self._width,
                }
            )
            self._commit()
            self._reset_tool()
        elif mode == "stroke":
            self._layout["strokes"].append(
                {
                    "id": self._drag["id"],
                    "points": self._drag["points"],
                    **({"color": "yellow" if self._tool == "highlighter" else self._color} if self._color != "default" or self._tool == "highlighter" else {}),
                    "width": 12 if self._tool == "highlighter" else self._width,
                    **({"highlight": True} if self._tool == "highlighter" else {}),
                }
            )
            self._commit()
            self._reset_tool()
        elif mode == "erase":
            self._layout["shapes"] = [shape for shape in self._layout["shapes"] if shape["id"] not in self._drag["shapes"]]
            self._layout["strokes"] = [stroke for stroke in self._layout["strokes"] if stroke["id"] not in self._drag["strokes"]]
            self._commit()
        self._drag = None
        self._redraw()

    def _erase_at(self, x: float, y: float) -> None:
        assert self._drag is not None
        hits = eraser_hit(self._layout, {"x": x, "y": y}, 10)
        self._drag["shapes"].update(hits["shapeIds"])
        self._drag["strokes"].update(hits["strokeIds"])

    def _commit(self) -> None:
        if self._grid:
            for geometry in self._layout["cards"].values():
                geometry["x"], geometry["y"] = snap_to_grid(geometry["x"]), snap_to_grid(geometry["y"])
            for shape in self._layout["shapes"]:
                shape["x"], shape["y"] = snap_to_grid(shape["x"]), snap_to_grid(shape["y"])
            for stroke in self._layout["strokes"]:
                stroke["points"] = [snap_to_grid(point) for point in stroke["points"]]
        self._callbacks.on_layout(self._reference.host_node_id, self._reference.token_index, self._layout)

    def _object_at(self, x: float, y: float) -> str | None:
        for shape in reversed(self._layout["shapes"]):
            shape_rect = shape_bounds(shape)
            if shape_rect["x"] <= x <= shape_rect["x"] + shape_rect["w"] and shape_rect["y"] <= y <= shape_rect["y"] + shape_rect["h"]:
                return str(shape["id"])
        for stroke in reversed(self._layout["strokes"]):
            stroke_rect = stroke_bounds(stroke["points"])
            if stroke_rect is not None and stroke_rect["x"] <= x <= stroke_rect["x"] + stroke_rect["w"] and stroke_rect["y"] <= y <= stroke_rect["y"] + stroke_rect["h"]:
                return str(stroke["id"])
        card = self._card_at(x, y)
        return card

    def _card_at(self, x: float, y: float) -> str | None:
        for index, row in reversed(list(enumerate(self._children()))):
            geometry = self._layout["cards"].get(row.id) or self._auto_slot(index)
            if geometry["x"] <= x <= geometry["x"] + geometry["w"] and geometry["y"] <= y <= geometry["y"] + geometry["h"]:
                return row.id
        return None

    def _pan_begin(self, _gesture: Gtk.GestureDrag, _x: float, _y: float) -> None:
        self._drag = {"mode": "pan", "viewport": dict(self._viewport)}

    def _pan_update(self, _gesture: Gtk.GestureDrag, x: float, y: float) -> None:
        if self._drag is not None and self._drag["mode"] == "pan":
            self._viewport = dict(self._drag["viewport"])
            self._viewport["x"] -= x / self._viewport["k"]
            self._viewport["y"] -= y / self._viewport["k"]
            self._redraw()

    def _pan_end(self, *_args: object) -> None:
        self._drag = None

    def _scroll(self, _controller: Gtk.EventControllerScroll, _dx: float, dy: float) -> bool:
        self._zoom(0.1 if dy < 0 else -0.1)
        return True

    def _zoom(self, amount: float) -> None:
        self._viewport["k"] = max(0.25, min(4.0, self._viewport["k"] + amount))
        self._redraw()

    def _key_pressed(self, _controller: Gtk.EventControllerKey, keyval: int, _keycode: int, state: Gdk.ModifierType) -> bool:
        if keyval == Gdk.KEY_Escape:
            self._selected = []
            self._reset_tool()
            self._drag = None
            self._redraw()
            return True
        if keyval in {Gdk.KEY_Delete, Gdk.KEY_BackSpace}:
            self._delete_selection()
            return True
        deltas = {Gdk.KEY_Left: (-1, 0), Gdk.KEY_Right: (1, 0), Gdk.KEY_Up: (0, -1), Gdk.KEY_Down: (0, 1)}
        if keyval in deltas and self._selected:
            dx, dy = deltas[keyval]
            step = 24 if state & Gdk.ModifierType.SHIFT_MASK else 1
            self._nudge(dx * step, dy * step)
            return True
        return False

    def _nudge(self, dx: float, dy: float) -> None:
        for node_id in self._selected:
            if node_id in self._layout["cards"]:
                self._layout["cards"][node_id]["x"] += dx
                self._layout["cards"][node_id]["y"] += dy
            for shape in self._layout["shapes"]:
                if shape["id"] == node_id:
                    shape["x"] += dx
                    shape["y"] += dy
            for stroke in self._layout["strokes"]:
                if stroke["id"] == node_id:
                    stroke["points"] = [point + (dx if index % 2 == 0 else dy) for index, point in enumerate(stroke["points"])]
        self._commit()
        self._redraw()

    def _delete_selection(self) -> None:
        card_ids = {row.id for row in self._children()}
        for node_id in self._selected:
            if node_id in card_ids:
                self._callbacks.on_delete_card(node_id)
                self._layout["cards"].pop(node_id, None)
        self._layout["shapes"] = [shape for shape in self._layout["shapes"] if shape["id"] not in self._selected]
        self._layout["strokes"] = [stroke for stroke in self._layout["strokes"] if stroke["id"] not in self._selected]
        self._selected = []
        self._commit()
        self._redraw()

    def _z_order(self, *, front: bool) -> None:
        for node_id in self._selected:
            for collection in (self._layout["shapes"], self._layout["strokes"]):
                for item in list(collection):
                    if item["id"] == node_id:
                        collection.remove(item)
                        if front:
                            collection.append(item)
                        else:
                            collection.insert(0, item)
        self._commit()
        self._redraw()

    def _open_selected_card(self) -> None:
        for node_id in self._selected:
            if self._store.node(self._workspace_id, node_id) is not None:
                self._callbacks.on_open_node(node_id)
                return

    def _apply_color(self, dropdown: Gtk.DropDown, _param: object) -> None:
        selected = dropdown.get_selected()
        if selected >= len(_COLORS):
            return
        self._color = _COLORS[selected]
        color = None if self._color == "default" else self._color
        for row in self._children():
            if row.id in self._selected:
                self._callbacks.on_card_color(row.id, color)
        for shape in self._layout["shapes"]:
            if shape["id"] in self._selected:
                if color is None:
                    shape.pop("color", None)
                else:
                    shape["color"] = color
        for stroke in self._layout["strokes"]:
            if stroke["id"] in self._selected:
                if color is None:
                    stroke.pop("color", None)
                else:
                    stroke["color"] = color
        self._commit()
        self._redraw()

    def _apply_width(self, dropdown: Gtk.DropDown, _param: object) -> None:
        widths = (2, 4, 8, 12)
        selected = dropdown.get_selected()
        if selected >= len(widths):
            return
        self._width = widths[selected]
        for shape in self._layout["shapes"]:
            if shape["id"] in self._selected:
                shape["strokeWidth"] = self._width
        for stroke in self._layout["strokes"]:
            if stroke["id"] in self._selected:
                stroke["width"] = self._width
        self._commit()
        self._redraw()

    def _align_selection(self, dropdown: Gtk.DropDown, _param: object) -> None:
        selected = dropdown.get_selected()
        if selected >= 8:
            return
        boxes = []
        for row in self._children():
            if row.id in self._selected:
                geometry = self._layout["cards"].get(row.id) or self._auto_slot(self._children().index(row))
                boxes.append({"id": row.id, **geometry})
        boxes.extend({"id": shape["id"], **shape_bounds(shape)} for shape in self._layout["shapes"] if shape["id"] in self._selected)
        if selected < 6:
            modes = ("left", "centerX", "right", "top", "centerY", "bottom")
            changes = align_boxes(boxes, modes[selected])
        else:
            changes = distribute_boxes(boxes, "horizontal" if selected == 6 else "vertical")
        for node_id, point in changes.items():
            if node_id in self._layout["cards"]:
                self._layout["cards"][node_id].update(point)
            for shape in self._layout["shapes"]:
                if shape["id"] == node_id:
                    shape.update(point)
        self._commit()
        self._redraw()

    def _context_menu(self, gesture: Gtk.GestureClick, _n_press: int, x: float, y: float) -> None:
        selected = self._object_at(*self._world(x, y))
        if selected is not None and selected not in self._selected:
            self._selected = [selected]
        self._redraw()
        popover = Gtk.Popover()
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4, margin_top=6, margin_bottom=6, margin_start=6, margin_end=6)
        for label, callback in (("Delete", self._delete_selection), ("Bring to front", lambda: self._z_order(front=True)), ("Send to back", lambda: self._z_order(front=False))):
            button = Gtk.Button(label=label)
            button.connect("clicked", lambda _button, fn=callback: (fn(), popover.popdown()))
            box.append(button)
        popover.set_child(box)
        popover.set_parent(self._area)
        rectangle = Gdk.Rectangle()
        rectangle.x, rectangle.y, rectangle.width, rectangle.height = int(x), int(y), 1, 1
        popover.set_pointing_to(rectangle)
        popover.popup()

    def _prompt_text(self, x: float, y: float) -> None:
        dialog = Adw.Dialog(title="Add whiteboard text", content_width=360)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10, margin_top=16, margin_bottom=16, margin_start=16, margin_end=16)
        entry = Gtk.Entry(placeholder_text="Text", activates_default=True)
        button = Gtk.Button(label="Add text", css_classes=["suggested-action"])
        box.append(entry)
        box.append(button)
        dialog.set_child(box)

        def add(*_args: object) -> None:
            label = entry.get_text().strip()
            if label:
                self._layout["shapes"].append(
                    {
                        "id": new_uuid7(),
                        "kind": "text",
                        "x": x,
                        "y": y,
                        "w": 160.0,
                        "h": 48.0,
                        "label": label,
                        **({"color": self._color} if self._color != "default" else {}),
                        "strokeWidth": self._width,
                    }
                )
                self._commit()
                self._redraw()
            dialog.close()
            self._reset_tool()

        entry.connect("activate", add)
        button.connect("clicked", add)
        dialog.present(self)

    def _edit_card(self, node_id: str) -> None:
        row = self._store.node(self._workspace_id, node_id)
        if row is None:
            return
        self._editor_card = node_id
        while child := self._editor_box.get_first_child():
            self._editor_box.remove(child)
        model = build_rich_model(row.content, resolve_name=lambda _target: None)
        buffer = Gtk.TextBuffer()
        buffer.set_text(model.text, -1)
        view = Gtk.TextView(buffer=buffer, wrap_mode=Gtk.WrapMode.WORD_CHAR)
        save = Gtk.Button(label="Save card text", halign=Gtk.Align.END)
        save.connect(
            "clicked",
            lambda _button: self._save_card_text(node_id, model.spans, buffer),
        )
        self._editor_box.append(view)
        self._editor_box.append(save)
        self._editor_box.set_visible(True)
        view.grab_focus()

    def _save_card_text(self, node_id: str, spans: tuple, buffer: Gtk.TextBuffer) -> None:
        text = buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), True)
        self._callbacks.on_card_content(node_id, tokens_from_rich_buffer(text, spans))
        self._editor_box.set_visible(False)
        self._editor_card = None
