"""Live embed cards and cycle-safe recursive transclusion widgets."""

from __future__ import annotations

from collections.abc import Callable

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import GLib, Gtk

from notees_gtk.core.protocol.content import parse_content_ast, plaintext_excerpt
from notees_gtk.data.store import LocalStore, NodeRow
from notees_gtk.ui.ast_render import EmbedRefView

__all__ = ["EmbedWidget"]

_MODES = ("embed", "small_card", "wide_card")


class EmbedWidget(Gtk.Box):
    """Render one live embed target and refresh after every projection change."""

    def __init__(
        self,
        *,
        store: LocalStore,
        workspace_id: str,
        reference: EmbedRefView,
        on_open_node: Callable[[str], None],
        on_view: Callable[[str, int, str | None], None] | None,
        visited: frozenset[str] = frozenset(),
        depth: int = 0,
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self._store = store
        self._workspace_id = workspace_id
        self._reference = reference
        self._on_open_node = on_open_node
        self._on_view = on_view
        self._visited = visited
        self._depth = depth
        self._closed = False
        self._nested: list[EmbedWidget] = []
        self._unsubscribe = store.subscribe(self._schedule_refresh)
        self.connect("destroy", lambda _widget: self.close())
        self._render()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._unsubscribe()
        for widget in self._nested:
            widget.close()
        self._nested = []

    def _schedule_refresh(self) -> None:
        if not self._closed:
            GLib.idle_add(self._render)

    def _clear(self) -> None:
        for widget in self._nested:
            widget.close()
        self._nested = []
        while child := self.get_first_child():
            self.remove(child)

    def _render(self) -> bool:
        if self._closed:
            return False
        self._clear()
        target = self._store.node(self._workspace_id, self._reference.node_id)
        if target is None or not target.is_active:
            self.append(Gtk.Label(label=f"broken embed {self._reference.node_id}", xalign=0, wrap=True))
            return False
        if self._reference.node_id in self._visited:
            self.append(Gtk.Label(label=f"recursive embed {self._reference.node_id}", xalign=0, wrap=True))
            return False
        if self._depth >= 5:
            self.append(Gtk.Label(label=f"max embed depth {self._reference.node_id}", xalign=0, wrap=True))
            return False
        if self._reference.view == "embed":
            self.append(self._full(target))
        else:
            self.append(self._card(target))
        self.append(self._switcher())
        return False

    def _title(self, row: NodeRow) -> str:
        return row.content_plain.strip() or "Untitled"

    def _card(self, row: NodeRow) -> Gtk.Widget:
        text = self._title(row)
        if self._reference.view == "wide_card":
            excerpt = plaintext_excerpt(parse_content_ast(row.content))
            if len(excerpt) > 160:
                excerpt = excerpt[:160] + "…"
            text += f"\n{excerpt}" if excerpt else ""
        button = Gtk.Button(label=text, halign=Gtk.Align.START, tooltip_text=self._title(row))
        button.add_css_class("card")
        button.connect("clicked", lambda _button: self._on_open_node(row.id))
        return button

    def _full(self, row: NodeRow) -> Gtk.Widget:
        frame = Gtk.Frame()
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, margin_start=12, margin_end=12, margin_top=8, margin_bottom=8)
        title = Gtk.Button(label=self._title(row), halign=Gtk.Align.START, tooltip_text="Open embedded node")
        title.add_css_class("flat")
        title.connect("clicked", lambda _button: self._on_open_node(row.id))
        box.append(title)
        if row.content_plain.strip():
            content = Gtk.Label(label=row.content_plain, xalign=0, wrap=True, selectable=True)
            box.append(content)
        self._append_embed_tokens(box, row)
        children = self._store.children(self._workspace_id, row.id)
        if children:
            nested = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, margin_start=18)
            for child in children:
                nested.append(self._child(child))
            box.append(nested)
        frame.set_child(box)
        return frame

    def _child(self, row: NodeRow) -> Gtk.Widget:
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        title = Gtk.Button(label=self._title(row), halign=Gtk.Align.START)
        title.add_css_class("flat")
        title.connect("clicked", lambda _button: self._on_open_node(row.id))
        box.append(title)
        self._append_embed_tokens(box, row)
        for child in self._store.children(self._workspace_id, row.id):
            box.append(self._child(child))
        return box

    def _append_embed_tokens(self, box: Gtk.Box, row: NodeRow) -> None:
        for index, token in enumerate(parse_content_ast(row.content)):
            if not isinstance(token, dict) or token.get("type") != "embed_ref" or not isinstance(token.get("nodeId"), str):
                continue
            view = token.get("view", "embed")
            reference = EmbedRefView(
                node_id=token["nodeId"],
                view=view if view in _MODES else "embed",
                token_index=index,
                host_node_id=row.id,
            )
            widget = EmbedWidget(
                store=self._store,
                workspace_id=self._workspace_id,
                reference=reference,
                on_open_node=self._on_open_node,
                on_view=self._on_view,
                visited=self._visited | {row.id},
                depth=self._depth + 1,
            )
            self._nested.append(widget)
            box.append(widget)

    def _switcher(self) -> Gtk.Widget | None:
        if self._on_view is None:
            return None
        dropdown = Gtk.DropDown(
            model=Gtk.StringList.new(["Full", "Card", "Wide"]),
            selected=_MODES.index(self._reference.view),
            halign=Gtk.Align.START,
            width_request=120,
        )
        dropdown.set_tooltip_text("Embed view")
        dropdown.update_property([Gtk.AccessibleProperty.LABEL], ["Embed view"])
        dropdown.connect("notify::selected", self._view_selected)
        return dropdown

    def _view_selected(self, dropdown: Gtk.DropDown, _param: object) -> None:
        if self._on_view is not None:
            selected = dropdown.get_selected()
            if selected < len(_MODES):
                self._on_view(self._reference.host_node_id, self._reference.token_index, _MODES[selected] if selected else None)
