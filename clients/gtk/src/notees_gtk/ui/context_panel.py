"""Native class and typed-property context panel."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from datetime import date
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.data.store import ClassPropertyBinding, EffectiveProperty, NodeRow, PropertySchemaSummary
from notees_gtk.ui.class_definition import ClassDefinitionPanel
from notees_gtk.ui.context_model import format_property_value, number_value
from notees_gtk.ui.metadata_ops import SchemaDraft
from notees_gtk.ui.page_sections import HistoryStarter, PageSections, SectionLoader
from notees_gtk.ui.page_toc import TocEntry
from notees_gtk.ui.schema_editor import SchemaCreateRow

__all__ = ["NodeContextPanel"]


class NodeContextPanel(Gtk.Box):
    """Edit class membership and every effective typed property family."""

    def __init__(
        self,
        *,
        on_open_node: Callable[[str], None],
        on_property_edit: Callable[[EffectiveProperty, Any], None],
        on_property_action: Callable[[str, EffectiveProperty], None],
        on_property_assign: Callable[[str], None],
        on_schema_create: Callable[[SchemaDraft], None],
        on_datetime_edit: Callable[[EffectiveProperty, str, str, str, str, bool], None],
        on_class_edit: Callable[[str, bool], None],
        on_class_reorder: Callable[[tuple[str, ...]], None],
        definition_panel: ClassDefinitionPanel,
        page_sections: PageSections,
        on_error: Callable[[str], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin_top=18, margin_bottom=18, margin_start=18, margin_end=18)
        self._on_open_node = on_open_node
        self._on_property_edit = on_property_edit
        self._on_property_action = on_property_action
        self._on_property_assign = on_property_assign
        self._on_schema_create = on_schema_create
        self._on_datetime_edit = on_datetime_edit
        self._on_class_edit = on_class_edit
        self._on_class_reorder = on_class_reorder
        self._definition_panel = definition_panel
        self._page_sections = page_sections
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
        available_classes: Sequence[tuple[str, str]] = (),
        available_properties: Sequence[PropertySchemaSummary] = (),
        reference_candidates: Sequence[tuple[str, str]] = (),
        class_candidates: Sequence[tuple[str, str]] = (),
        display_template: str | None = None,
        bindings: Sequence[ClassPropertyBinding] = (),
        extends: Sequence[str] = (),
        schema_definitions: Sequence[PropertySchemaSummary] = (),
        backlinks: SectionLoader | None = None,
        unlinked: SectionLoader | None = None,
        activity: Mapping[str, str] | None = None,
        comments: SectionLoader | None = None,
        history: HistoryStarter | None = None,
        toc: Sequence[TocEntry] = (),
    ) -> None:
        """Rebuild the panel from the effective read model."""
        self._updating = True
        while child := self.get_first_child():
            self.remove(child)

        if row.is_class:
            self._definition_panel.show_class(
                row,
                display_template=display_template,
                schemas=schema_definitions,
                bindings=bindings,
                extends=extends,
                class_candidates=class_candidates,
            )
            self.append(self._definition_panel)

        classes = Adw.PreferencesGroup(title="Classes")
        self.append(classes)
        if not row.class_ids:
            classes.add(Gtk.Label(label="No classes assigned.", xalign=0, wrap=True))
        for index, class_id in enumerate(row.class_ids):
            class_row = Adw.ActionRow(title=class_names.get(class_id, class_id))
            for delta, icon, tooltip in ((-1, "go-up-symbolic", "Move class up"), (1, "go-down-symbolic", "Move class down")):
                target_index = index + delta
                button = Gtk.Button(icon_name=icon, tooltip_text=tooltip, valign=Gtk.Align.CENTER)
                button.set_sensitive(0 <= target_index < len(row.class_ids))
                button.connect("clicked", self._on_class_move, index, target_index, row.class_ids)
                class_row.add_suffix(button)
            open_button = Gtk.Button(label="Open", valign=Gtk.Align.CENTER)
            open_button.connect("clicked", lambda _button, node_id=class_id: self._on_open_node(node_id))
            class_row.add_suffix(open_button)
            remove_button = Gtk.Button(icon_name="list-remove-symbolic", tooltip_text="Remove class", valign=Gtk.Align.CENTER)
            remove_button.connect("clicked", lambda _button, target=class_id: self._on_class_edit(target, False))
            class_row.add_suffix(remove_button)
            classes.add(class_row)
        if available_classes:
            classes.add(self._picker_row("Add class", available_classes, self._on_class_selected))

        group = Adw.PreferencesGroup(title=f"Properties · {len(properties)}")
        self.append(group)
        if not properties:
            group.add(Gtk.Label(label="No properties yet. Add one below.", xalign=0, wrap=True))
        for index, prop in enumerate(properties):
            group.add(self._property_row(prop, option_labels, resolve_name, reference_candidates))
            if prop.schema is not None and prop.schema.multi:
                next_prop = properties[index + 1] if index + 1 < len(properties) else None
                if next_prop is None or next_prop.property_schema_id != prop.property_schema_id:
                    empty = replace(prop, idx=prop.idx + 1, element_id="", value=None, source="assigned")
                    group.add(self._property_row(empty, option_labels, resolve_name, reference_candidates, new_value=True))
        if available_properties:
            picker = [(schema.id, schema.name) for schema in available_properties]
            group.add(self._picker_row("Add property", picker, self._on_property_selected))
        group.add(SchemaCreateRow(class_candidates=class_candidates, on_create=self._on_schema_create, on_error=self._on_error))
        self._page_sections.show_node(
            backlinks=backlinks or (lambda: ()),
            unlinked=unlinked or (lambda: ()),
            activity=activity or {},
            node_id=row.id,
            comments=comments or (lambda: ()),
            history=history or (lambda _done, _failed: None),
            toc=toc,
        )
        self._updating = False

    def _picker_row(
        self,
        title: str,
        options: Sequence[tuple[str, str]],
        on_selected: Callable[[str], None],
    ) -> Adw.ExpanderRow:
        row = Adw.ExpanderRow(title=title, subtitle=f"{len(options)} available")
        for option_id, label in options:
            option_row = Adw.ActionRow(title=label)
            button = Gtk.Button(label="Add", valign=Gtk.Align.CENTER)
            button.connect("clicked", lambda _button, target=option_id: on_selected(target))
            option_row.add_suffix(button)
            row.add_row(option_row)
        return row

    def _property_row(
        self,
        prop: EffectiveProperty,
        option_labels: Mapping[str, Mapping[str, str]],
        resolve_name: Callable[[str], str | None],
        reference_candidates: Sequence[tuple[str, str]],
        *,
        new_value: bool = False,
    ) -> Gtk.Widget:
        schema = prop.schema
        if schema is None:
            return Adw.ActionRow(title=prop.property_schema_id, subtitle=format_property_value(prop, resolve_name=resolve_name))
        title = schema.name + (" · new value" if new_value else f" {prop.idx + 1}" if schema.multi else "")
        row: Adw.ActionRow | Adw.ExpanderRow
        if schema.type in {"text", "email", "number"}:
            row = Adw.ActionRow(title=title)
            entry = Gtk.Entry(text="" if prop.value is None else str(prop.value), hexpand=True, valign=Gtk.Align.CENTER)
            entry.connect("activate", self._on_text_applied, prop)
            apply_button = Gtk.Button(label="Apply", valign=Gtk.Align.CENTER, tooltip_text=f"Save {schema.name}")
            apply_button.connect("clicked", lambda _button, p=prop, e=entry: self._on_text_applied(e, p))
            row.add_suffix(entry)
            row.add_suffix(apply_button)
        elif schema.type == "boolean":
            row = Adw.SwitchRow(title=title, active=bool(prop.value))
            row.connect("notify::active", self._on_boolean_changed, prop)
        elif schema.type == "select":
            options = list((option_labels.get(prop.property_schema_id) or {}).items())
            row = Adw.ExpanderRow(title=title, subtitle=format_property_value(prop, option_labels=option_labels))
            if not options:
                row.set_subtitle("No options defined")
            for option_id, label in options:
                option_row = Adw.ActionRow(title=label)
                select_button = Gtk.Button(label="Select", valign=Gtk.Align.CENTER)
                select_button.connect("clicked", lambda _button, p=prop, value=option_id: self._on_property_edit(p, value))
                option_row.add_suffix(select_button)
                row.add_row(option_row)
        elif schema.type == "multi_select":
            options = list((option_labels.get(prop.property_schema_id) or {}).items())
            row = Adw.ExpanderRow(title=title, subtitle=format_property_value(prop, option_labels=option_labels))
            selected_values = {str(item) for item in prop.value} if isinstance(prop.value, list) else set()
            for option_id, label in options:
                selected = option_id in selected_values
                option_row = Adw.SwitchRow(title=label, active=selected)
                option_row.connect("notify::active", self._on_multi_select_changed, prop, options, option_id)
                option_button = Gtk.Button(label="Remove" if selected else "Add", valign=Gtk.Align.CENTER)
                option_button.connect("clicked", self._on_multi_option_clicked, prop, options, option_id, not selected)
                option_row.add_suffix(option_button)
                row.add_row(option_row)
        elif schema.type == "datetime":
            row = self._datetime_row(prop, title)
        elif schema.type in {"object", "image", "asset"}:
            row = self._reference_row(prop, title, reference_candidates, resolve_name)
        else:
            row = Adw.ActionRow(title=title, subtitle=format_property_value(prop, resolve_name=resolve_name, option_labels=option_labels))
        if isinstance(row, Adw.ActionRow):
            if prop.source == "default":
                row.set_subtitle("Derived default")
            if not prop.eligible:
                row.set_subtitle("Out of scope · authored value preserved")
        if isinstance(row, Adw.ActionRow):
            row.add_suffix(self._lifecycle_button(prop))
        else:
            row.add_row(self._lifecycle_button(prop))
        if not prop.eligible:
            row.set_sensitive(False)
        return row

    def _reference_row(
        self,
        prop: EffectiveProperty,
        title: str,
        candidates: Sequence[tuple[str, str]],
        resolve_name: Callable[[str], str | None],
    ) -> Adw.ExpanderRow:
        current = _reference_target(prop.value)
        row = Adw.ExpanderRow(title=title, subtitle=(resolve_name(current) if current is not None else None) or "Empty")
        search = Gtk.SearchEntry(placeholder_text="Search nodes")
        results = Gtk.ListBox()

        def populate() -> None:
            while child := results.get_first_child():
                results.remove(child)
            query = search.get_text().strip().casefold()
            matches = [(node_id, label) for node_id, label in candidates if query in label.casefold()]
            for node_id, label in matches[:50]:
                option_row = Adw.ActionRow(title=label)
                select_button = Gtk.Button(label="Select", valign=Gtk.Align.CENTER)
                select_button.connect("clicked", lambda _button, p=prop, target=node_id: self._on_property_edit(p, {"nodeId": target}))
                option_row.add_suffix(select_button)
                results.append(option_row)
            if not matches:
                results.append(Gtk.Label(label="No matching nodes", xalign=0))

        search.connect("search-changed", lambda _entry: populate())
        populate()
        row.add_row(search)
        row.add_row(results)
        clear_button = Gtk.Button(label="Clear reference", halign=Gtk.Align.START)
        clear_button.connect("clicked", lambda _button: self._on_property_action("unset", prop))
        row.add_row(clear_button)
        if current is not None:
            open_button = Gtk.Button(label="Open current reference", halign=Gtk.Align.START)
            open_button.connect("clicked", lambda _button, node_id=current: self._on_open_node(node_id))
            row.add_row(open_button)
        return row

    def _lifecycle_button(self, prop: EffectiveProperty) -> Gtk.MenuButton:
        popover = Gtk.Popover()
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4, margin_top=6, margin_bottom=6, margin_start=6, margin_end=6)
        popover.set_child(box)
        for label, action in (("Empty property", "empty"), ("Remove this value", "unset"), ("Unassign property", "unassign")):
            button = Gtk.Button(label=label, halign=Gtk.Align.START)
            button.add_css_class("flat")
            button.set_sensitive(action != "unset" or prop.source == "authored")
            button.connect("clicked", self._on_lifecycle_clicked, action, prop, popover)
            box.append(button)
        return Gtk.MenuButton(icon_name="view-more-symbolic", tooltip_text="Property actions", popover=popover)

    def _datetime_row(self, prop: EffectiveProperty, title: str) -> Adw.ExpanderRow:
        start_day, start_time, end_day, end_time, is_range = _datetime_parts(prop.value)
        row = Adw.ExpanderRow(title=title, subtitle=format_property_value(prop))
        start = Gtk.Entry(text=start_day or date.today().isoformat(), placeholder_text="YYYY-MM-DD")
        start_time_entry = Gtk.Entry(text=start_time, placeholder_text="HH:MM (optional)")
        range_row = Adw.SwitchRow(title="Range", active=is_range)
        end = Gtk.Entry(text=end_day, placeholder_text="End YYYY-MM-DD (open when empty)")
        end_time_entry = Gtk.Entry(text=end_time, placeholder_text="End HH:MM (optional)")
        apply_button = Gtk.Button(label="Apply date", halign=Gtk.Align.END)
        apply_button.connect(
            "clicked",
            lambda _button: self._on_datetime_edit(
                prop,
                start.get_text().strip(),
                start_time_entry.get_text().strip(),
                end.get_text().strip(),
                end_time_entry.get_text().strip(),
                range_row.get_active(),
            ),
        )
        for widget in (start, start_time_entry, range_row, end, end_time_entry, apply_button):
            row.add_row(widget)
        return row

    def _on_lifecycle_clicked(self, _button: Gtk.Button, action: str, prop: EffectiveProperty, popover: Gtk.Popover) -> None:
        popover.popdown()
        self._on_property_action(action, prop)

    def _on_class_move(self, _button: Gtk.Button, index: int, target_index: int, class_ids: Sequence[str]) -> None:
        if not 0 <= target_index < len(class_ids):
            return
        reordered = list(class_ids)
        reordered.insert(target_index, reordered.pop(index))
        self._on_class_reorder(tuple(reordered))

    def _on_class_selected(self, class_id: str) -> None:
        self._on_class_edit(class_id, True)

    def _on_property_selected(self, schema_id: str) -> None:
        self._on_property_assign(schema_id)

    def _on_text_applied(self, entry: Gtk.Entry, prop: EffectiveProperty) -> None:
        if self._updating:
            return
        text = entry.get_text()
        try:
            value: Any = number_value(text) if prop.schema is not None and prop.schema.type == "number" else text
        except ValueError:
            self._on_error("Enter a finite number")
            return
        self._on_property_edit(prop, value)

    def _on_boolean_changed(self, row: Adw.SwitchRow, _param: object, prop: EffectiveProperty) -> None:
        if not self._updating:
            self._on_property_edit(prop, row.get_active())

    def _on_multi_option_clicked(
        self,
        _button: Gtk.Button,
        prop: EffectiveProperty,
        options: list[tuple[str, str]],
        option_id: str,
        select: bool,
    ) -> None:
        selected = {str(item) for item in prop.value} if isinstance(prop.value, list) else set()
        if select:
            selected.add(option_id)
        else:
            selected.discard(option_id)
        self._on_property_edit(prop, [candidate for candidate, _label in options if candidate in selected])

    def _on_multi_select_changed(
        self,
        switch: Adw.SwitchRow,
        _param: object,
        prop: EffectiveProperty,
        options: list[tuple[str, str]],
        option_id: str,
    ) -> None:
        if self._updating:
            return
        selected = {str(item) for item in prop.value} if isinstance(prop.value, list) else set()
        if switch.get_active():
            selected.add(option_id)
        else:
            selected.discard(option_id)
        self._on_property_edit(prop, [candidate for candidate, _label in options if candidate in selected])


def _reference_target(value: Any) -> str | None:
    if isinstance(value, Mapping) and isinstance(value.get("nodeId"), str):
        return str(value["nodeId"])
    return None


def _datetime_parts(value: Any) -> tuple[str, str, str, str, bool]:
    if not isinstance(value, Mapping):
        return "", "", "", "", False
    is_range = "start" in value
    start = value.get("start") if is_range else value
    end = value.get("end") if is_range else None
    start_day, start_time = _slot_parts(start)
    end_day, end_time = _slot_parts(end)
    return start_day, start_time, end_day, end_time, is_range


def _slot_parts(slot: Any) -> tuple[str, str]:
    if not isinstance(slot, Mapping):
        return "", ""
    node_id = str(slot.get("nodeId") or "")
    match = re.search(r"(\d{4})(\d{2})(\d{2})0000$", node_id)
    day = f"{match.group(1)}-{match.group(2)}-{match.group(3)}" if match else ""
    return day, str(slot.get("time") or "")
