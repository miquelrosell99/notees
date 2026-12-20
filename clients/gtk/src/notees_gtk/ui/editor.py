"""Per-block outliner editing with non-destructive plaintext writes."""

from __future__ import annotations

from collections.abc import Callable, Sequence

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gdk, Gtk

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import tokens_from_plaintext
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.data.store import LocalStore, NodeRow
from notees_gtk.ui import config_store
from notees_gtk.ui.ast_render import ast_to_plaintext
from notees_gtk.ui.outline import OutlineEntry, plaintext_tokens, split_plaintext

__all__ = ["EditorView"]


class EditorView(Gtk.Box):
    """Edit every plaintext block in a recursive outline."""

    def __init__(
        self,
        store: LocalStore,
        actor_id: str,
        clock: Clock,
        on_saved: Callable[[str], None],
        on_structure_changed: Callable[[str, str], None] | None = None,
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self._store = store
        self._actor_id = actor_id
        self._clock = clock
        self._on_saved = on_saved
        self._on_structure_changed = on_structure_changed
        self._workspace_id = ""
        self._root_id: str | None = None
        self._focus_node_id: str | None = None
        self._rows: list[OutlineEntry] = []
        self._buffers: dict[str, Gtk.TextBuffer] = {}
        self._views: dict[str, Gtk.TextView] = {}
        self._initial: dict[str, str] = {}

        header = Gtk.Box(spacing=6, margin_start=6, margin_end=6, margin_top=6)
        self.append(header)
        hint = Gtk.Label(
            label="Enter splits a block · Shift+Enter adds a line · Ctrl+S saves changed blocks",
            xalign=0,
            hexpand=True,
        )
        hint.add_css_class("dim-label")
        header.append(hint)
        save_button = Gtk.Button(label="Save changes", halign=Gtk.Align.END)
        save_button.add_css_class("suggested-action")
        save_button.connect("clicked", self._on_save_clicked)
        header.append(save_button)

        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True)
        scrolled.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        self.append(scrolled)
        self._content = Gtk.Box(
            orientation=Gtk.Orientation.VERTICAL,
            spacing=12,
            margin_top=12,
            margin_bottom=18,
            margin_start=24,
            margin_end=24,
        )
        self._content.add_css_class("page-content")
        self._content.set_size_request(280, -1)
        self._content.set_halign(Gtk.Align.FILL)
        self._scrolled = scrolled
        scrolled.set_child(self._content)
        add_button = Gtk.Button(label="+ Add block", halign=Gtk.Align.START)
        add_button.add_css_class("flat")
        add_button.connect("clicked", self._on_add_block)
        self._content.append(add_button)
        self._add_button = add_button

    def reset_scroll(self) -> None:
        """Return the editor to its top-left origin after layout changes."""
        self._scrolled.get_hadjustment().set_value(0)
        self._scrolled.get_vadjustment().set_value(0)

    def set_workspace(self, workspace_id: str) -> None:
        """Bind writes to ``workspace_id``."""
        self._workspace_id = workspace_id

    def open_node(
        self,
        node_id: str,
        plaintext: str,
        *,
        root_row: NodeRow | None = None,
        outline: Sequence[OutlineEntry] = (),
    ) -> None:
        """Load the root and all embedded descendants into separate buffers."""
        self.reset_scroll()
        self._root_id = node_id
        rows = list(outline)
        if root_row is not None:
            rows.insert(0, OutlineEntry(row=root_row, depth=0))
        self._rows = rows
        self._buffers = {}
        self._views = {}
        self._initial = {}
        while child := self._content.get_first_child():
            self._content.remove(child)

        for entry in self._rows:
            row = entry.row
            text = ast_to_plaintext(row.content) if row.id == node_id else ast_to_plaintext(row.content)
            if row.id == node_id and root_row is None:
                text = plaintext
            container = Gtk.Box(
                orientation=Gtk.Orientation.HORIZONTAL,
                spacing=8,
                margin_start=entry.depth * 18,
            )
            bullet = Gtk.Label(label="•", valign=Gtk.Align.START)
            bullet.add_css_class("dim-label")
            container.append(bullet)
            try:
                plaintext_tokens(row.content, text)
            except ValueError:
                unavailable = Gtk.Label(
                    label=f"{text}\nRich content is read-only in the block editor.",
                    xalign=0,
                    wrap=True,
                    width_chars=1,
                    max_width_chars=40,
                    selectable=True,
                    hexpand=True,
                )
                unavailable.add_css_class("dim-label")
                container.append(unavailable)
            else:
                buffer = Gtk.TextBuffer()
                buffer.set_text(text, -1)
                view = Gtk.TextView(
                    buffer=buffer,
                    wrap_mode=Gtk.WrapMode.WORD_CHAR,
                    top_margin=6,
                    bottom_margin=6,
                    left_margin=6,
                    right_margin=6,
                    hexpand=True,
                    accepts_tab=False,
                )
                controller = Gtk.EventControllerKey()
                controller.connect("key-pressed", self._on_key_pressed, row.id)
                view.add_controller(controller)
                container.append(view)
                self._buffers[row.id] = buffer
                self._views[row.id] = view
                self._initial[row.id] = text
            self._content.append(container)
        self._content.append(self._add_button)

        focus_id = self._focus_node_id
        self._focus_node_id = None
        if focus_id in self._views:
            self._views[focus_id].grab_focus()

    def current_node(self) -> str | None:
        """Return the root node currently loaded."""
        return self._root_id

    def add_block(self) -> None:
        """Create and focus an empty embedded child of the open root."""
        self._on_add_block()

    def _on_save_clicked(self, *_args: object) -> None:
        if self._root_id is None or not self._workspace_id:
            return
        changed = False
        for entry in self._rows:
            buffer = self._buffers.get(entry.row.id)
            if buffer is None:
                continue
            text = self._text(buffer)
            if text != self._initial.get(entry.row.id, ""):
                self._write_update(entry.row, text)
                self._initial[entry.row.id] = text
                changed = True
        if changed:
            self._on_saved(self._root_id)

    def _on_key_pressed(
        self,
        _controller: object,
        keyval: int,
        _keycode: int,
        state: Gdk.ModifierType,
        node_id: str,
    ) -> bool:
        if keyval in (Gdk.KEY_s, Gdk.KEY_S) and state & (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.META_MASK):
            self._on_save_clicked()
            return True
        if keyval not in (Gdk.KEY_Return, Gdk.KEY_KP_Enter):
            return False
        if state & Gdk.ModifierType.SHIFT_MASK:
            return False
        entry = next((entry for entry in self._rows if entry.row.id == node_id), None)
        buffer = self._buffers.get(node_id)
        if entry is None or buffer is None:
            return False
        cursor = buffer.get_iter_at_mark(buffer.get_insert())
        offset = cursor.get_offset()
        before, after = split_plaintext(self._text(buffer), offset)
        if before != self._initial.get(node_id, ""):
            self._write_update(entry.row, before)
        created_id = self._write_create(entry, after)
        self._notify_structure_changed(created_id)
        return True

    def _on_add_block(self, *_args: object) -> None:
        root = self._rows[0] if self._rows else None
        if root is None:
            return
        created_id = self._write_create(root, "", force_child=True)
        self._notify_structure_changed(created_id)

    def _write_update(self, row: NodeRow, text: str) -> None:
        next_ast = plaintext_tokens(row.content, text)
        payload: dict[str, object] = {"objectId": row.id, "contentAst": next_ast}
        text_splice = self._store.build_text_splice(row.id, next_ast)
        if text_splice is not None:
            payload["textSplice"] = text_splice
        envelope = new_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            op_type="object.update",
            payload=payload,
            clock=self._clock,
            affected_node_ids=(row.id,),
        )
        self._store.enqueue(envelope)
        self._store.apply_remote(envelope)

    def _write_create(self, entry: OutlineEntry, text: str, *, force_child: bool = False) -> str:
        node_id = new_uuid7()
        is_root = self._root_id == entry.row.id
        child = force_child or is_root
        parent_id = entry.row.id if child else entry.row.parent_id
        after_id = None if child else entry.row.id
        envelope: RelayEnvelope = new_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            op_type="object.create",
            payload={
                "objectId": node_id,
                "parentId": parent_id,
                "isEmbedded": True,
                "contentAst": tokens_from_plaintext(text),
                **({"afterId": after_id} if after_id is not None else {}),
            },
            clock=self._clock,
            affected_node_ids=(node_id, parent_id) if parent_id is not None else (node_id,),
        )
        self._store.enqueue(envelope)
        self._store.apply_remote(envelope)
        return node_id

    def _notify_structure_changed(self, focus_id: str) -> None:
        if self._root_id is None:
            return
        self._focus_node_id = focus_id
        if self._on_structure_changed is not None:
            self._on_structure_changed(self._root_id, focus_id)
        else:
            self._on_saved(self._root_id)

    @staticmethod
    def _text(buffer: Gtk.TextBuffer) -> str:
        return str(buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), True))
