"""Recursive rich-text outliner with structural gestures, autosave, and undo."""

from __future__ import annotations

from collections.abc import Callable, Sequence

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gdk, Gio, Gtk

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.dates import parse_date_node_id
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.protocol.presence import utf16_offsets
from notees_gtk.data.store import LocalStore, NodeRow
from notees_gtk.ui import config_store
from notees_gtk.ui.capture_dialog import CaptureCandidate, NodeCaptureDialog
from notees_gtk.ui.editor_ops import (
    NodeSnapshot,
    create_envelope,
    delete_envelope,
    drop_before_target,
    inverse_envelopes,
    merge_text_envelope,
    move_envelope,
    multiline_create_envelopes,
    snapshot_of,
    update_envelope,
)
from notees_gtk.ui.inline_capture import class_link_token, mention_token, typed_capture
from notees_gtk.ui.metadata_ops import class_assign_envelope
from notees_gtk.ui.outline import OutlineEntry, embedded_outline, split_plaintext
from notees_gtk.ui.rich_text import (
    RichModel,
    build_rich_model,
    insert_hard_break,
    remap_spans,
    slice_spans,
    splice_atomic_span,
    toggle_marks,
    tokens_from_rich_buffer,
)
from notees_gtk.ui.selection_model import SelectionStack, selection_move_anchors
from notees_gtk.ui.tag_ops import tag_assign_candidates, tag_assign_envelope
from notees_gtk.ui.undo_journal import UndoEntry, UndoJournal

__all__ = ["EditorView"]

_MARKS = ("bold", "italic", "strike", "highlight", "code")


class EditorView(Gtk.Box):
    """Edit rich blocks without losing atomic content."""

    def __init__(
        self,
        store: LocalStore,
        actor_id: str,
        clock: Clock,
        on_saved: Callable[[str], None],
        on_structure_changed: Callable[[str, str], None] | None = None,
        on_autosaved: Callable[[str], None] | None = None,
        resolve_name: Callable[[str], str | None] | None = None,
        on_caret: Callable[[str | None, int | None, int | None, bool], None] | None = None,
        journal: UndoJournal | None = None,
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self._store = store
        self._actor_id = actor_id
        self._clock = clock
        self._on_saved = on_saved
        self._on_structure_changed = on_structure_changed
        self._on_autosaved = on_autosaved or (lambda _id: None)
        self._resolve_name = resolve_name or (lambda _id: None)
        self._on_caret = on_caret
        self._journal = journal or UndoJournal()
        self._workspace_id = ""
        self._root_id: str | None = None
        self._focus_node_id: str | None = None
        self._rows: list[OutlineEntry] = []
        self._models: dict[str, RichModel] = {}
        self._buffers: dict[str, Gtk.TextBuffer] = {}
        self._views: dict[str, Gtk.TextView] = {}
        self._row_containers: dict[str, Gtk.Box] = {}
        self._pointer_drag_node: str | None = None
        self._pointer_drop: tuple[str, bool] | None = None
        self._initial: dict[str, str] = {}
        self._loading = False
        self._autosave_source = 0
        self._typing_source = 0
        self._current_buffer: Gtk.TextBuffer | None = None
        self._capture_dialog: NodeCaptureDialog | None = None
        self._view_mode = "outline"
        self._condensed = False
        self._expanded_rows: set[str] = set()
        self._selection = SelectionStack()

        header = Gtk.Box(spacing=4, margin_start=6, margin_end=6, margin_top=6)
        self.append(header)
        for mark, icon, tooltip in (
            ("bold", "format-text-bold-symbolic", "Bold"),
            ("italic", "format-text-italic-symbolic", "Italic"),
            ("strike", "format-text-strikethrough-symbolic", "Strikethrough"),
            ("highlight", "format-text-highlight-symbolic", "Highlight"),
            ("code", "utilities-terminal-symbolic", "Code"),
        ):
            button = Gtk.Button(icon_name=icon, tooltip_text=tooltip)
            button.connect("clicked", self._on_mark_clicked, mark)
            header.append(button)
        for kind, label, tooltip in (
            ("mention", "@", "Insert mention"),
            ("tag", "#", "Assign tag"),
            ("class", "+", "Assign class or insert class link"),
        ):
            button = Gtk.Button(label=label, tooltip_text=tooltip)
            button.update_property([Gtk.AccessibleProperty.LABEL], [tooltip])
            button.connect("clicked", self._on_capture_clicked, kind)
            header.append(button)
        self._view_dropdown = Gtk.DropDown(model=Gtk.StringList.new(["Outline", "Prose", "Cards", "Table"]), selected=0, width_request=104)
        self._view_dropdown.set_tooltip_text("Editor view")
        self._view_dropdown.update_property([Gtk.AccessibleProperty.LABEL], ["Editor view"])
        self._view_dropdown.connect("notify::selected", self._on_view_mode_selected)
        header.append(self._view_dropdown)
        self._condensed_button = Gtk.ToggleButton(label="Condensed", tooltip_text="Collapse each block to an excerpt")
        self._condensed_button.connect("toggled", self._on_condensed_toggled)
        header.append(self._condensed_button)
        self._undo_button = Gtk.Button(icon_name="edit-undo-symbolic", tooltip_text="Undo (Ctrl+Z)")
        self._undo_button.connect("clicked", self.undo)
        self._redo_button = Gtk.Button(icon_name="edit-redo-symbolic", tooltip_text="Redo (Ctrl+Shift+Z)")
        self._redo_button.connect("clicked", self.redo)
        header.append(self._undo_button)
        header.append(self._redo_button)
        save_button = Gtk.Button(label="Save changes", halign=Gtk.Align.END, hexpand=True)
        save_button.add_css_class("suggested-action")
        save_button.connect("clicked", self._on_save_clicked)
        header.append(save_button)

        self._selection_bar = Gtk.Box(spacing=4, margin_start=6, margin_end=6, margin_top=4, visible=False)
        self._selection_label = Gtk.Label(xalign=0, hexpand=True)
        self._selection_bar.append(self._selection_label)
        self._selection_up = Gtk.Button(label="Move up")
        self._selection_up.connect("clicked", lambda _button: self._move_selection(above=True))
        self._selection_bar.append(self._selection_up)
        self._selection_down = Gtk.Button(label="Move down")
        self._selection_down.connect("clicked", lambda _button: self._move_selection(above=False))
        self._selection_bar.append(self._selection_down)
        delete_button = Gtk.Button(label="Delete", css_classes=["destructive-action"])
        delete_button.connect("clicked", self._delete_selection)
        self._selection_bar.append(delete_button)
        clear_button = Gtk.Button(label="Clear")
        clear_button.connect("clicked", self._clear_selection)
        self._selection_bar.append(clear_button)
        self.append(self._selection_bar)

        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True)
        scrolled.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        self.append(scrolled)
        self._scrolled = scrolled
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
        scrolled.set_child(self._content)
        self._add_button = Gtk.Button(label="+ Add block", halign=Gtk.Align.START)
        self._add_button.add_css_class("flat")
        self._add_button.connect("clicked", self._on_add_block)
        self._content.append(self._add_button)
        self._update_undo_buttons()

    def reset_scroll(self) -> None:
        self._scrolled.get_hadjustment().set_value(0)
        self._scrolled.get_vadjustment().set_value(0)

    def set_workspace(self, workspace_id: str) -> None:
        self.flush_pending()
        self._workspace_id = workspace_id

    def open_node(
        self,
        node_id: str,
        plaintext: str,
        *,
        root_row: NodeRow | None = None,
        outline: Sequence[OutlineEntry] = (),
    ) -> None:
        self.flush_pending()
        if self._capture_dialog is not None:
            self._capture_dialog.close()
            self._capture_dialog = None
        if self._on_caret is not None:
            self._on_caret(None, None, None, False)
        self.reset_scroll()
        self._loading = True
        if self._root_id != node_id:
            self._view_mode, self._condensed = config_store.load_view_preferences(node_id)
            self._expanded_rows = set()
        self._root_id = node_id
        self._selection.clear()
        self._selection_bar.set_visible(False)
        self._view_dropdown.set_selected(("outline", "prose", "cards", "table").index(self._view_mode))
        self._condensed_button.set_active(self._condensed)
        rows = list(outline)
        if root_row is not None:
            rows.insert(0, OutlineEntry(row=root_row, depth=0))
        self._rows = rows
        self._models = {}
        self._buffers = {}
        self._views = {}
        self._row_containers = {}
        self._pointer_drag_node = None
        self._pointer_drop = None
        self._initial = {}
        while child := self._content.get_first_child():
            self._content.remove(child)

        if self._view_mode == "table":
            table_header = Gtk.Box(spacing=12)
            table_header.append(Gtk.Label(label="Content", xalign=0, hexpand=True, css_classes=["dim-label"]))
            table_header.append(Gtk.Label(label="Details", xalign=0, width_request=160, css_classes=["dim-label"]))
            self._content.append(table_header)

        for entry in self._rows:
            model = build_rich_model(entry.row.content, resolve_name=self._resolve_name)
            if root_row is None and entry.row.id == node_id:
                model = RichModel(text=plaintext, spans=build_rich_model(plaintext, resolve_name=self._resolve_name).spans)
            self._models[entry.row.id] = model
            self._initial[entry.row.id] = model.text
            buffer = self._make_buffer(model, entry.row.id)
            self._buffers[entry.row.id] = buffer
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
            view.set_size_request(-1, 36)
            controller = Gtk.EventControllerKey()
            controller.connect("key-pressed", self._on_key_pressed, entry.row.id)
            view.add_controller(controller)
            focus_controller = Gtk.EventControllerFocus()
            focus_controller.connect("enter", self._on_buffer_focus, buffer, entry.row.id)
            focus_controller.connect("leave", self._on_buffer_blur, buffer)
            view.add_controller(focus_controller)
            depth = entry.depth if self._view_mode == "outline" else 0
            container = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8, margin_start=depth * 18)
            if entry.row.id != self._root_id:
                selector = Gtk.CheckButton(
                    active=entry.row.id in self._selection.ids,
                    tooltip_text="Select block",
                    valign=Gtk.Align.CENTER,
                )
                selector.connect("toggled", self._on_selection_toggled, entry.row.id)
                container.append(selector)
            if self._view_mode == "cards":
                container.add_css_class("card")
            if self._view_mode == "outline":
                bullet = Gtk.Label(label="•", valign=Gtk.Align.START)
                bullet.add_css_class("dim-label")
                container.append(bullet)
                self._install_drag_reorder(container, bullet, entry.row.id)
            container.append(view)
            if self._view_mode == "table":
                class_names = [self._resolve_name(class_id) for class_id in entry.row.class_ids]
                details = ", ".join(name for name in class_names if name) or ("Block" if entry.row.is_embedded else "Page")
                container.append(Gtk.Label(label=details, xalign=0, width_request=160, ellipsize=3))
            if self._condensed and (len(model.text) > 80 or "\n" in model.text):
                expanded = entry.row.id in self._expanded_rows
                view.set_size_request(-1, -1 if expanded else 32)
                expand = Gtk.Button(label="⌄" if expanded else "…", tooltip_text="Collapse block" if expanded else "Expand block")
                expand.update_property([Gtk.AccessibleProperty.LABEL], ["Collapse block" if expanded else "Expand block"])
                expand.connect("clicked", self._on_condensed_row_clicked, entry.row.id, view)
                container.append(expand)
            container.set_tooltip_text("Drag to reorder · Enter splits · Tab indents")
            self._views[entry.row.id] = view
            if self._view_mode == "cards":
                frame = Gtk.Frame()
                frame.set_child(container)
                self._content.append(frame)
            else:
                self._content.append(container)
        self._content.append(self._add_button)
        self._loading = False
        focus_id = self._focus_node_id
        self._focus_node_id = None
        if focus_id in self._views:
            self.focus_node(focus_id)

    def set_view_mode(self, mode: str) -> None:
        """Select one of the four persistent view transforms."""
        modes = ("outline", "prose", "cards", "table")
        if mode in modes:
            self._view_dropdown.set_selected(modes.index(mode))

    def toggle_condensed(self) -> None:
        """Toggle the independent excerpt layer."""
        self._condensed_button.set_active(not self._condensed_button.get_active())

    def _on_view_mode_selected(self, dropdown: Gtk.DropDown, _param: object) -> None:
        if self._loading:
            return
        selected = dropdown.get_selected()
        modes = ("outline", "prose", "cards", "table")
        if selected >= len(modes) or modes[selected] == self._view_mode or self._root_id is None:
            return
        self._view_mode = modes[selected]
        config_store.save_view_preferences(self._root_id, self._view_mode, self._condensed)
        self._rerender_current()

    def _on_condensed_toggled(self, button: Gtk.ToggleButton) -> None:
        if self._loading or self._root_id is None:
            return
        self._condensed = button.get_active()
        config_store.save_view_preferences(self._root_id, self._view_mode, self._condensed)
        self._rerender_current()

    def _on_condensed_row_clicked(self, button: Gtk.Button, node_id: str, view: Gtk.TextView) -> None:
        expanded = node_id not in self._expanded_rows
        if expanded:
            self._expanded_rows.add(node_id)
        else:
            self._expanded_rows.discard(node_id)
        view.set_size_request(-1, -1 if expanded else 32)
        label = "⌄" if expanded else "…"
        button.set_label(label)
        button.set_tooltip_text("Collapse block" if expanded else "Expand block")
        button.update_property([Gtk.AccessibleProperty.LABEL], ["Collapse block" if expanded else "Expand block"])

    def _rerender_current(self) -> None:
        if self._root_id is None:
            return
        root = self._store.node(self._workspace_id, self._root_id)
        if root is None:
            return
        self.open_node(
            root.id,
            root.content_plain,
            root_row=root,
            outline=embedded_outline(lambda parent_id: self._store.children(self._workspace_id, parent_id), root.id),
        )

    def focus_node(self, node_id: str) -> None:
        from gi.repository import GLib

        GLib.timeout_add(50, self._focus_view, node_id)

    def _focus_view(self, node_id: str) -> bool:
        view = self._views.get(node_id)
        if view is not None:
            view.grab_focus()
            buffer = self._buffers[node_id]
            buffer.place_cursor(buffer.get_end_iter())
        return False

    def current_node(self) -> str | None:
        return self._root_id

    def scroll_to_node(self, node_id: str) -> None:
        view = self._views.get(node_id)
        buffer = self._buffers.get(node_id)
        if view is not None and buffer is not None:
            view.scroll_to_iter(buffer.get_start_iter(), 0.0, True, 0.0, 0.0)
            view.grab_focus()

    def add_block(self) -> None:
        self._on_add_block()

    def flush_pending(self) -> None:
        if self._autosave_source:
            from gi.repository import GLib

            GLib.source_remove(self._autosave_source)
            self._autosave_source = 0
        self._save_changed()

    def undo(self, *_args: object) -> None:
        entry = self._journal.undo()
        if entry is not None:
            self._restore_undo_entry(entry)
        self._update_undo_buttons()

    def redo(self, *_args: object) -> None:
        entry = self._journal.redo()
        if entry is not None:
            self._restore_undo_entry(entry, redo=True)
        self._update_undo_buttons()

    def _on_save_clicked(self, *_args: object) -> None:
        self.flush_pending()
        if self._root_id is not None:
            self._on_saved(self._root_id)

    def _save_changed(self) -> None:
        changed = False
        for node_id in self._models:
            buffer = self._buffers.get(node_id)
            if buffer is None or self._text(buffer) == self._initial.get(node_id, ""):
                continue
            self._write_update(node_id)
            changed = True
        if changed and self._root_id is not None:
            self._on_autosaved(self._root_id)

    def _publish_caret(self, buffer: Gtk.TextBuffer, node_id: str, typing: bool) -> None:
        if self._on_caret is None or self._loading:
            return
        selection = self._selection_offsets(buffer)
        if selection is None:
            offset = buffer.get_iter_at_mark(buffer.get_insert()).get_offset()
            selection = (offset, offset)
        anchor, head = utf16_offsets(self._text(buffer), *selection)
        self._on_caret(node_id, anchor, head, typing)

    def _on_cursor_position(self, buffer: Gtk.TextBuffer, _param: object, node_id: str) -> None:
        view = self._views.get(node_id)
        if view is not None and view.has_focus():
            self._publish_caret(buffer, node_id, False)

    def _on_buffer_changed(self, buffer: Gtk.TextBuffer, node_id: str) -> None:
        if self._loading:
            return
        from gi.repository import GLib

        if self._autosave_source:
            GLib.source_remove(self._autosave_source)
        self._autosave_source = GLib.timeout_add(700, self._autosave_tick)
        self._publish_caret(buffer, node_id, True)
        if self._typing_source:
            GLib.source_remove(self._typing_source)
        self._typing_source = GLib.timeout_add(900, self._typing_tick, buffer, node_id)
        self._maybe_typed_capture(buffer, node_id)

    def _typing_tick(self, buffer: Gtk.TextBuffer, node_id: str) -> bool:
        self._typing_source = 0
        self._publish_caret(buffer, node_id, False)
        return False

    def _autosave_tick(self) -> bool:
        self._autosave_source = 0
        self._save_changed()
        return False

    def _on_buffer_focus(self, _controller: Gtk.EventControllerFocus, buffer: Gtk.TextBuffer, node_id: str) -> None:
        self._current_buffer = buffer
        self._publish_caret(buffer, node_id, False)

    def _on_buffer_blur(self, _controller: Gtk.EventControllerFocus, buffer: Gtk.TextBuffer) -> None:
        if self._current_buffer is not buffer:
            return
        self._current_buffer = None
        if self._typing_source:
            from gi.repository import GLib

            GLib.source_remove(self._typing_source)
            self._typing_source = 0
        if self._on_caret is not None:
            self._on_caret(None, None, None, False)

    def _on_selection_toggled(self, button: Gtk.CheckButton, node_id: str) -> None:
        self._selection.toggle(node_id, button.get_active())
        self._update_selection_chrome()

    def _clear_selection(self, *_args: object) -> None:
        self._selection.clear()
        self._selection_bar.set_visible(False)
        self._notify_structure_changed(self._root_id or "")

    def _selected_parent(self) -> str | None:
        ids = self._selection.ids
        if not ids:
            return None
        parents = set()
        for node_id in ids:
            row = self._row(node_id)
            if row is None:
                return None
            parents.add(row.parent_id)
        return parents.pop() if len(parents) == 1 else None

    def _update_selection_chrome(self) -> None:
        ids = self._selection.ids
        self._selection_bar.set_visible(bool(ids))
        self._selection_label.set_text(f"{len(ids)} selected")
        parent = self._selected_parent()
        siblings = self._store.children(self._workspace_id, parent) if parent is not None else []
        sibling_ids = [row.id for row in siblings]
        self._selection_up.set_sensitive(bool(selection_move_anchors(sibling_ids, ids, above=True)))
        self._selection_down.set_sensitive(bool(selection_move_anchors(sibling_ids, ids, above=False)))

    def _move_selection(self, *, above: bool) -> None:
        parent = self._selected_parent()
        if parent is None:
            return
        siblings = self._store.children(self._workspace_id, parent)
        moves = selection_move_anchors([row.id for row in siblings], self._selection.ids, above=above)
        envelopes = [
            move_envelope(
                workspace_id=self._workspace_id,
                actor_id=self._actor_id,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                parent_id=parent,
                before_id=before_id,
                after_id=after_id,
                clock=self._clock,
            )
            for node_id, before_id, after_id in moves
        ]
        ids = self._selection.ids
        self._perform(envelopes, before_ids=ids, after_ids=ids)
        self._selection.clear()
        self._notify_structure_changed(self._root_id or parent)

    def _delete_selection(self, *_args: object) -> None:
        selected = set(self._selection.ids)
        root_ids = []
        for node_id in self._selection.ids:
            current = self._row(node_id)
            parent = current.parent_id if current is not None else None
            while parent is not None:
                if parent in selected:
                    break
                parent_row = self._row(parent)
                parent = parent_row.parent_id if parent_row is not None else None
            else:
                root_ids.append(node_id)
        envelopes = []
        affected: list[str] = []
        for node_id in root_ids:
            ids = self._store.subtree_ids(self._workspace_id, [node_id])
            affected.extend(ids)
            envelopes.append(
                delete_envelope(
                    workspace_id=self._workspace_id,
                    actor_id=self._actor_id,
                    device_id=config_store.ensure_device_id(),
                    node_id=node_id,
                    descendant_ids=tuple(ids[1:]),
                    clock=self._clock,
                )
            )
        if not envelopes:
            return
        self._perform(envelopes, before_ids=affected, after_ids=affected)
        self._selection.clear()
        self._notify_structure_changed(self._root_id or "")

    def _on_capture_clicked(self, _button: Gtk.Button, kind: str) -> None:
        buffer = self._current_buffer or next(iter(self._buffers.values()), None)
        if buffer is None:
            return
        node_id = next((node_id for node_id, candidate in self._buffers.items() if candidate is buffer), None)
        if node_id is None:
            return
        caret = buffer.get_iter_at_mark(buffer.get_insert()).get_offset()
        self._open_capture(kind, node_id, caret, caret)

    def _maybe_typed_capture(self, buffer: Gtk.TextBuffer, node_id: str) -> None:
        if self._capture_dialog is not None:
            return
        text = self._text(buffer)
        caret = buffer.get_iter_at_mark(buffer.get_insert()).get_offset()
        trigger = typed_capture(text, caret, node_id)
        if trigger is not None:
            self._open_capture(trigger.kind, node_id, trigger.start, caret)

    def _open_capture(self, kind: str, node_id: str, start: int, end: int) -> None:
        if self._capture_dialog is not None or (kind == "class" and parse_date_node_id(node_id) is not None):
            return
        row = self._row(node_id)
        if row is None:
            return
        rows = self._store.nodes(self._workspace_id)
        by_id = {candidate.id: candidate for candidate in rows}
        if kind == "mention":
            candidates = [candidate for candidate in rows if not candidate.is_class]
        elif kind == "tag":
            candidates = tag_assign_candidates(rows, row.id, by_id, self._store.class_extends_edges())
        else:
            candidates = [candidate for candidate in rows if candidate.is_class]
        entries = [
            CaptureCandidate(candidate.id, self._resolve_name(candidate.id) or candidate.content_plain.strip() or "Untitled")
            for candidate in candidates
        ]
        entries.sort(key=lambda candidate: (candidate.label.casefold(), candidate.id))
        dialog = NodeCaptureDialog(
            kind=kind,
            candidates=entries,
            on_pick=lambda target_id, action: self._on_capture_pick(node_id, start, end, kind, target_id, action),
        )
        self._capture_dialog = dialog
        dialog.connect("closed", self._on_capture_closed)
        dialog.present(self)

    def _on_capture_closed(self, _dialog: NodeCaptureDialog) -> None:
        self._capture_dialog = None

    def _on_capture_pick(self, node_id: str, start: int, end: int, kind: str, target_id: str, action: str) -> None:
        row = self._row(node_id)
        buffer = self._buffers.get(node_id)
        if row is None or buffer is None:
            return
        envelopes = []
        if kind == "tag":
            envelopes.append(
                tag_assign_envelope(
                    workspace_id=self._workspace_id,
                    actor_id=self._actor_id,
                    device_id=config_store.ensure_device_id(),
                    node=row,
                    tag_id=target_id,
                    clock=self._clock,
                )
            )
        elif kind == "class":
            envelopes.append(
                class_assign_envelope(
                    workspace_id=self._workspace_id,
                    actor_id=self._actor_id,
                    device_id=config_store.ensure_device_id(),
                    node=row,
                    class_id=target_id,
                    clock=self._clock,
                )
            )
        token = mention_token(target_id) if kind == "mention" else class_link_token(target_id) if action == "insert" else None
        if token is not None or start != end:
            label = (self._resolve_name(target_id) or "Untitled") if token is not None else ""
            text = self._text(buffer)
            spans = splice_atomic_span(remap_spans(text, self._models[node_id].spans), start, end, token, label)
            next_text = text[:start] + label + text[end:]
            next_ast = tokens_from_rich_buffer(next_text, spans)
            envelopes.append(
                update_envelope(
                    workspace_id=self._workspace_id,
                    actor_id=self._actor_id,
                    device_id=config_store.ensure_device_id(),
                    node_id=node_id,
                    content_ast=next_ast,
                    clock=self._clock,
                    text_splice=self._store.build_text_splice(node_id, next_ast),
                )
            )
        self._perform(envelopes, before_ids=[node_id], after_ids=[node_id])
        if token is not None or start != end:
            self._models[node_id] = RichModel(text=next_text, spans=spans)
            self._initial[node_id] = next_text
            self._replace_buffer(node_id, preserve_cursor=start + len(label))
        self._notify_structure_changed(node_id)

    def _on_mark_clicked(self, _button: object, mark: str) -> None:
        candidates = [self._current_buffer, *self._buffers.values()]
        buffer = next(
            (candidate for candidate in candidates if candidate is not None and candidate.get_selection_bounds()),
            self._current_buffer or next(iter(self._buffers.values()), None),
        )
        if buffer is None:
            return
        node_id = next((node_id for node_id, candidate in self._buffers.items() if candidate is buffer), None)
        if node_id is None:
            return
        model = self._models[node_id]
        selection = self._selection_offsets(buffer)
        if selection is None:
            cursor = buffer.get_iter_at_mark(buffer.get_insert())
            start_iter = cursor.copy()
            start_iter.backward_word_start()
            end_iter = cursor.copy()
            end_iter.forward_word_end()
            start, end = start_iter.get_offset(), end_iter.get_offset()
        else:
            start, end = selection
        if start == end:
            return
        spans = toggle_marks(remap_spans(self._text(buffer), model.spans), start, end, mark)
        self._models[node_id] = RichModel(text=model.text, spans=spans)
        self._replace_buffer(node_id, preserve_cursor=start)
        self._write_update(node_id)

    def _on_key_pressed(
        self,
        _controller: object,
        keyval: int,
        _keycode: int,
        state: Gdk.ModifierType,
        node_id: str,
    ) -> bool:
        control = state & (Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.META_MASK)
        shift = state & Gdk.ModifierType.SHIFT_MASK
        if control and keyval in (Gdk.KEY_s, Gdk.KEY_S):
            self._on_save_clicked()
            return True
        mark_keys = {
            Gdk.KEY_b: "bold",
            Gdk.KEY_i: "italic",
            Gdk.KEY_e: "code",
            Gdk.KEY_X: "strike",
            Gdk.KEY_H: "highlight",
        }
        mark = mark_keys.get(keyval)
        if control and mark is not None and (not shift or keyval in (Gdk.KEY_X, Gdk.KEY_H)):
            self._on_mark_clicked(None, mark)
            return True
        if control and keyval == Gdk.KEY_z and not shift:
            self.undo()
            return True
        if control and (keyval == Gdk.KEY_y or (shift and keyval in (Gdk.KEY_z, Gdk.KEY_Z))):
            self.redo()
            return True
        if control and keyval == Gdk.KEY_v:
            return self._paste(node_id)
        if control and keyval in (Gdk.KEY_Up, Gdk.KEY_Down):
            self._reorder(node_id, above=keyval == Gdk.KEY_Up)
            return True
        if control and shift and keyval in (Gdk.KEY_BackSpace, Gdk.KEY_d, Gdk.KEY_D):
            self._delete(node_id)
            return True
        if keyval in (Gdk.KEY_Tab, Gdk.KEY_ISO_Left_Tab):
            self._indent(node_id, outdent=bool(shift))
            return True
        if keyval in (Gdk.KEY_BackSpace, Gdk.KEY_Delete) and not control:
            return self._join(node_id, previous=keyval == Gdk.KEY_BackSpace)
        if keyval not in (Gdk.KEY_Return, Gdk.KEY_KP_Enter):
            return False
        if shift:
            self._insert_hard_break(node_id)
        else:
            self._split(node_id)
        return True

    def _insert_hard_break(self, node_id: str) -> None:
        buffer = self._buffers[node_id]
        model = self._models[node_id]
        selection = self._selection_offsets(buffer)
        if selection is None:
            start_offset = buffer.get_iter_at_mark(buffer.get_insert()).get_offset()
            end_offset = start_offset
        else:
            start_offset, end_offset = selection
        spans = insert_hard_break(remap_spans(self._text(buffer), model.spans), start_offset, end_offset)
        self._models[node_id] = RichModel(text=self._text(buffer)[:start_offset] + "\n" + self._text(buffer)[end_offset:], spans=spans)
        self._replace_buffer(node_id, preserve_cursor=start_offset + 1)
        self._write_update(node_id)

    def _split(self, node_id: str) -> None:
        buffer = self._buffers.get(node_id)
        row = self._row(node_id)
        if buffer is None or row is None:
            return
        cursor = buffer.get_iter_at_mark(buffer.get_insert())
        cursor_offset = cursor.get_offset()
        text = self._text(buffer)
        before, after = split_plaintext(text, cursor_offset)
        after_spans = slice_spans(remap_spans(text, self._models[node_id].spans), cursor_offset, len(text))
        parent_id = row.parent_id
        after_id: str | None = row.id
        if self._root_id == node_id:
            parent_id = row.id
            after_id = None
        envelopes = []
        if before != self._initial.get(node_id, ""):
            envelopes.append(self._update_envelope(row, before))
        created = create_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            parent_id=parent_id,
            after_id=after_id,
            content_ast=tokens_from_rich_buffer(after, after_spans),
            clock=self._clock,
        )
        envelopes.append(created)
        self._perform(envelopes, before_ids=[node_id], after_ids=[node_id, str(created.payload["objectId"])])
        self._notify_structure_changed(str(created.payload["objectId"]))

    def _on_add_block(self, *_args: object) -> None:
        root = self._rows[0] if self._rows else None
        if root is None:
            return
        created = create_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            parent_id=root.row.id,
            content_ast=[],
            clock=self._clock,
        )
        self._perform([created], before_ids=[], after_ids=[str(created.payload["objectId"])])
        self._notify_structure_changed(str(created.payload["objectId"]))

    def _join(self, node_id: str, *, previous: bool) -> bool:
        buffer = self._buffers.get(node_id)
        row = self._row(node_id)
        if buffer is None or row is None:
            return False
        cursor = buffer.get_iter_at_mark(buffer.get_insert())
        if previous and cursor.get_offset() != 0:
            return False
        if not previous and cursor.get_offset() != len(self._text(buffer)):
            return False
        sibling = self._sibling(node_id, previous=previous)
        if sibling is None:
            return False
        survivor: NodeRow
        removed: NodeRow
        if previous:
            survivor, removed = sibling.row, row
        else:
            survivor, removed = row, sibling.row
        survivor_text = self._text(self._buffers[survivor.id])
        removed_text = self._text(self._buffers[removed.id])
        survivor_ast = tokens_from_rich_buffer(survivor_text, remap_spans(survivor_text, self._models[survivor.id].spans))
        removed_ast = tokens_from_rich_buffer(removed_text, remap_spans(removed_text, self._models[removed.id].spans))
        combined_ast = [*survivor_ast, *removed_ast]
        envelopes = [
            update_envelope(
                workspace_id=self._workspace_id,
                actor_id=self._actor_id,
                device_id=config_store.ensure_device_id(),
                node_id=survivor.id,
                content_ast=combined_ast,
                clock=self._clock,
                text_splice=self._store.build_text_splice(survivor.id, combined_ast),
            )
        ]
        for child in self._store.children(self._workspace_id, removed.id):
            envelopes.append(
                move_envelope(
                    workspace_id=self._workspace_id,
                    actor_id=self._actor_id,
                    device_id=config_store.ensure_device_id(),
                    node_id=child.id,
                    parent_id=survivor.id,
                    clock=self._clock,
                )
            )
        envelopes.append(
            delete_envelope(
                workspace_id=self._workspace_id,
                actor_id=self._actor_id,
                device_id=config_store.ensure_device_id(),
                node_id=removed.id,
                descendant_ids=tuple(self._store.subtree_ids(self._workspace_id, [removed.id])[1:]),
                clock=self._clock,
            )
        )
        self._perform(
            envelopes,
            before_ids=[survivor.id, removed.id],
            after_ids=[survivor.id, removed.id],
        )
        self._notify_structure_changed(survivor.id)
        return True

    def _indent(self, node_id: str, *, outdent: bool) -> None:
        row = self._row(node_id)
        if row is None:
            return
        if outdent:
            parent = self._store.node(self._workspace_id, row.parent_id) if row.parent_id is not None else None
            if parent is None or parent.parent_id is None:
                return
            parent_id, after_id = parent.parent_id, row.parent_id
        else:
            previous = self._sibling(node_id, previous=True)
            if previous is None:
                return
            parent_id, after_id = previous.row.id, None
        envelope = move_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            parent_id=parent_id,
            after_id=after_id,
            clock=self._clock,
        )
        self._perform([envelope], before_ids=[node_id], after_ids=[node_id])
        self._notify_structure_changed(node_id)

    def _reorder(self, node_id: str, *, above: bool) -> None:
        sibling = self._sibling(node_id, previous=above)
        if sibling is None:
            return
        row = self._row(node_id)
        assert row is not None
        envelope = move_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            parent_id=row.parent_id,
            before_id=sibling.row.id if above else None,
            after_id=None if above else sibling.row.id,
            clock=self._clock,
        )
        self._perform([envelope], before_ids=[node_id], after_ids=[node_id])
        self._notify_structure_changed(node_id)

    def _delete(self, node_id: str) -> None:
        row = self._row(node_id)
        if row is None:
            return
        ids = self._store.subtree_ids(self._workspace_id, [node_id])
        envelope = delete_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            descendant_ids=tuple(ids[1:]),
            clock=self._clock,
        )
        self._perform([envelope], before_ids=ids, after_ids=ids)
        self._notify_structure_changed(self._root_id or node_id)

    def _paste(self, node_id: str) -> bool:
        buffer = self._buffers.get(node_id)
        if buffer is None:
            return False
        clipboard = self._views[node_id].get_display().get_clipboard()
        clipboard.read_text_async(None, self._on_paste_text, node_id)
        return True

    def _on_paste_text(self, clipboard: Gdk.Clipboard, result: Gio.AsyncResult, node_id: str) -> None:
        row = self._row(node_id)
        buffer = self._buffers.get(node_id)
        if row is None or buffer is None:
            return
        pasted = clipboard.read_text_finish(result)
        if pasted is None:
            return
        normalized = pasted.replace("\r\n", "\n").replace("\r", "\n")
        if "\n" not in normalized:
            buffer.delete_selection(True, True)
            buffer.insert_at_cursor(normalized)
            return
        lines = normalized.split("\n")
        selection = self._selection_offsets(buffer)
        if selection is None:
            start_offset = buffer.get_iter_at_mark(buffer.get_insert()).get_offset()
            end_offset = start_offset
        else:
            start_offset, end_offset = selection
        text = self._text(buffer)
        prefix = text[:start_offset]
        suffix = text[end_offset:]
        suffix_spans = slice_spans(remap_spans(text, self._models[node_id].spans), end_offset, len(text))
        parent_id = row.parent_id
        after_id: str | None = node_id
        if self._root_id == node_id:
            parent_id = row.id
            after_id = None
        envelopes = [self._update_envelope(row, prefix + lines[0])]
        envelopes.extend(
            multiline_create_envelopes(
                workspace_id=self._workspace_id,
                actor_id=self._actor_id,
                device_id=config_store.ensure_device_id(),
                parent_id=parent_id,
                after_id=after_id,
                lines=tuple(lines[1:]),
                clock=self._clock,
            )
        )
        pasted_suffix = [{"type": "text", "text": lines[-1]}] if lines[-1] else []
        envelopes[-1].payload["contentAst"] = [*pasted_suffix, *tokens_from_rich_buffer(suffix, suffix_spans)]
        created_ids = [node_id, *(str(envelope.payload["objectId"]) for envelope in envelopes[1:])]
        self._perform(envelopes, before_ids=[node_id], after_ids=created_ids)
        self._notify_structure_changed(created_ids[-1])

    def _install_drag_reorder(self, container: Gtk.Box, handle: Gtk.Widget, node_id: str) -> None:
        self._row_containers[node_id] = container
        drag = Gtk.GestureDrag(button=1)
        drag.connect("drag-begin", self._on_pointer_drag_begin, node_id)
        drag.connect("drag-update", self._on_pointer_drag_update, handle)
        drag.connect("drag-end", self._on_pointer_drag_end, handle)
        handle.add_controller(drag)

    def _on_pointer_drag_begin(self, _gesture: Gtk.GestureDrag, _x: float, _y: float, node_id: str) -> None:
        self._pointer_drag_node = node_id
        self._pointer_drop = None

    def _on_pointer_drag_update(self, _gesture: Gtk.GestureDrag, x: float, y: float, handle: Gtk.Widget) -> None:
        self._pointer_drop = self._pointer_drop_target(handle, x, y)

    def _on_pointer_drag_end(self, _gesture: Gtk.GestureDrag, x: float, y: float, handle: Gtk.Widget) -> None:
        node_id = self._pointer_drag_node
        drop = self._pointer_drop or self._pointer_drop_target(handle, x, y)
        self._pointer_drag_node = None
        self._pointer_drop = None
        if node_id is not None and drop is not None:
            target_id, before = drop
            self._drop_on_node(node_id, target_id, before=before)

    def _pointer_drop_target(self, handle: Gtk.Widget, x: float, y: float) -> tuple[str, bool] | None:
        point = handle.translate_coordinates(self._content, round(x), round(y))
        if point is None:
            return None
        _point_x, point_y = point
        for target_id, widget in self._row_containers.items():
            if target_id == self._root_id:
                continue
            origin = widget.translate_coordinates(self._content, 0, 0)
            if origin is None:
                continue
            _origin_x, origin_y = origin
            local_y = point_y - origin_y
            if 0 <= local_y <= widget.get_allocated_height():
                return target_id, drop_before_target(local_y, widget.get_allocated_height())
        return None

    def _drop_on_node(self, node_id: str, target_id: str, *, before: bool) -> bool:
        row = self._row(node_id)
        target = self._row(target_id)
        if row is None or target is None or node_id == target_id or target_id in self._store.subtree_ids(self._workspace_id, [node_id]):
            return False
        envelope = move_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            parent_id=target.parent_id,
            before_id=target_id if before else None,
            after_id=None if before else target_id,
            clock=self._clock,
        )
        self._perform([envelope], before_ids=[node_id], after_ids=[node_id])
        self._notify_structure_changed(node_id)
        return True

    def _write_update(self, node_id: str) -> None:
        buffer = self._buffers[node_id]
        text = self._text(buffer)
        row = self._row(node_id)
        assert row is not None
        model = self._models[row.id]
        next_ast = tokens_from_rich_buffer(text, model.spans)
        diff = self._store.build_text_merge_edits(row.id, next_ast)
        if diff is not None and not diff["edits"]:
            self._models[node_id] = build_rich_model(next_ast, resolve_name=self._resolve_name)
            self._initial[node_id] = text
            return
        if diff is None:
            envelope = update_envelope(
                workspace_id=self._workspace_id,
                actor_id=self._actor_id,
                device_id=config_store.ensure_device_id(),
                node_id=row.id,
                content_ast=next_ast,
                clock=self._clock,
            )
        else:
            envelope = merge_text_envelope(
                workspace_id=self._workspace_id,
                actor_id=self._actor_id,
                device_id=config_store.ensure_device_id(),
                node_id=row.id,
                lamport=diff["lamport"],
                edits=diff["edits"],
                clock=self._clock,
            )
        self._perform([envelope], before_ids=[node_id], after_ids=[node_id])
        self._models[node_id] = build_rich_model(next_ast, resolve_name=self._resolve_name)
        self._initial[node_id] = text

    def _update_envelope(self, row: NodeRow, text: str) -> RelayEnvelope:
        model = self._models[row.id]
        next_ast = tokens_from_rich_buffer(text, model.spans)
        return update_envelope(
            workspace_id=self._workspace_id,
            actor_id=self._actor_id,
            device_id=config_store.ensure_device_id(),
            node_id=row.id,
            content_ast=next_ast,
            clock=self._clock,
            text_splice=self._store.build_text_splice(row.id, next_ast),
        )

    def _perform(self, envelopes: list[RelayEnvelope], *, before_ids: Sequence[str], after_ids: Sequence[str]) -> None:
        before = self._snapshots(before_ids)
        for envelope in envelopes:
            self._store.enqueue(envelope)
            self._store.apply_remote(envelope)
        after = self._snapshots(after_ids)
        self._journal.push(UndoEntry(before=before, after=after))
        self._update_undo_buttons()
        if self._root_id is not None:
            self._on_autosaved(self._root_id)

    def refresh_history_buttons(self) -> None:
        self._update_undo_buttons()

    def restore_history_entry(self, entry: UndoEntry, *, redo: bool = False) -> None:
        self._restore_undo_entry(entry, redo=redo)

    def _restore_undo_entry(self, entry: UndoEntry, *, redo: bool = False) -> None:
        for node_id in dict.fromkeys((*entry.before, *entry.after)):
            for envelope in inverse_envelopes(
                workspace_id=self._workspace_id,
                actor_id=self._actor_id,
                device_id=config_store.ensure_device_id(),
                before=entry.before.get(node_id),
                after=entry.after.get(node_id),
                clock=self._clock,
                redo=redo,
            ):
                self._store.enqueue(envelope)
                self._store.apply_remote(envelope)
        self._notify_structure_changed(self._root_id or next(iter(entry.before), ""))

    def _snapshots(self, ids: Sequence[str]) -> dict[str, NodeSnapshot | None]:
        snapshots: dict[str, NodeSnapshot | None] = {}
        for node_id in ids:
            row = self._store.node(self._workspace_id, node_id)
            if row is None:
                snapshots[node_id] = None
                continue
            siblings = self._store.children(self._workspace_id, row.parent_id) if row.parent_id is not None else []
            sibling_ids = [sibling.id for sibling in siblings]
            index = sibling_ids.index(node_id) if node_id in sibling_ids else -1
            snapshots[node_id] = snapshot_of(
                row,
                before_sibling_id=sibling_ids[index - 1] if index > 0 else None,
                after_sibling_id=sibling_ids[index + 1] if index >= 0 and index + 1 < len(sibling_ids) else None,
            )
        return snapshots

    def _update_undo_buttons(self) -> None:
        self._undo_button.set_sensitive(self._journal.can_undo)
        self._redo_button.set_sensitive(self._journal.can_redo)

    def _notify_structure_changed(self, focus_id: str) -> None:
        if self._root_id is None:
            return
        self._focus_node_id = focus_id
        if self._on_structure_changed is not None:
            self._on_structure_changed(self._root_id, focus_id)
        else:
            self._on_saved(self._root_id)

    def _row(self, node_id: str) -> NodeRow | None:
        return next((entry.row for entry in self._rows if entry.row.id == node_id), None)

    def _sibling(self, node_id: str, *, previous: bool) -> OutlineEntry | None:
        index = next((index for index, entry in enumerate(self._rows) if entry.row.id == node_id), -1)
        if index < 0:
            return None
        sibling_index = index - 1 if previous else index + 1
        if sibling_index < 0 or sibling_index >= len(self._rows):
            return None
        sibling = self._rows[sibling_index]
        return sibling if sibling.row.parent_id == self._row(node_id).parent_id else None  # type: ignore[union-attr]

    def _make_buffer(self, model: RichModel, node_id: str) -> Gtk.TextBuffer:
        buffer = Gtk.TextBuffer()
        tags: dict[str, Gtk.TextTag] = {}
        for name in (*_MARKS, "atomic"):
            tag = Gtk.TextTag(name=f"nt-{name}")
            if name == "bold":
                tag.set_property("weight", 700)
            elif name == "italic":
                tag.set_property("style", 2)
            elif name == "strike":
                tag.set_property("strikethrough", True)
            elif name == "highlight":
                tag.set_property("background", "yellow")
                tag.set_property("foreground", "black")
            elif name == "code":
                tag.set_property("family", "JetBrains Mono, monospace")
            elif name == "atomic":
                tag.set_property("editable", False)
            buffer.get_tag_table().add(tag)
            tags[name] = tag
        buffer.set_text(model.text, -1)
        for span in model.spans:
            start = buffer.get_iter_at_offset(span.start)
            end = buffer.get_iter_at_offset(span.end)
            for mark in span.marks:
                buffer.apply_tag(tags[mark], start, end)
            if span.source is not None:
                buffer.apply_tag(tags["atomic"], start, end)
        buffer.connect("changed", self._on_buffer_changed, node_id)
        buffer.connect("notify::cursor-position", self._on_cursor_position, node_id)
        return buffer

    def _replace_buffer(self, node_id: str, *, preserve_cursor: int) -> None:
        model = self._models[node_id]
        view = self._views[node_id]
        buffer = self._make_buffer(model, node_id)
        self._loading = True
        view.set_buffer(buffer)
        if self._current_buffer is self._buffers[node_id]:
            self._current_buffer = buffer
        self._buffers[node_id] = buffer
        buffer.place_cursor(buffer.get_iter_at_offset(preserve_cursor))
        self._loading = False
        view.grab_focus()

    @staticmethod
    def _selection_offsets(buffer: Gtk.TextBuffer) -> tuple[int, int] | None:
        bounds = buffer.get_selection_bounds()
        if not bounds:
            return None
        start, end = bounds
        return start.get_offset(), end.get_offset()

    @staticmethod
    def _text(buffer: Gtk.TextBuffer) -> str:
        return str(buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), True))
