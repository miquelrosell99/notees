"""Independent non-modal node editor windows."""

from __future__ import annotations

from collections.abc import Callable

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gtk

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.editor import EditorView
from notees_gtk.ui.outline import embedded_outline

__all__ = ["FloatingNodeWindow"]


class FloatingNodeWindow(Adw.Window):
    """Edit one node beside the main window through the shared local store."""

    def __init__(
        self,
        *,
        parent: Adw.ApplicationWindow,
        store: LocalStore,
        workspace_id: str,
        node_id: str,
        actor_id: str,
        clock: Clock,
        resolve_name: Callable[[str], str | None],
        on_open_main: Callable[[str], None],
        on_sync: Callable[[str], None],
    ) -> None:
        row = store.node(workspace_id, node_id)
        if row is None:
            raise ValueError(f"cannot float missing node {node_id}")
        super().__init__(title=f"{row.content_plain.strip() or 'Untitled'} — Notees", default_width=680, default_height=600)
        self.set_transient_for(parent)
        self.node_id = node_id
        toolbar = Adw.ToolbarView()
        header = Adw.HeaderBar()
        open_main = Gtk.Button(label="Open in main")
        open_main.connect("clicked", lambda _button: on_open_main(node_id))
        header.pack_end(open_main)
        toolbar.add_top_bar(header)
        self._editor = EditorView(
            store,
            actor_id,
            clock,
            on_saved=on_sync,
            on_structure_changed=lambda _root, _focus: on_sync(node_id),
            on_autosaved=on_sync,
            resolve_name=resolve_name,
        )
        self._editor.set_workspace(workspace_id)
        self._editor.open_node(
            node_id,
            row.content_plain,
            root_row=row,
            outline=embedded_outline(lambda parent_id: store.children(workspace_id, parent_id), node_id),
        )
        toolbar.set_content(self._editor)
        self.set_content(toolbar)
