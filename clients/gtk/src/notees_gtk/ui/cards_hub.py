"""The Memorization-cards hub surface: bucket strip, algorithm selector,
and the plain member list.

The thin GTK chrome over the pure reads in :mod:`notees_gtk.core.cards` —
the window computes the buckets and feeds this widget; nothing here touches
the store. Mirrors the web Cards hub (``apps/web/src/features/classview/
CardBuckets.tsx`` — the Due/Fresh/Later strip — and the hub's algorithm
selector over the ``/api/me/prefs`` seam, owner ruling 2).
"""

from __future__ import annotations

from collections.abc import Callable, Mapping

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk, Pango

from notees_gtk.core.api import DEFAULT_CARDS_ALGORITHM, CardsAlgorithm
from notees_gtk.core.cards import CardBuckets

__all__ = ["CardsHubView"]

#: The selector entries in display order (index → algorithm), FSRS first as
#: the platform default.
_ALGORITHM_ENTRIES: tuple[tuple[str, CardsAlgorithm], ...] = (
    ("FSRS", "fsrs"),
    ("SM-2", "sm2"),
)


class CardsHubView(Gtk.Box):
    """The hub's chrome: header + selector, the buckets row, the member list."""

    def __init__(
        self,
        *,
        on_review: Callable[[list[str]], None],
        on_algorithm_selected: Callable[[CardsAlgorithm], None],
        on_open: Callable[[str], None],
        on_undo: Callable[[], None],
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        self._on_review = on_review
        self._on_algorithm_selected = on_algorithm_selected
        self._on_open = on_open
        self._updating_algorithm = False
        self._review_ids: list[str] = []
        self._filter_text = ""
        self._bucket_filter = "all"
        self._group_mode = "bucket"
        self._view_mode = "list"
        self._buckets: CardBuckets | None = None
        self._names: Mapping[str, str] = {}

        header = Gtk.Box(spacing=12)
        title = Gtk.Label(label="Memorization cards", xalign=0, hexpand=True)
        title.add_css_class("title-2")
        header.append(title)
        undo_button = Gtk.Button(icon_name="edit-undo-symbolic", tooltip_text="Undo")
        undo_button.connect("clicked", lambda _button: on_undo())
        header.append(undo_button)
        self._algorithm_dropdown = Gtk.DropDown(model=Gtk.StringList.new([label for label, _value in _ALGORITHM_ENTRIES]))
        self._algorithm_dropdown.connect("notify::selected", self._on_algorithm_changed)
        header.append(Gtk.Label(label="Scheduler:", xalign=1))
        header.append(self._algorithm_dropdown)
        self.append(header)
        self.append(Gtk.Separator())
        # The bare constructor leaves the dropdown WITHOUT a model (a dead
        # selector — GTK_INVALID_LIST_POSITION, notify::selected can never
        # fire): seed the entries and the platform default explicitly.
        self.set_algorithm(DEFAULT_CARDS_ALGORITHM)

        buckets_row = Gtk.Box(spacing=12)
        self._review_button = Gtk.Button()
        self._review_button.connect("clicked", self._on_review_clicked)
        buckets_row.append(self._review_button)
        self._fresh_label = Gtk.Label(xalign=0)
        self._fresh_label.add_css_class("dim-label")
        buckets_row.append(self._fresh_label)
        self._later_label = Gtk.Label(xalign=0)
        self._later_label.add_css_class("dim-label")
        buckets_row.append(self._later_label)
        self.append(buckets_row)
        filters = Gtk.Box(spacing=6)
        self._search = Gtk.SearchEntry(placeholder_text="Filter cards", hexpand=True)
        self._search.connect("search-changed", self._on_search_changed)
        filters.append(self._search)
        self._bucket_dropdown = Gtk.DropDown.new_from_strings(["All buckets", "Due", "Fresh", "Later"])
        self._bucket_dropdown.connect("notify::selected", self._on_bucket_filter_changed)
        filters.append(self._bucket_dropdown)
        self._group_dropdown = Gtk.DropDown.new_from_strings(["Bucket", "Title"])
        self._group_dropdown.connect("notify::selected", self._on_group_changed)
        filters.append(self._group_dropdown)
        self._view_dropdown = Gtk.DropDown.new_from_strings(["List", "Cards"])
        self._view_dropdown.connect("notify::selected", self._on_view_changed)
        filters.append(self._view_dropdown)
        self.append(filters)

        self._empty_label = Gtk.Label(label="No memorization cards in this workspace", xalign=0.5, vexpand=True)
        self._empty_label.add_css_class("dim-label")
        self.append(self._empty_label)

        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True)
        self._members = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        scrolled.set_child(self._members)
        self.append(scrolled)

    # ------------------------------------------------------------------ public

    def set_algorithm(self, algorithm: CardsAlgorithm) -> None:
        """Reflect an externally resolved algorithm (the login-time prefs
        fetch landing after the hub was built) without re-emitting."""
        self._updating_algorithm = True
        self._algorithm_dropdown.set_selected(self._algorithm_index(algorithm))
        self._updating_algorithm = False

    def show_hub(self, *, buckets: CardBuckets, names: Mapping[str, str], algorithm: CardsAlgorithm) -> None:
        """Render one hub refresh: the bucket strip, the member list (due,
        then fresh, then later — each row carrying its due-day label), and
        the selector state."""
        self.set_algorithm(algorithm)
        self._review_ids = [row.id for row in (*buckets.due, *buckets.fresh)]
        review_label = f"Review {len(buckets.due)} due"
        if buckets.fresh:
            review_label += f" · {len(buckets.fresh)} new"
        self._review_button.set_label(review_label)
        self._review_button.set_sensitive(bool(self._review_ids))
        self._fresh_label.set_label(f"{len(buckets.fresh)} fresh")
        self._later_label.set_label(f"{len(buckets.later)} later")

        self._buckets = buckets
        self._names = names
        self._render_members()

    def _on_search_changed(self, entry: Gtk.SearchEntry) -> None:
        self._filter_text = entry.get_text().strip().casefold()
        self._render_members()

    def _on_bucket_filter_changed(self, dropdown: Gtk.DropDown, _param: object) -> None:
        self._bucket_filter = ("all", "due", "fresh", "later")[dropdown.get_selected()]
        self._render_members()

    def _on_group_changed(self, dropdown: Gtk.DropDown, _param: object) -> None:
        self._group_mode = ("bucket", "title")[dropdown.get_selected()]
        self._render_members()

    def _on_view_changed(self, dropdown: Gtk.DropDown, _param: object) -> None:
        self._view_mode = ("list", "cards")[dropdown.get_selected()]
        self._render_members()

    def _render_members(self) -> None:
        buckets = self._buckets
        if buckets is None:
            return
        while child := self._members.get_first_child():
            self._members.remove(child)
        groups = [("Due", buckets.due), ("Fresh", buckets.fresh), ("Later", buckets.later)]
        rows = [
            (bucket, row)
            for bucket, records in groups
            for row in records
            if (self._bucket_filter == "all" or self._bucket_filter == bucket.casefold())
            and (not self._filter_text or self._filter_text in self._names.get(row.id, row.id).casefold())
        ]
        if self._group_mode == "title":
            rows.sort(key=lambda item: (self._names.get(item[1].id, item[1].id).casefold(), item[1].id))
        self._empty_label.set_visible(not rows)
        last_bucket = ""
        for bucket, row in rows:
            if self._group_mode == "bucket" and bucket != last_bucket:
                self._members.append(Adw.ActionRow(title=bucket, css_classes=["dim-label"]))
                last_bucket = bucket
            self._members.append(self._member_row(self._names.get(row.id, row.id), row.due, row.id))

    # ----------------------------------------------------------------- private

    def _algorithm_index(self, algorithm: CardsAlgorithm) -> int:
        for index, (_label, value) in enumerate(_ALGORITHM_ENTRIES):
            if value == algorithm:
                return index
        return 0

    def _on_algorithm_changed(self, *_args: object) -> None:
        if self._updating_algorithm:
            return
        index = int(self._algorithm_dropdown.get_selected())
        if 0 <= index < len(_ALGORITHM_ENTRIES):
            self._on_algorithm_selected(_ALGORITHM_ENTRIES[index][1])

    def _on_review_clicked(self, *_args: object) -> None:
        if self._review_ids:
            self._on_review(list(self._review_ids))

    def _member_row(self, name: str, due: str | None, node_id: str) -> Gtk.ListBoxRow:
        list_row = Gtk.ListBoxRow()
        if self._view_mode == "cards":
            list_row.add_css_class("card")
        box = Gtk.Box(spacing=12, margin_start=6, margin_end=6, margin_top=3, margin_bottom=3)
        list_row.set_child(box)
        name_label = Gtk.Label(label=name, xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END)
        box.append(name_label)
        due_label = Gtk.Label(label=due if due is not None else "—", xalign=1)
        due_label.add_css_class("dim-label")
        box.append(due_label)
        open_button = Gtk.Button(label="Open", valign=Gtk.Align.CENTER)
        open_button.connect("clicked", lambda _button: self._on_open(node_id))
        box.append(open_button)
        return list_row
