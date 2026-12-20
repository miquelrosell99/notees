"""Native class-definition, extends, and property-binding editor."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.data.store import ClassPropertyBinding, NodeRow, PropertySchemaSummary

__all__ = ["ClassDefinitionPanel"]


class ClassDefinitionPanel(Gtk.Box):
    """Edit one class and its direct property bindings."""

    def __init__(
        self,
        *,
        on_class_update: Callable[[dict[str, Any]], None],
        on_extends: Callable[[tuple[str, ...]], None],
        on_binding: Callable[[str, str, bool], None],
        on_schema_update: Callable[[str, dict[str, Any]], None],
        on_bind_schema: Callable[[str], None],
        on_error: Callable[[str], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=18)
        self._on_class_update = on_class_update
        self._on_extends = on_extends
        self._on_binding = on_binding
        self._on_schema_update = on_schema_update
        self._on_bind_schema = on_bind_schema
        self._on_error = on_error
        self._updating = False

    def show_class(
        self,
        row: NodeRow,
        *,
        display_template: str | None,
        schemas: Sequence[PropertySchemaSummary],
        bindings: Sequence[ClassPropertyBinding],
        extends: Sequence[str],
        class_candidates: Sequence[tuple[str, str]],
    ) -> None:
        self._updating = True
        while child := self.get_first_child():
            self.remove(child)
        chrome = Adw.PreferencesGroup(title="Class definition")
        self.append(chrome)
        template = Gtk.Entry(text=display_template or "", placeholder_text="Display template")
        description = Gtk.Entry(text=row.description or "", placeholder_text="Description")
        icon = Gtk.Entry(text=row.icon or "", placeholder_text="Icon name")
        color = Gtk.Entry(text=row.color or "", placeholder_text="Color preset or #RRGGBB")
        block = Adw.SwitchRow(title="Parentless members render as blocks", active=row.parentless_role == "block")
        save = Gtk.Button(label="Save class", halign=Gtk.Align.END)
        save.connect(
            "clicked",
            lambda _button: self._on_class_update(
                {
                    "displayTemplate": template.get_text(),
                    "description": description.get_text(),
                    "icon": icon.get_text() or None,
                    "color": color.get_text() or None,
                    "parentlessRole": "block" if block.get_active() else "page",
                }
            ),
        )
        inherit = Gtk.Button(label="Inherit display template", halign=Gtk.Align.START)
        inherit.connect("clicked", lambda _button: self._on_class_update({"displayTemplate": None}))
        for widget in (template, description, icon, color, block, save, inherit):
            chrome.add(widget)

        extends_group = Adw.PreferencesGroup(title="Extends")
        self.append(extends_group)
        switches: dict[str, Adw.SwitchRow] = {}
        for class_id, label in class_candidates:
            if class_id == row.id:
                continue
            switch = Adw.SwitchRow(title=label, active=class_id in extends)
            switches[class_id] = switch
            extends_group.add(switch)
        save_extends = Gtk.Button(label="Save extends", halign=Gtk.Align.END)
        save_extends.connect(
            "clicked",
            lambda _button: self._on_extends(tuple(class_id for class_id, switch in switches.items() if switch.get_active())),
        )
        extends_group.add(save_extends)

        binding_map = {binding.property_schema_id: binding for binding in bindings}
        definitions = Adw.PreferencesGroup(title=f"Property definitions · {len(bindings)}")
        self.append(definitions)
        for schema in schemas:
            binding = binding_map.get(schema.id)
            if binding is None:
                continue
            definitions.add(self._schema_row(schema, binding))
        unbound = [(schema.id, schema.name) for schema in schemas if schema.id not in binding_map]
        if unbound:
            picker = Adw.ExpanderRow(title="Bind property", subtitle=f"{len(unbound)} available")
            for schema_id, label in unbound:
                option = Adw.ActionRow(title=label)
                button = Gtk.Button(label="Bind", valign=Gtk.Align.CENTER)
                button.connect("clicked", lambda _button, target=schema_id: self._on_bind_schema(target))
                option.add_suffix(button)
                picker.add_row(option)
            definitions.add(picker)
        self._updating = False

    def _schema_row(self, schema: PropertySchemaSummary, binding: ClassPropertyBinding) -> Adw.ExpanderRow:
        row = Adw.ExpanderRow(title=schema.name, subtitle=f"{schema.type} · {binding.class_id}")
        for title, field, active in (
            ("Bound", "active", binding.active),
            ("Pinned", "pinned", binding.pinned),
            ("Show in node rows", "showInNodeRows", binding.show_in_node_rows),
        ):
            switch = Adw.SwitchRow(title=title, active=active)
            switch.connect("notify::active", self._on_binding_changed, schema.id, field)
            row.add_row(switch)
        name = Gtk.Entry(text=schema.name, placeholder_text="Property name")
        options = Gtk.Entry(text=", ".join(label for _id, label in schema.options), placeholder_text="Options, comma separated")
        default = Gtk.Entry(text=_default_text(schema), placeholder_text="Default (optional)")
        multi = Adw.SwitchRow(title="Multiple values", active=schema.multi)
        save = Gtk.Button(label="Save property schema", halign=Gtk.Align.END)
        save.connect("clicked", self._save_schema, schema, name, options, default, multi)
        for widget in (name, options, default, multi, save):
            row.add_row(widget)
        return row

    def _on_binding_changed(self, switch: Adw.SwitchRow, _param: object, schema_id: str, field: str) -> None:
        if not self._updating:
            self._on_binding(schema_id, field, switch.get_active())

    def _save_schema(
        self,
        _button: Gtk.Button,
        schema: PropertySchemaSummary,
        name: Gtk.Entry,
        options: Gtk.Entry,
        default: Gtk.Entry,
        multi: Adw.SwitchRow,
    ) -> None:
        labels = [label.strip() for label in options.get_text().split(",") if label.strip()]
        existing = {label: option_id for option_id, label in schema.options}
        option_payload = [{"id": existing.get(label) or new_uuid7(), "label": label} for label in labels]
        try:
            default_value = _coerce_default(schema, default.get_text().strip(), option_payload)
        except ValueError as exc:
            self._on_error(str(exc))
            return
        fields: dict[str, Any] = {
            "name": name.get_text().strip(),
            "multi": multi.get_active(),
            "defaultValue": default_value,
        }
        if schema.type in {"select", "multi_select"}:
            fields["options"] = option_payload
        self._on_schema_update(schema.id, fields)


def _default_text(schema: PropertySchemaSummary) -> str:
    value = schema.default_value
    if value is None:
        return ""
    labels = dict(schema.options)
    if schema.type == "multi_select" and isinstance(value, list):
        return ", ".join(labels.get(str(item), str(item)) for item in value)
    if schema.type == "select":
        return labels.get(str(value), str(value))
    if schema.type == "boolean":
        return "true" if value else "false"
    return str(value)


def _coerce_default(schema: PropertySchemaSummary, raw: str, options: Sequence[Mapping[str, str]]) -> Any:
    if not raw:
        return None
    if schema.type == "number":
        return float(raw)
    if schema.type == "boolean":
        if raw.casefold() not in {"true", "false"}:
            raise ValueError("Boolean default must be true or false")
        return raw.casefold() == "true"
    if schema.type == "select":
        matches = [option["id"] for option in options if option["label"] == raw]
        if not matches:
            raise ValueError("Select default must name one option")
        return matches[0]
    if schema.type == "multi_select":
        labels = raw.split(",")
        by_label = {option["label"]: option["id"] for option in options}
        if any(label.strip() not in by_label for label in labels):
            raise ValueError("Every multi-select default must name an option")
        return [by_label[label.strip()] for label in labels]
    if schema.type in {"datetime", "object", "asset"}:
        return None
    return raw
