"""Native month calendar with real date-chain navigation."""

from __future__ import annotations

import calendar
from collections.abc import Callable
from datetime import date

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gtk

from notees_gtk.core.protocol.dates import day_node_id

__all__ = ["CalendarHubView"]


class CalendarHubView(Gtk.Box):
    """Month grid with previous/today/next controls and day activation."""

    def __init__(self, *, on_open_day: Callable[[str], None]) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=18, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        self._on_open_day = on_open_day
        self._year = date.today().year
        self._month = date.today().month
        header = Gtk.Box(spacing=12)
        previous = Gtk.Button(icon_name="go-previous-symbolic", tooltip_text="Previous month")
        previous.connect("clicked", lambda *_args: self._shift_month(-1))
        header.append(previous)
        self._title = Gtk.Label(xalign=0, hexpand=True)
        self._title.add_css_class("title-2")
        header.append(self._title)
        today = Gtk.Button(label="Today")
        today.connect("clicked", lambda *_args: self._open_day(date.today().isoformat()))
        header.append(today)
        following = Gtk.Button(icon_name="go-next-symbolic", tooltip_text="Next month")
        following.connect("clicked", lambda *_args: self._shift_month(1))
        header.append(following)
        self.append(header)
        self._grid = Gtk.Grid(column_spacing=6, row_spacing=6, column_homogeneous=True)
        self.append(self._grid)
        self._render()

    def _shift_month(self, delta: int) -> None:
        index = self._year * 12 + self._month - 1 + delta
        self._year, self._month = divmod(index, 12)
        self._month += 1
        self._render()

    def _open_day(self, iso_day: str) -> None:
        self._on_open_day(day_node_id(iso_day))

    def _render(self) -> None:
        self._title.set_text(f"{calendar.month_name[self._month]} {self._year}")
        while child := self._grid.get_first_child():
            self._grid.remove(child)
        for column, name in enumerate(("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")):
            label = Gtk.Label(label=name, xalign=0.5)
            label.add_css_class("dim-label")
            self._grid.attach(label, column, 0, 1, 1)
        today = date.today()
        for row, week in enumerate(calendar.Calendar(firstweekday=0).monthdayscalendar(self._year, self._month), start=1):
            for column, day_number in enumerate(week):
                if day_number == 0:
                    continue
                button = Gtk.Button(label=str(day_number))
                iso = date(self._year, self._month, day_number).isoformat()
                button.connect("clicked", lambda *_args, day=iso: self._open_day(day))
                if date(self._year, self._month, day_number) == today:
                    button.add_css_class("suggested-action")
                self._grid.attach(button, column, row, 1, 1)
        self._grid.show()
