"""Native class and typed-property context panel."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.data.store import EffectiveProperty, NodeRow
from notees_gtk.ui.context_model import format_property_value, number_value

__all__ = ["NodeContextPanel"]


class NodeContextPanel(Gtk.Box):
    """Edit class membership context and effective typed values for one node."""

    def __init__(
        self,
        *,
        on_open_node: Callable[[str], None],
        on_property_edit: Callable[[EffectiveProperty, Any], None],
        on_error: Callable[[str], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin_top=18, margin_bottom=18, margin_start=18, margin_end=18)
        self._on_open_node = on_open_node
        self._on_property_edit = on_property_edit
        self._on_error = on_error
        self._updating = False

    def show_node(
        self,
        row: NodeRow,
        properties: Sequence[EffectiveProperty],
        *,
        class_names: Mapping[str, str],
        option_labels: Mapping[str, Mapping[str, str]],
        resolve_name: Callable[[str], str | None],
    ) -> None:
        """Rebuild the panel from the effective read model."""
        self._updating = True
        while child := self.get_first_child():
            self.remove(child)

        classes = Adw.PreferencesGroup(title="Classes", visible=bool(row.class_ids))
        self.append(classes)
        for class_id in row.class_ids:
            button = Gtk.Button(label=class_names.get(class_id, class_id), halign=Gtk.Align.START)
            button.add_css_class("flat")
            button.connect("clicked", lambda _button, node_id=class_id: self._on_open_node(node_id))
            classes.add(button)

        group = Adw.PreferencesGroup(title=f"Properties · {len(properties)}")
        self.append(group)
        if not properties:
            empty = Gtk.Label(label="No class properties on this node.", xalign=0, wrap=True)
            empty.add_css_class("dim-label")
            group.add(empty)
        for prop in properties:
            group.add(self._property_row(prop, option_labels, resolve_name))
        self._updating = False

    def _property_row(
        self,
        prop: EffectiveProperty,
        option_labels: Mapping[str, Mapping[str, str]],
        resolve_name: Callable[[str], str | None],
    ) -> Gtk.Widget:
        schema = prop.schema
        if schema is None:
            row = Adw.ActionRow(title=prop.property_schema_id, subtitle=format_property_value(prop, resolve_name=resolve_name))
            return row
        title = schema.name + (f" {prop.idx + 1}" if schema.multi else "")
        if schema.type in {"text", "number"}:
            row = Adw.ActionRow(title=title)
            entry = Gtk.Entry(text="" if prop.value is None else str(prop.value), hexpand=True, valign=Gtk.Align.CENTER)
            entry.connect("activate", self._on_text_applied, prop)
            apply_button = Gtk.Button(label="Apply", valign=Gtk.Align.CENTER, tooltip_text=f"Save {schema.name}")
            apply_button.connect("clicked", lambda _button, p=prop, e=entry: self._on_text_applied(e, p))
            row.add_suffix(entry)
            row.add_suffix(apply_button)
            return row
        if schema.type == "boolean":
            row = Adw.SwitchRow(title=title, active=bool(prop.value))
            row.connect("notify::active", self._on_boolean_changed, prop)
            return row
        if schema.type == "select":
            options = list((option_labels.get(prop.property_schema_id) or {}).items())
            if not options:
                fallback = format_property_value(prop, resolve_name=resolve_name)
                options = [(str(prop.value), fallback)] if prop.value is not None else [("", "Empty")]
            labels = Gtk.StringList()
            for _option_id, label in options:
                labels.append(label)
            selected = next((index for index, (option_id, _label) in enumerate(options) if option_id == prop.value), 0)
            row = Adw.ActionRow(title=title)
            dropdown = Gtk.DropDown(model=labels, selected=selected, valign=Gtk.Align.CENTER)
            dropdown.connect("notify::selected", self._on_select_changed, prop, options)
            row.add_suffix(dropdown)
            return row

        subtitle = format_property_value(prop, resolve_name=resolve_name, option_labels=option_labels)
        if prop.source == "default":
            subtitle = f"{subtitle} · derived default"
        if not prop.eligible:
            subtitle = f"{subtitle} · out of scope"
        row = Adw.ActionRow(title=title, subtitle=subtitle)
        target = _reference_target(prop.value)
        if target is not None:
            button = Gtk.Button(label="Open", valign=Gtk.Align.CENTER)
            button.connect("clicked", lambda _button, node_id=target: self._on_open_node(node_id))
            row.add_suffix(button)
        return row

    def _on_text_applied(self, _row: Gtk.Entry, prop: EffectiveProperty) -> None:
        if self._updating:
            return
        text = _row.get_text()
        try:
            value: Any = number_value(text) if prop.schema is not None and prop.schema.type == "number" else text
        except ValueError:
            self._on_error("Enter a finite number")
            return
        self._on_property_edit(prop, value)

    def _on_boolean_changed(self, row: Adw.SwitchRow, _param: object, prop: EffectiveProperty) -> None:
        if not self._updating:
            self._on_property_edit(prop, row.get_active())

    def _on_select_changed(
        self,
        dropdown: Gtk.DropDown,
        _param: object,
        prop: EffectiveProperty,
        options: list[tuple[str, str]],
    ) -> None:
        if self._updating:
            return
        index = int(dropdown.get_selected())
        if 0 <= index < len(options):
            self._on_property_edit(prop, options[index][0])


def _reference_target(value: Any) -> str | None:
    if isinstance(value, Mapping) and isinstance(value.get("nodeId"), str):
        return str(value["nodeId"])
    return None
