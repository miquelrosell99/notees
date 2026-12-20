"""Native RR5 recurrence editor with full refinement and exception controls."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.core.protocol.recurrence import RECURRENCE_WEEKDAYS, RecurrenceRule
from notees_gtk.ui.recurrence_editor import parse_rule_text, recurrence_metadata, recurrence_text

__all__ = ["RecurrenceDialog"]


class RecurrenceDialog(Adw.Dialog):
    def __init__(
        self,
        *,
        rule: RecurrenceRule | None,
        metadata: dict[str, Any] | None,
        on_save: Callable[[str, dict[str, Any]], None],
        on_clear: Callable[[], None],
    ) -> None:
        super().__init__(title="Repeat task", content_width=480, content_height=560)
        self._rule = rule
        self._metadata = metadata
        self._on_save = on_save
        self._on_clear = on_clear
        toolbar = Adw.ToolbarView()
        header = Adw.HeaderBar()
        toolbar.add_top_bar(header)
        body = Gtk.Box(
            orientation=Gtk.Orientation.VERTICAL,
            spacing=10,
            margin_top=14,
            margin_bottom=14,
            margin_start=14,
            margin_end=14,
        )
        body.append(Gtk.Label(label="Frequency", xalign=0))
        self._freq = Gtk.DropDown.new_from_strings(["Daily", "Weekly", "Monthly", "Yearly"])
        self._freq.set_selected(("daily", "weekly", "monthly", "yearly").index(rule.freq) if rule else 1)
        self._freq.connect("notify::selected", self._update_refinements)
        body.append(self._freq)
        interval_row = Gtk.Box(spacing=8)
        interval_row.append(Gtk.Label(label="Every", xalign=0, hexpand=True))
        self._interval = Gtk.SpinButton.new_with_range(1, 999, 1)
        self._interval.set_value(rule.interval if rule else 1)
        interval_row.append(self._interval)
        body.append(interval_row)
        self._weekdays = Gtk.FlowBox(selection_mode=Gtk.SelectionMode.NONE, max_children_per_line=7)
        self._day_buttons: dict[str, Gtk.CheckButton] = {}
        for day in RECURRENCE_WEEKDAYS:
            button = Gtk.CheckButton(label=day, active=bool(rule and rule.byday and day in rule.byday))
            self._day_buttons[day] = button
            self._weekdays.append(button)
        body.append(self._weekdays)
        self._monthday = Gtk.Entry(placeholder_text="Month days, e.g. 1,15,31")
        if rule and rule.bymonthday:
            self._monthday.set_text(",".join(str(day) for day in rule.bymonthday))
        body.append(self._monthday)
        self._end_mode = Gtk.DropDown.new_from_strings(["No end", "Count", "Until"])
        self._end_mode.set_selected(1 if rule and rule.count is not None else 2 if rule and rule.until else 0)
        self._end_mode.connect("notify::selected", self._update_end)
        body.append(self._end_mode)
        self._count = Gtk.SpinButton.new_with_range(1, 999999, 1)
        self._count.set_value(rule.count if rule and rule.count else 1)
        body.append(self._count)
        self._until = Gtk.Entry(placeholder_text="Until YYYY-MM-DD")
        if rule and rule.until:
            self._until.set_text(rule.until)
        body.append(self._until)
        self._exdates = Gtk.Entry(placeholder_text="Excluded days, comma-separated YYYY-MM-DD")
        if metadata and metadata.get("exdates"):
            self._exdates.set_text(",".join(metadata["exdates"]))
        body.append(self._exdates)
        self._error = Gtk.Label(xalign=0, wrap=True, css_classes=["error"])
        body.append(self._error)
        actions = Gtk.Box(spacing=6)
        clear = Gtk.Button(label="Remove repeat")
        clear.connect("clicked", lambda _button: self._clear_and_close())
        actions.append(clear)
        spacer = Gtk.Label(hexpand=True)
        actions.append(spacer)
        save = Gtk.Button(label="Apply", css_classes=["suggested-action"])
        save.connect("clicked", self._save)
        actions.append(save)
        body.append(actions)
        toolbar.set_content(body)
        self.set_child(toolbar)
        self._update_refinements()
        self._update_end()

    def _update_refinements(self, *_args: object) -> None:
        freq = ("daily", "weekly", "monthly", "yearly")[self._freq.get_selected()]
        self._weekdays.set_visible(freq == "weekly")
        self._monthday.set_visible(freq == "monthly")

    def _update_end(self, *_args: object) -> None:
        mode = self._end_mode.get_selected()
        self._count.set_visible(mode == 1)
        self._until.set_visible(mode == 2)

    def _save(self, _button: Gtk.Button) -> None:
        try:
            byday = tuple(day for day, button in self._day_buttons.items() if button.get_active()) or None
            raw_monthdays = self._monthday.get_text().strip()
            bymonthday = tuple(sorted({int(day) for day in raw_monthdays.split(",") if day.strip()})) or None
            mode = self._end_mode.get_selected()
            rule = RecurrenceRule(
                freq=("daily", "weekly", "monthly", "yearly")[self._freq.get_selected()],
                interval=int(self._interval.get_value()),
                byday=byday if self._weekdays.get_visible() else None,
                bymonthday=bymonthday if self._monthday.get_visible() else None,
                count=int(self._count.get_value()) if mode == 1 else None,
                until=self._until.get_text().strip() if mode == 2 else None,
            )
            text = recurrence_text(rule)
            parse_rule_text(text)
            metadata = recurrence_metadata(
                self._metadata,
                exdates=self._exdates.get_text(),
                until=self._until.get_text() if mode == 2 else "",
            )
        except ValueError as exc:
            self._error.set_text(str(exc))
            return
        self._on_save(text, metadata)
        self.close()

    def _clear_and_close(self) -> None:
        self._on_clear()
        self.close()
