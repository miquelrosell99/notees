"""The Tasks hub surface: the section panel (the date sweeps + the Review
queue + the Projects group) and the selected scope's task list.

The thin GTK chrome over the pure reads in :mod:`notees_gtk.core.tasks` —
the window computes the :class:`TasksHubModel` and feeds this widget;
nothing here touches the store. Mirrors the web Tasks hub
(``apps/web/src/features/classview/TasksHub.tsx`` — the master–detail
section panel) and the sibling Cards hub's chrome register
(``cards_hub.py``).

Row gestures ride the window's write seam: the checkbox and the direct
Status dropdown BOTH funnel through the one shared close/reopen command
(SCHEMA.md "Task management"), the postpone button through the Scheduled
rewrite. Every interactive element is a native focusable widget (keyboard
traversal + Space/Enter activation come free) and carries an accessible
label; the empty/loading/offline states are explicit.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk, Pango

from notees_gtk.core.tasks import (
    PROJECT_NONE_ID,
    TASK_SECTION_LABELS,
    TaskRowRecord,
    TasksHubModel,
)

__all__ = ["TasksHubView"]


def _date_label(day: str | None, time: str | None) -> str | None:
    """The row's date pill text: the ISO day plus the clock time when timed."""
    if day is None:
        return None
    return f"{day} {time}" if time is not None else day


class TasksHubView(Gtk.Box):
    """The hub's chrome: header, offline banner, section panel, task list."""

    def __init__(
        self,
        *,
        on_scope_selected: Callable[[str], None],
        on_toggle: Callable[[str, bool], None],
        on_status_selected: Callable[[str, str], None],
        on_postpone: Callable[[str], None],
        on_open: Callable[[str], None],
        on_capture: Callable[[], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        self._on_scope_selected = on_scope_selected
        self._on_toggle = on_toggle
        self._on_status_selected = on_status_selected
        self._on_postpone = on_postpone
        self._on_open = on_open
        self._updating = False
        self._status_options: tuple[tuple[str, str], ...] = ()
        self._rows_by_list_row: dict[Gtk.ListBoxRow, TaskRowRecord] = {}

        header = Gtk.Box(spacing=12)
        title = Gtk.Label(label="Tasks", xalign=0, hexpand=True)
        title.add_css_class("title-2")
        header.append(title)
        new_button = Gtk.Button(label="New task")
        new_button.add_css_class("suggested-action")
        new_button.update_property([Gtk.AccessibleProperty.LABEL], ["New task"])
        new_button.connect("clicked", lambda *_args: on_capture())
        header.append(new_button)
        self.append(header)

        # The offline state: the hub keeps reading the local mirror (the
        # offline-first contract) — the banner only says writes queue.
        self._offline_banner = Adw.Banner(title="Offline — changes sync when the server is reachable", revealed=False)
        self.append(self._offline_banner)

        body = Gtk.Box(spacing=18, hexpand=True, vexpand=True)
        self.append(body)

        # The section panel: the sweeps + Review, then the Projects group.
        panel = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, width_request=190)
        self._sections_list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE)
        self._sections_list.add_css_class("navigation-sidebar")
        self._sections_list.connect("row-selected", self._on_section_row_selected)
        panel.append(self._sections_list)
        projects_label = Gtk.Label(label="Projects", xalign=0, margin_top=12)
        projects_label.add_css_class("dim-label")
        panel.append(projects_label)
        self._projects_list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE)
        self._projects_list.add_css_class("navigation-sidebar")
        self._projects_list.connect("row-selected", self._on_project_row_selected)
        self._projects_empty = Gtk.Label(label="No projects", xalign=0)
        self._projects_empty.add_css_class("dim-label")
        panel.append(self._projects_list)
        panel.append(self._projects_empty)
        body.append(panel)

        content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, hexpand=True, vexpand=True)
        self._loading = Gtk.Label(label="Loading tasks…", xalign=0.5, vexpand=True)
        self._loading.add_css_class("dim-label")
        content.append(self._loading)
        self._empty_label = Gtk.Label(label="No tasks in this section.", xalign=0.5, vexpand=True)
        self._empty_label.add_css_class("dim-label")
        content.append(self._empty_label)
        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True)
        self._tasks_list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.SINGLE)
        # Enter/double-click opens the node; a single click only selects, so
        # the row gestures (checkbox, status, postpone) never navigate.
        self._tasks_list.set_activate_on_single_click(False)
        self._tasks_list.connect("row-activated", self._on_task_row_activated)
        scrolled.set_child(self._tasks_list)
        content.append(scrolled)
        body.append(content)

        self.show_loading()

    # ------------------------------------------------------------------ public

    def show_loading(self) -> None:
        """The pre-first-refresh state (the workspace has not synced yet)."""
        self._loading.set_visible(True)
        self._empty_label.set_visible(False)
        self._tasks_list.set_visible(False)

    def set_offline(self, offline: bool) -> None:
        """Reflect the sync reachability (reads keep working offline)."""
        self._offline_banner.set_revealed(offline)

    def show_hub(
        self,
        *,
        model: TasksHubModel,
        selected: str,
        titles: Mapping[str, str],
        project_names: Mapping[str, str],
        status_options: tuple[tuple[str, str], ...],
    ) -> None:
        """Render one hub refresh: the section/project badges, the selected
        scope's rows, and the per-row gestures."""
        self._loading.set_visible(False)
        self._status_options = status_options

        self._updating = True
        while child := self._sections_list.get_first_child():
            self._sections_list.remove(child)
        for section_id, count in model.section_counts:
            self._sections_list.append(self._scope_row(section_id, TASK_SECTION_LABELS[section_id], count))
        while child := self._projects_list.get_first_child():
            self._projects_list.remove(child)
        for project_id, count in model.project_buckets:
            label = "No project" if project_id == PROJECT_NONE_ID else project_names.get(project_id, project_id)
            self._projects_list.append(self._scope_row(f"project:{project_id}", label, count))
        self._projects_empty.set_visible(not model.project_buckets)
        self._select_scope_row(selected)
        self._updating = False

        while child := self._tasks_list.get_first_child():
            self._tasks_list.remove(child)
        self._rows_by_list_row = {}
        for record in model.rows:
            row = self._task_row(record, titles.get(record.id, record.id))
            self._rows_by_list_row[row] = record
            self._tasks_list.append(row)
        has_rows = bool(model.rows)
        self._empty_label.set_visible(not has_rows)
        self._tasks_list.set_visible(has_rows)

    # ----------------------------------------------------------------- private

    def _scope_row(self, key: str, label: str, count: int) -> Gtk.ListBoxRow:
        row = Gtk.ListBoxRow()
        row.scope_key = key  # type: ignore[attr-defined]
        box = Gtk.Box(spacing=6, margin_start=6, margin_end=6, margin_top=3, margin_bottom=3)
        row.set_child(box)
        name = Gtk.Label(label=label, xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END)
        box.append(name)
        badge = Gtk.Label(label=str(count), xalign=1)
        badge.add_css_class("dim-label")
        box.append(badge)
        return row

    def _select_scope_row(self, selected: str) -> None:
        for list in (self._sections_list, self._projects_list):
            child = list.get_first_child()
            while child is not None:
                if isinstance(child, Gtk.ListBoxRow) and getattr(child, "scope_key", None) == selected:
                    list.select_row(child)
                    return
                child = child.get_next_sibling()
        # A dangling selection (a stale project id) falls back to Today —
        # the model already rendered that scope.
        first = self._sections_list.get_row_at_index(0)
        today = self._sections_list.get_row_at_index(2)
        self._sections_list.select_row(today if today is not None else first)

    def _on_section_row_selected(self, _list: Gtk.ListBox, row: Gtk.ListBoxRow | None) -> None:
        if row is None or self._updating:
            return
        self._updating = True
        self._projects_list.unselect_all()
        self._updating = False
        self._on_scope_selected(str(row.scope_key))  # type: ignore[attr-defined]

    def _on_project_row_selected(self, _list: Gtk.ListBox, row: Gtk.ListBoxRow | None) -> None:
        if row is None or self._updating:
            return
        self._updating = True
        self._sections_list.unselect_all()
        self._updating = False
        self._on_scope_selected(str(row.scope_key))  # type: ignore[attr-defined]

    def _task_row(self, record: TaskRowRecord, title: str) -> Gtk.ListBoxRow:
        row = Gtk.ListBoxRow()
        box = Gtk.Box(spacing=12, margin_start=6, margin_end=6, margin_top=3, margin_bottom=3)
        row.set_child(box)

        checkbox = Gtk.CheckButton()
        checkbox.set_active(record.closed)
        checkbox.update_property([Gtk.AccessibleProperty.LABEL], ["Reopen task" if record.closed else "Close task"])
        checkbox.connect("toggled", self._on_checkbox_toggled, record.id)
        box.append(checkbox)

        name = Gtk.Label(label=title, xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END)
        if record.closed:
            name.add_css_class("dim-label")
        box.append(name)

        if self._status_options:
            labels = Gtk.StringList.new([label for _option_id, label in self._status_options])
            dropdown = Gtk.DropDown(model=labels)
            dropdown.update_property([Gtk.AccessibleProperty.LABEL], ["Task status"])
            current = next(
                (index for index, (_option_id, label) in enumerate(self._status_options) if label == record.status_label),
                None,
            )
            if current is not None:
                dropdown.set_selected(current)
            dropdown.connect("notify::selected", self._on_status_dropdown, record.id)
            box.append(dropdown)

        for day, time, prefix in (
            (record.scheduled_day, record.scheduled_time, "Scheduled"),
            (record.deadline_day, record.deadline_time, "Deadline"),
        ):
            text = _date_label(day, time)
            if text is None:
                continue
            pill = Gtk.Label(label=text)
            pill.add_css_class("dim-label")
            pill.update_property([Gtk.AccessibleProperty.LABEL], [f"{prefix} {text}"])
            box.append(pill)

        if record.postpone:
            postpone = Gtk.Button(label="Tomorrow")
            postpone.add_css_class("flat")
            postpone.set_tooltip_text("Push to tomorrow (Scheduled only)")
            postpone.update_property([Gtk.AccessibleProperty.LABEL], ["Push to tomorrow"])
            postpone.connect("clicked", self._on_postpone_clicked, record.id)
            box.append(postpone)
        return row

    def _on_checkbox_toggled(self, checkbox: Gtk.CheckButton, task_id: str) -> None:
        if self._updating:
            return
        self._on_toggle(task_id, checkbox.get_active())

    def _on_status_dropdown(self, dropdown: Gtk.DropDown, _pspec: object, task_id: str) -> None:
        if self._updating:
            return
        index = int(dropdown.get_selected())
        if 0 <= index < len(self._status_options):
            self._on_status_selected(task_id, self._status_options[index][0])

    def _on_postpone_clicked(self, _button: Gtk.Button, task_id: str) -> None:
        self._on_postpone(task_id)

    def _on_task_row_activated(self, _list: Gtk.ListBox, row: Gtk.ListBoxRow) -> None:
        record = self._rows_by_list_row.get(row)
        if record is not None:
            self._on_open(record.id)
