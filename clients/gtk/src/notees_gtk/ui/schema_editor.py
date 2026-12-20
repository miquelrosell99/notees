"""Expandable native property-schema creation form."""

from __future__ import annotations

from collections.abc import Callable, Sequence

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.ui.metadata_ops import SchemaDraft

__all__ = ["SchemaCreateRow"]

_TYPES = (
    ("text", "Text"),
    ("number", "Number"),
    ("boolean", "Checkbox"),
    ("datetime", "Date"),
    ("email", "Email"),
    ("select", "Select"),
    ("multi_select", "Multi-select"),
    ("object", "Object"),
    ("asset", "Asset"),
)
_MULTI_TYPES = {"text", "select", "object", "asset"}


class SchemaCreateRow(Adw.ExpanderRow):
    """Collect a complete schema draft without modal or dropdown chrome."""

    def __init__(
        self,
        *,
        class_candidates: Sequence[tuple[str, str]],
        on_create: Callable[[SchemaDraft], None],
        on_error: Callable[[str], None],
    ) -> None:
        super().__init__(title="Create property schema", subtitle="All wire types and scope settings")
        self._on_create = on_create
        self._on_error = on_error
        self._property_type = "text"
        self._name = Gtk.Entry(placeholder_text="Property name")
        self.add_row(self._name)
        type_group = Adw.PreferencesGroup(title="Type")
        first: Gtk.ToggleButton | None = None
        self._multi = Adw.SwitchRow(title="Multiple values", active=False)
        self._options = Gtk.Entry(placeholder_text="Options, comma separated")
        self._default = Gtk.Entry(placeholder_text="Default (optional; select uses option labels)")
        self._precision = "day"
        self._precision_buttons: dict[str, Gtk.ToggleButton] = {}
        self._target_switches: list[Adw.SwitchRow] = []
        self._class_ids: dict[Adw.SwitchRow, str] = {}
        for property_type, label in _TYPES:
            button = Gtk.ToggleButton(label=label, halign=Gtk.Align.START)
            if first is None:
                first = button
                button.set_active(True)
            else:
                button.set_group(first)
            button.connect("toggled", self._on_type_changed, property_type)
            type_group.add(button)
        self.add_row(type_group)
        self.add_row(self._multi)
        self.add_row(self._options)
        self.add_row(self._default)
        precision_group = Adw.PreferencesGroup(title="Date precision")
        first_precision: Gtk.ToggleButton | None = None
        for precision, label in (("day", "Day"), ("month", "Month"), ("year", "Year")):
            button = Gtk.ToggleButton(label=label, halign=Gtk.Align.START)
            if first_precision is None:
                first_precision = button
                button.set_active(True)
            else:
                button.set_group(first_precision)
            button.connect("toggled", self._on_precision_changed, precision)
            self._precision_buttons[precision] = button
            precision_group.add(button)
        self.add_row(precision_group)
        self._scope_switches = self._class_selector("Scope classes · empty means global", class_candidates)
        self._target_switches = self._class_selector("Target classes · object, asset, and date", class_candidates)
        create = Gtk.Button(label="Create property", halign=Gtk.Align.END)
        create.add_css_class("suggested-action")
        create.connect("clicked", self._create)
        self.add_row(create)
        self._update_enabled()

    def _class_selector(self, title: str, candidates: Sequence[tuple[str, str]]) -> list[Adw.SwitchRow]:
        group = Adw.PreferencesGroup(title=title)
        switches: list[Adw.SwitchRow] = []
        for class_id, label in candidates:
            switch = Adw.SwitchRow(title=label, active=False)
            self._class_ids[switch] = class_id
            switches.append(switch)
            group.add(switch)
        self.add_row(group)
        return switches

    def _selected_classes(self, switches: Sequence[Adw.SwitchRow]) -> tuple[str, ...]:
        return tuple(self._class_ids[switch] for switch in switches if switch.get_active())

    def _on_type_changed(self, button: Gtk.ToggleButton, property_type: str) -> None:
        if button.get_active():
            self._property_type = property_type
            self._update_enabled()

    def _on_precision_changed(self, button: Gtk.ToggleButton, precision: str) -> None:
        if button.get_active():
            self._precision = precision

    def _update_enabled(self) -> None:
        self._multi.set_sensitive(self._property_type in _MULTI_TYPES)
        self._options.set_sensitive(self._property_type in {"select", "multi_select"})
        self._default.set_sensitive(self._property_type in {"text", "number", "boolean", "email", "select", "multi_select"})
        filtered = self._property_type in {"object", "asset", "datetime"}
        for switch in self._target_switches:
            switch.set_sensitive(filtered)
        for button in self._precision_buttons.values():
            button.set_sensitive(self._property_type == "datetime")

    def _create(self, _button: Gtk.Button) -> None:
        if not self._name.get_text().strip():
            self._on_error("Property name is required")
            return
        draft = SchemaDraft(
            name=self._name.get_text(),
            property_type=self._property_type,
            multi=self._multi.get_active() if self._property_type in _MULTI_TYPES else False,
            option_labels=tuple(label.strip() for label in self._options.get_text().split(",") if label.strip()),
            default_text=self._default.get_text(),
            scope_class_ids=self._selected_classes(self._scope_switches),
            target_class_ids=self._selected_classes(self._target_switches) if self._property_type in {"object", "asset", "datetime"} else (),
            date_precision=self._precision if self._property_type == "datetime" else None,
        )
        self._on_create(draft)
