"""Main application window: navigation split view, sync wiring, edit toggle.

Layout: an :class:`Adw.NavigationSplitView` whose sidebar
(:mod:`notees_gtk.ui.tree`) lists workspaces and nodes from the local store,
and whose content area flips between the recursive page renderer
(:mod:`notees_gtk.ui.page_view`) and the per-block outliner editor
(:mod:`notees_gtk.ui.editor`).

Sync contract: the blocking client and engine only ever run on worker
threads via :func:`notees_gtk.ui.worker.run_in_worker`; results and errors
marshal back with ``GLib.idle_add ``. Opening a workspace restores a snapshot
when worthwhile, syncs once, then re-syncs every 30 seconds.
"""

from __future__ import annotations

import logging
import mimetypes
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gdk, GLib, Gtk, Pango

from notees_gtk.config import ClientConfig
from notees_gtk.core.account_security import build_recovery_records, machine_key_custody
from notees_gtk.core.api import ApiError, AuthenticationError, CardsAlgorithm, NoteesClient, UserPrefs
from notees_gtk.core.assets import AssetByteCache, download_asset_bytes, format_bytes, upload_and_attach_asset
from notees_gtk.core.cards import (
    CardBucketRow,
    build_review_queue,
    card_due_day,
    card_members,
    card_srs_state,
    partition_cards_into_buckets,
)
from notees_gtk.core.citekey_library import CITEKEY_PROPERTY_ID, citekey_text_of, derived_citekey_for
from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import parse_content_ast
from notees_gtk.core.protocol.crypto import (
    WorkspaceKeyCrypto,
    create_kdf_record,
    generate_workspace_key,
    keyring_from_wraps,
    unwrap_workspace_key,
    wrap_workspace_key,
)
from notees_gtk.core.protocol.dates import day_node_id
from notees_gtk.core.protocol.features import (
    SYSTEM_PAGE_INBOX,
    card_property_uuid,
    system_class_uuid,
    task_property_uuid,
)
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.protocol.presence import RemotePresence
from notees_gtk.core.protocol.recurrence import parse_recurrence_rule
from notees_gtk.core.query.builder import BoundProperty, BuilderFacts
from notees_gtk.core.query.dsl import QueryLanguageError, looks_like_query_language
from notees_gtk.core.query.search import search_wire
from notees_gtk.core.recording import RecordingLibrary, drain_recordings, save_recording
from notees_gtk.core.shared_space_runtime import SharedSpaceRuntime
from notees_gtk.core.source_resolver import ResolvedSource, resolve_source_input
from notees_gtk.core.srs import CardGrade, CardSrsState, next_card_state
from notees_gtk.core.sync.engine import EnvelopeCrypto, SyncEngine
from notees_gtk.core.tasks import (
    TaskFacts,
    hub_model,
    postpone_target_of,
    task_facts_of,
    task_members,
)
from notees_gtk.data.errors import (
    CycleError,
    EnvelopeValidationError,
    MoveGuardError,
    PropertyValueShapeError,
    SystemExtendsLockError,
)
from notees_gtk.data.store import EffectiveProperty, LocalStore, NodeRow
from notees_gtk.ui import config_store
from notees_gtk.ui.account_view import AccountView
from notees_gtk.ui.advanced_collection import AdvancedCollectionView, QueryTab
from notees_gtk.ui.alias_ops import alias_repoint_candidates, alias_update_envelope
from notees_gtk.ui.asset_view import AssetContext
from notees_gtk.ui.ast_render import ast_to_plaintext, ast_to_view, has_root_block_token
from notees_gtk.ui.brand import content_colors
from notees_gtk.ui.calendar_hub import CalendarHubView
from notees_gtk.ui.card_ops import card_review_envelope, date_chain_envelopes, review_property_envelopes
from notees_gtk.ui.cards_hub import CardsHubView
from notees_gtk.ui.class_definition import ClassDefinitionPanel
from notees_gtk.ui.collection_hub import CollectionHubView
from notees_gtk.ui.collection_model import CollectionItem, class_items, journal_items, page_items
from notees_gtk.ui.command_palette import CommandPaletteDialog
from notees_gtk.ui.command_palette_model import PaletteCommand, PaletteNode
from notees_gtk.ui.comments_ops import (
    VersionRecord,
    comment_envelope,
    restore_version_envelope,
    version_history_for_node,
)
from notees_gtk.ui.context_model import property_set_envelope, wire_element_id
from notees_gtk.ui.context_panel import NodeContextPanel
from notees_gtk.ui.delete_ops import object_delete_envelope, trash_empty_envelope
from notees_gtk.ui.display_template import templated_title_of
from notees_gtk.ui.editor import EditorView
from notees_gtk.ui.editor_ops import PropertySnapshot, create_envelope, snapshot_of
from notees_gtk.ui.export_ops import (
    bibtex_for_sources,
    markdown_import_envelopes,
    vcard_for_contacts,
    vcard_import_envelopes,
)
from notees_gtk.ui.floating_node import FloatingNodeWindow
from notees_gtk.ui.graph_view import GraphViewWidget
from notees_gtk.ui.library_hub import LibraryHubView, LibraryItem
from notees_gtk.ui.login import LoginView
from notees_gtk.ui.metadata_ops import (
    SchemaDraft,
    class_assign_envelope,
    class_property_set_envelope,
    class_reorder_envelope,
    class_set_extends_envelope,
    class_unassign_envelope,
    class_update_envelope,
    datetime_property_envelopes,
    object_restore_envelope,
    object_update_fields_envelope,
    property_lifecycle_envelope,
    property_schema_update_envelope,
    property_unset_envelope,
    schema_draft_envelopes,
    workspace_feature_set_envelope,
)
from notees_gtk.ui.navigation_ops import (
    NavigationHistory,
    class_create_envelope,
    deep_link_uri,
    object_create_envelope,
    parse_deep_link,
    quick_capture_envelopes,
    recently_opened,
    responsive_layout,
)
from notees_gtk.ui.operations_view import OperationsView
from notees_gtk.ui.outline import embedded_outline
from notees_gtk.ui.page_sections import PageSections
from notees_gtk.ui.page_toc import toc_entries
from notees_gtk.ui.page_view import PageViewWidget
from notees_gtk.ui.query_builder import QueryBuilderDialog
from notees_gtk.ui.query_preview import query_preview_text
from notees_gtk.ui.query_tokens import content_update_envelope, update_query_token_ast
from notees_gtk.ui.quick_capture import QuickCaptureDialog
from notees_gtk.ui.recording_dialog import VoiceRecorderDialog
from notees_gtk.ui.recurrence_dialog import RecurrenceDialog
from notees_gtk.ui.review_session import LoadedCard, ReviewSessionDialog
from notees_gtk.ui.source_dialog import SourceDialog
from notees_gtk.ui.source_ops import find_source_duplicate, resolved_source_envelopes
from notees_gtk.ui.tag_ops import (
    renders_with_document_chrome,
    tag_assign_candidates,
    tag_assign_envelope,
    tag_pills,
    tag_unassign_envelope,
)
from notees_gtk.ui.tags import build_tags_row
from notees_gtk.ui.task_capture import CaptureTarget, capture_candidates, resolve_capture_target, task_capture_envelopes
from notees_gtk.ui.task_capture_dialog import TaskCaptureDialog
from notees_gtk.ui.task_ops import checkbox_target_option, postpone_task_envelopes, task_status_envelopes
from notees_gtk.ui.tasks_hub import TasksHubView
from notees_gtk.ui.transfer_dialog import TransferDialog
from notees_gtk.ui.transfer_ops import (
    EXPORT_FORMATS,
    IMPORT_FORMATS,
    docx_import_envelopes,
    export_document,
    extension_for,
    html_import_envelopes,
    json_archive_import_envelopes,
    latex_import_envelopes,
)
from notees_gtk.ui.tree import NodeTreeSidebar, node_display_name
from notees_gtk.ui.undo_journal import UndoEntry, UndoJournal
from notees_gtk.ui.unlock_dialog import UnlockWorkspaceDialog
from notees_gtk.ui.whiteboard_canvas import WhiteboardCallbacks
from notees_gtk.ui.whiteboard_model import layout_from_content_ast, with_whiteboard_layout, without_whiteboard_card
from notees_gtk.ui.worker import run_in_worker

__all__ = ["NoteesWindow"]

_log = logging.getLogger(__name__)

#: Interval-sync period in seconds.
SYNC_INTERVAL_SECONDS = 30




class NoteesWindow(Adw.ApplicationWindow):
    """Root window; switches between the login page and the main split view."""

    def __init__(self, *, application: Adw.Application, config: ClientConfig) -> None:
        super().__init__(application=application, title="Notees", default_width=1040, default_height=720)
        # The Margin Green app icon, resolved by name from the icon theme:
        # packaging installs data/icons/hicolor/**/dev.notees.Gtk.{svg,png}
        # (vendored from the brand/ submodule); the lookup is a no-op where
        # the icon is not installed yet, as before this slice.
        self.set_icon_name("dev.notees.Gtk")
        self._config = config
        self._client: NoteesClient | None = None
        self._store: LocalStore | None = None
        self._engine: SyncEngine | None = None
        self._shared_space_runtime: SharedSpaceRuntime | None = None
        self._shared_space_source_id = 0
        self._asset_cache = AssetByteCache()
        self._asset_context: AssetContext | None = None
        self._current_node_id: str | None = None
        self._refreshing_sidebar = False
        self._presence: dict[tuple[str, str], RemotePresence] = {}
        # The session's master key, derived from the login password against
        # the server's kdf record — memory-only, NEVER persisted (no keyring
        # on this client; same threat model as the web's memory-only key).
        # ``None`` on key-only (API-key) configs: the server 403s operators
        # on /key, so those workspaces refuse content sync (the locked
        # banner) — there is no plaintext fallback.
        self._master_key: bytes | None = None
        self._clock = Clock(config_store.ensure_device_id())
        self._workspace_id: str | None = None
        self._workspace_names: dict[str, str] = {}
        self._sync_source_id = 0
        self._responsive_source_id = 0
        # The memorization-cards scheduler (Task-3 prefs seam): fetched once
        # per login from GET /api/me/prefs, cached device-locally, broadcast
        # to registered chrome listeners (the hub selector lands on top).
        self._cards_algorithm: CardsAlgorithm | None = None
        self._cards_algorithm_listeners: list[Callable[[CardsAlgorithm], None]] = []
        self._history = NavigationHistory()
        self._favorites: tuple[str, ...] = config_store.load_favorites()
        self._recents: tuple[str, ...] = config_store.load_recents()
        self._prefs_loaded = False
        self._updating_favorite = False
        self._floating_windows: dict[str, FloatingNodeWindow] = {}
        self._pending_deep_node: str | None = None
        self._recording_library = RecordingLibrary(self._config.data_dir / "recordings")
        self._recorder: VoiceRecorderDialog | None = None
        self._recording_drain_running = False
        self._journal = UndoJournal()

        self._toast_overlay = Adw.ToastOverlay(hexpand=True, vexpand=True)
        self.set_content(self._toast_overlay)
        self._stack = Gtk.Stack(transition_type=Gtk.StackTransitionType.CROSSFADE)
        self._toast_overlay.set_child(self._stack)

        # The fail-loud locked state (owner ruling): a keyed
        # workspace opened without its key refuses content sync and shows
        # this sticky banner until a password sign-in re-derives the master
        # key and the workspace re-opens unlocked. Lives on the main page
        # only — the login page has no workspace context.
        self._workspace_locked = False
        # Sync reachability for the hubs' offline banner: set on a failed
        # sync round, cleared on the next success. Reads never gate on it
        # (the local mirror answers offline — the offline-first contract).
        self._sync_offline = False
        # The account email, captured at login (None on key-only configs) —
        # it decides between the in-session unlock re-prompt and a full
        # sign-out/sign-in.
        self._user_email: str | None = None

        self._login_view = LoginView(on_logged_in=self._on_logged_in)
        self._stack.add_named(self._login_view, "login")

        if (
            config.token or config.api_key
        ):  # compat — key-only config skips the login page until the login UI lands
            self._build_main()
            self._stack.set_visible_child_name("main")
        else:
            self._stack.set_visible_child_name("login")

        controller = Gtk.EventControllerKey()
        controller.connect("key-pressed", self._on_key_pressed)
        self.add_controller(controller)
        self.connect("close-request", self._on_window_close)

    def _on_window_close(self, *_args: object) -> bool:
        if self._recorder is not None and self._recorder.recording:
            self._recorder.cancel()
        return False

    def _on_key_pressed(self, _controller: object, keyval: int, _keycode: int, state: Gdk.ModifierType) -> bool:
        if state & Gdk.ModifierType.CONTROL_MASK and keyval == Gdk.KEY_k:
            self._open_palette()
            return True
        if state & Gdk.ModifierType.CONTROL_MASK and state & Gdk.ModifierType.SHIFT_MASK and keyval == Gdk.KEY_f:
            if hasattr(self, "_search_entry"):
                self._search_entry.grab_focus()
            return True
        if state & Gdk.ModifierType.CONTROL_MASK and state & Gdk.ModifierType.SHIFT_MASK and keyval == Gdk.KEY_n:
            self._on_quick_capture()
            return True
        if state & Gdk.ModifierType.ALT_MASK and keyval == Gdk.KEY_Left:
            self._on_back()
            return True
        if state & Gdk.ModifierType.ALT_MASK and keyval == Gdk.KEY_Right:
            self._on_forward()
            return True
        return False

    # ----------------------------------------------------------------- login

    def _on_logged_in(
        self, config: ClientConfig, client: NoteesClient, user: dict[str, Any], master_key: bytes | None
    ) -> None:
        self._config = config
        self._client = client
        self._master_key = master_key
        # The account email feeds the in-session unlock re-prompt (the
        # session-less /auth/unlock body) — key-only configs carry none, so
        # their locked workspaces keep the sign-out path.
        email = user.get("email")
        self._user_email = email if isinstance(email, str) and email else None
        self._build_main()
        self._stack.set_visible_child_name("main")

    def _show_login(self, message: str | None = None) -> None:
        """Return to the login page (session expired, never authenticated,
        or the locked banner's sign-in affordance)."""
        runtime = self._shared_space_runtime
        if runtime is not None:
            runtime.close()
            self._shared_space_runtime = None
        if self._shared_space_source_id:
            GLib.source_remove(self._shared_space_source_id)
            self._shared_space_source_id = 0
        engine = self._engine
        if engine is not None:
            engine.stop_realtime()
        self._engine = None
        self._client = None
        for window in tuple(self._floating_windows.values()):
            window.close()
        self._floating_windows = {}
        self._pending_deep_node = None
        self._master_key = None
        self._user_email = None
        self._workspace_locked = False
        self._locked_banner.set_revealed(False)
        self._stack.set_visible_child_name("login")
        if message:
            self._login_view.show_toast(message)

    def _on_locked_sign_in(self, *_args: object) -> None:
        """The locked banner's Sign in.

        With the account email known (a password session) the in-session
        unlock re-prompt asks for the password and re-opens the workspace
        without a sign-out — the web's W2 modal. Key-only configs carry no
        email and keep the full sign-out/sign-in path.
        """
        client = self._require_client()
        if client is None:
            return
        if self._user_email is None:
            self._show_login("Sign in with your password to unlock the encrypted workspace")
            return

        dialog = UnlockWorkspaceDialog(email=self._user_email, client=client, on_unlocked=self._on_workspace_unlocked)
        dialog.present(self)

    def _on_workspace_unlocked(self, master_key: bytes) -> None:
        """The unlock re-prompt's success: adopt the re-derived master key,
        refresh the selector badges, and re-open the workspace — the
        fetch-or-ensure path now unwraps with the fresh key."""
        self._master_key = master_key
        self._load_workspaces()
        workspace_id = self._workspace_id
        if workspace_id is not None:
            self._on_workspace_selected(workspace_id)

    # -------------------------------------------------------------- main UI

    def _build_main(self) -> None:
        """Build the split view bound to the current config/client."""
        assert self._config.token is not None or self._config.api_key is not None  # login page shown otherwise
        old_main = self._stack.get_child_by_name("main")
        if old_main is not None:
            self._stack.remove(old_main)
        if self._client is None:
            # compat — API key (v2 relay auth) passes through; login-token path stays until the login UI lands
            self._client = NoteesClient(self._config.server_url, token=self._config.token, api_key=self._config.api_key)
        self._config.data_dir.mkdir(parents=True, exist_ok=True)
        if self._store is None:
            self._store = LocalStore(self._config.data_dir / "notees.db")

        self._sidebar = NodeTreeSidebar(
            on_workspace_selected=self._on_workspace_selected,
            on_node_selected=self._open_node,
            on_cards_selected=self._show_cards_hub,
            on_graph_selected=self._show_graph,
            on_tasks_selected=self._show_tasks_hub,
            on_hub_selected=self._on_hub_selected,
            label_for=self._node_title,
        )
        sidebar_view = Adw.ToolbarView()
        sidebar_header = Adw.HeaderBar()
        self._search_entry = Gtk.SearchEntry(placeholder_text="Search pages and content", hexpand=True)
        self._search_entry.connect("search-changed", self._on_search_changed)
        self._search_entry.connect("activate", self._on_search_activate)
        self._search_entry.connect("stop-search", self._on_search_stop)
        sidebar_header.set_title_widget(self._search_entry)
        sidebar_view.add_top_bar(sidebar_header)
        sidebar_view.set_content(self._sidebar)
        sidebar_page = Adw.NavigationPage(title="Notees", child=sidebar_view)

        # The search results popover: anchored to the entry, one row per hit
        # (the slice-1 global search surface — content contains over the
        # mirror via the store's run_query_ast seam).
        self._search_results_box = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE, width_request=300)
        self._search_results_box.add_css_class("navigation-sidebar")
        self._search_results_box.connect("row-activated", self._on_search_result_activated)
        scrolled = Gtk.ScrolledWindow(child=self._search_results_box, max_content_height=360, propagate_natural_height=True)
        self._search_popover = Gtk.Popover(autohide=True, has_arrow=False, child=scrolled)
        self._search_popover.set_parent(self._search_entry)
        self._search_results: list[str] = []

        self._page_view = PageViewWidget()
        self._whiteboard_callbacks = WhiteboardCallbacks(
            on_layout=self._on_whiteboard_layout,
            on_create_card=self._on_whiteboard_create_card,
            on_delete_card=self._on_whiteboard_delete_card,
            on_card_color=self._on_whiteboard_card_color,
            on_card_content=self._on_whiteboard_card_content,
            on_open_node=self._open_node,
        )
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID
        self._editor = EditorView(
            self._store,
            actor_id,
            self._clock,
            on_saved=self._on_editor_saved,
            on_structure_changed=self._on_editor_structure_changed,
            on_autosaved=self._on_editor_autosaved,
            resolve_name=self._resolve_name,
            on_caret=self._on_editor_caret,
            journal=self._journal,
        )
        self._content_stack = Gtk.Stack(hhomogeneous=False, vhomogeneous=False)
        self._page_sections = PageSections(
            on_open_node=self._open_node,
            on_add_comment=self._on_add_comment,
            on_delete_comment=self._on_delete_comment,
            on_restore_version=self._on_restore_version,
            on_error=self.show_toast,
            on_open_toc=self._on_toc,
        )
        view_body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        view_body.append(self._page_view)
        view_body.append(Gtk.Separator())
        section_scroller = Gtk.ScrolledWindow(
            max_content_height=360,
            propagate_natural_height=True,
            hscrollbar_policy=Gtk.PolicyType.NEVER,
        )
        section_scroller.set_child(self._page_sections)
        view_body.append(section_scroller)
        self._content_stack.add_named(view_body, "view")
        self._content_stack.add_named(self._editor, "edit")
        self._cards_hub = CardsHubView(
            on_review=self._start_review,
            on_algorithm_selected=self.set_cards_algorithm,
            on_open=self._open_node,
            on_undo=self._undo_shared,
        )
        self._content_stack.add_named(self._cards_hub, "cards")
        # The Tasks hub: a fifth content-stack sibling (the cards-hub
        # pattern) — the pinned sidebar row selects it, a node selection
        # switches back. Fully derived from the local mirror on every
        # refresh; the write gestures ride the shared task command seam.
        self._tasks_hub = TasksHubView(
            on_scope_selected=self._on_task_scope_selected,
            on_toggle=self._on_task_toggle,
            on_status_selected=self._on_task_status_selected,
            on_postpone=self._on_task_postpone,
            on_open=self._open_node,
            on_capture=self._on_task_capture,
            on_undo=self._undo_shared,
            on_repeat=self._on_task_repeat,
        )
        self._content_stack.add_named(self._tasks_hub, "tasks")
        # The login-time prefs fetch may resolve after the hub was built —
        # keep the selector honest when it does.
        self.connect_cards_algorithm(self._cards_hub.set_algorithm)
        # The graph surface: a fourth content-stack sibling, bound per
        # workspace in ``_show_graph `` (the pinned sidebar row selects it, a
        # node selection switches back — the cards-hub pattern).
        self._graph_view = GraphViewWidget(on_open_node=self._open_node)
        self._content_stack.add_named(self._graph_view, "graph")
        self._pages_hub = CollectionHubView("Pages", on_open=self._open_node, on_create=self._on_create_page, empty_text="No pages yet. Create your first page.")
        self._whiteboards_hub = CollectionHubView(
            "Whiteboards",
            on_open=self._open_node,
            on_create=self._on_create_whiteboard,
            empty_text="No whiteboards yet. Create your first canvas.",
        )
        self._classes_hub = CollectionHubView("Classes", on_open=self._open_node, on_create=self._on_create_class, empty_text="No classes yet. Create your first class.")
        self._journal_hub = CollectionHubView("Journal", on_open=self._open_node, empty_text="No journal entries yet. Open Today to start one.")
        self._calendar_hub = CalendarHubView(on_open_day=self._open_day)
        self._content_stack.add_named(self._pages_hub, "pages")
        self._content_stack.add_named(self._whiteboards_hub, "whiteboards")
        self._content_stack.add_named(self._classes_hub, "classes")
        self._content_stack.add_named(self._journal_hub, "journal")
        self._content_stack.add_named(self._calendar_hub, "calendar")
        self._collections_hub = AdvancedCollectionView(
            on_open=self._open_node,
            on_run=self._on_query_collection_run,
            on_create=self._on_create_query,
            on_edit=lambda node_id: self._on_query_edit(node_id, 0, 0),
            on_export=self._on_export_collection_csv,
        )
        self._content_stack.add_named(self._collections_hub, "collections")
        self._sources_hub = LibraryHubView(
            "Sources",
            on_open=self._open_node,
            on_create=self._on_create_source,
            on_export=self._on_export_bibtex,
        )
        self._contacts_hub = LibraryHubView(
            "Contacts",
            on_open=self._open_node,
            on_create=self._on_create_contact,
            on_export=self._on_export_vcard,
            on_import=self._on_import_vcard,
        )
        self._assets_hub = LibraryHubView(
            "Assets",
            on_open=self._open_node,
            on_action=self._on_asset_download,
            on_delete=self._on_asset_delete,
            action_label="Download",
        )
        self._read_later_hub = LibraryHubView("Read later", on_open=self._open_node)
        for hub, name in (
            (self._sources_hub, "sources"),
            (self._contacts_hub, "contacts"),
            (self._assets_hub, "assets"),
            (self._read_later_hub, "readLater"),
        ):
            self._content_stack.add_named(hub, name)
        self._operations_view = OperationsView(
            on_back=self._close_operations,
            on_import=self._on_import_document,
            on_export=self._on_export_document,
            on_feature=self._on_feature_changed,
            on_trash_action=self._on_trash_action,
            on_empty_trash=self._on_empty_trash,
            on_sync=self._on_sync_now,
            on_rebuild=self._on_rebuild_from_server,
        )
        self._content_stack.add_named(self._operations_view, "operations")
        self._account_view = AccountView(
            on_back=self._close_operations,
            on_profile=self._on_profile_save,
            on_password=self._on_password_change,
            on_recovery=self._on_generate_recovery,
            on_create_key=self._on_create_api_key,
            on_revoke_key=self._on_revoke_api_key,
        )
        self._content_stack.add_named(self._account_view, "account")
        class_definition = ClassDefinitionPanel(
            on_class_update=self._on_class_definition_update,
            on_extends=self._on_class_extends,
            on_binding=self._on_class_binding,
            on_schema_update=self._on_property_schema_update,
            on_bind_schema=self._on_class_bind_schema,
            on_error=self.show_toast,
        )
        self._context_panel = NodeContextPanel(
            on_open_node=self._open_node,
            on_property_edit=self._on_property_edit,
            on_property_action=self._on_property_action,
            on_property_assign=self._on_property_assign,
            on_schema_create=self._on_schema_create,
            on_datetime_edit=self._on_datetime_edit,
            on_class_edit=self._on_class_edit,
            on_class_reorder=self._on_class_reorder,
            definition_panel=class_definition,
            page_sections=self._page_sections,
            on_error=self.show_toast,
        )
        context_scroller = Gtk.ScrolledWindow(hexpand=True, vexpand=True, child=self._context_panel)
        context_page = Adw.NavigationPage(title="Context", child=context_scroller)
        self._context_split = Adw.OverlaySplitView(
            content=self._content_stack,
            sidebar=context_page,
            sidebar_position=Gtk.PositionType.RIGHT,
            min_sidebar_width=280,
            max_sidebar_width=340,
            show_sidebar=False,
            collapsed=False,
        )

        self._edit_toggle = Gtk.ToggleButton(tooltip_text="Toggle edit mode")
        edit_content = Gtk.Box(spacing=6)
        self._edit_icon = Gtk.Image(icon_name="document-edit-symbolic", visible=False)
        self._edit_label = Gtk.Label(label="Edit")
        edit_content.append(self._edit_icon)
        edit_content.append(self._edit_label)
        self._edit_toggle.set_child(edit_content)
        self._edit_toggle.connect("toggled", self._on_edit_toggled)
        sharing_button = Gtk.Button(icon_name="system-users-symbolic", tooltip_text="Sharing and encryption")
        sharing_button.connect("clicked", self._on_sharing_clicked)
        self._sharing_button = sharing_button
        attach_button = Gtk.Button(icon_name="mail-attachment-symbolic", tooltip_text="Attach a file to this page")
        attach_button.connect("clicked", self._on_attach_clicked)
        self._attach_button = attach_button
        self._record_button = Gtk.Button(icon_name="audio-input-microphone-symbolic", tooltip_text="Record voice")
        self._record_button.connect("clicked", self._on_record_clicked)
        self._context_toggle = Gtk.Button(tooltip_text="Properties and classes")
        context_content = Gtk.Box(spacing=6)
        self._context_icon = Gtk.Image(icon_name="document-properties-symbolic", visible=False)
        self._context_label = Gtk.Label(label="Properties")
        context_content.append(self._context_icon)
        context_content.append(self._context_label)
        self._context_toggle.set_child(context_content)
        self._context_toggle.connect("clicked", self._on_context_toggled)
        settings_button = Gtk.Button(icon_name="preferences-system-symbolic", tooltip_text="Workspace settings")
        settings_button.connect("clicked", self._show_operations)
        self._settings_button = settings_button
        content_bar = Adw.HeaderBar(show_title=False)
        self._content_bar = content_bar
        sidebar_toggle = Gtk.Button(icon_name="sidebar-show-symbolic", tooltip_text="Toggle navigation")
        content_bar.pack_start(sidebar_toggle)
        self._back_button = Gtk.Button(icon_name="go-previous-symbolic", tooltip_text="Back (Alt+Left)")
        self._back_button.connect("clicked", self._on_back)
        self._forward_button = Gtk.Button(icon_name="go-next-symbolic", tooltip_text="Forward (Alt+Right)")
        self._forward_button.connect("clicked", self._on_forward)
        content_bar.pack_start(self._back_button)
        content_bar.pack_start(self._forward_button)
        quick_button = Gtk.Button(icon_name="list-add-symbolic", tooltip_text="Quick add (Ctrl+Shift+N)")
        quick_button.connect("clicked", self._on_quick_capture)
        content_bar.pack_start(quick_button)
        self._presence_label = Gtk.Label(xalign=0, visible=False)
        self._presence_label.add_css_class("dim-label")
        content_bar.pack_end(self._presence_label)
        self._favorite_button = Gtk.ToggleButton(icon_name="starred-symbolic", tooltip_text="Add to favorites")
        self._favorite_button.connect("toggled", self._on_favorite_toggled)
        content_bar.pack_end(self._favorite_button)
        content_bar.pack_end(self._context_toggle)
        content_bar.pack_end(settings_button)
        content_bar.pack_end(sharing_button)
        content_bar.pack_end(attach_button)
        content_bar.pack_end(self._record_button)
        content_bar.pack_end(self._edit_toggle)
        self._update_history_buttons()
        content_view = Adw.ToolbarView()
        content_view.add_top_bar(content_bar)
        content_view.set_content(self._context_split)
        content_page = Adw.NavigationPage(title="", child=content_view)

        split = Adw.NavigationSplitView(
            sidebar=sidebar_page,
            content=content_page,
            hexpand=True,
            vexpand=True,
            min_sidebar_width=0,
        )
        self._navigation_split = split
        self._sidebar_page = sidebar_page
        self._compact_navigation = False
        self._compact_context = False
        sidebar_toggle.connect("clicked", self._on_sidebar_toggle)
        if self._responsive_source_id:
            GLib.source_remove(self._responsive_source_id)
        self._responsive_source_id = GLib.timeout_add(250, self._sync_responsive_layout)
        self._sync_responsive_layout()
        main_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, hexpand=True, vexpand=True)
        self._locked_banner = Adw.Banner(
            title="This workspace is encrypted — sign in with your password to open it",
            button_label="Sign in",
            revealed=False,
        )
        self._locked_banner.connect("button-clicked", self._on_locked_sign_in)
        main_box.append(self._locked_banner)
        main_box.append(split)
        self._stack.add_named(main_box, "main")

        self._load_workspaces()

    # ------------------------------------------------------------ workspaces

    def _load_workspaces(self) -> None:
        client = self._require_client()
        if client is None:
            return
        run_in_worker(client.list_workspaces, on_done=self._on_workspaces_loaded, on_error=self._on_sync_error)
        run_in_worker(client.get_prefs, on_done=self._on_prefs_loaded, on_error=self._on_prefs_unreachable)

    # ------------------------------------------------------------------ prefs

    def _on_prefs_loaded(self, prefs: UserPrefs) -> None:
        """The GET /api/me/prefs answer: refresh the device cache and the
        in-memory value (the web's getPrefs write-through posture)."""
        config_store.save_cards_algorithm(prefs.cards_algorithm)
        config_store.save_favorites(prefs.favorites)
        config_store.save_recents(prefs.recents)
        self._favorites = prefs.favorites
        self._recents = prefs.recents
        self._cards_algorithm = prefs.cards_algorithm
        self._prefs_loaded = True
        self._notify_cards_algorithm()

    def _on_prefs_unreachable(self, _exc: Exception) -> None:
        """Offline/unreachable at login: the cached value answers, else the
        ``"fsrs" `` default — silently, like the web (an offline start is not
        an error worth a toast)."""
        self._cards_algorithm = config_store.load_cards_algorithm()
        self._notify_cards_algorithm()

    def cards_algorithm(self) -> CardsAlgorithm:
        """The scheduler the memorization-cards chrome schedules with:
        in-memory when the prefs fetch answered, else the device cache,
        else ``"fsrs" ``."""
        if self._cards_algorithm is not None:
            return self._cards_algorithm
        return config_store.load_cards_algorithm()

    def connect_cards_algorithm(self, listener: Callable[[CardsAlgorithm], None]) -> None:
        """Register a chrome listener (the hub selector) notified on every
        change, including the login-time fetch resolution."""
        self._cards_algorithm_listeners.append(listener)

    def set_cards_algorithm(self, value: CardsAlgorithm) -> None:
        """The selector's write-through (the web's patchPrefs posture): the
        device cache updates first (fail loud on a non-grammar value, before
        anything mutates), the in-memory value broadcasts, and the PUT is
        best-effort — when the server cannot be reached the cached value is
        the honest offline answer and no error surfaces."""
        config_store.save_cards_algorithm(value)
        self._cards_algorithm = value
        self._notify_cards_algorithm()
        client = self._client
        if client is not None:
            run_in_worker(
                partial(client.patch_prefs, cards_algorithm=value),
                on_done=lambda _prefs: None,
                on_error=lambda _exc: None,
            )

    def _notify_cards_algorithm(self) -> None:
        value = self.cards_algorithm()
        for listener in self._cards_algorithm_listeners:
            listener(value)

    # ------------------------------------------------------- daily navigation

    def _on_hub_selected(self, key: str) -> None:
        if key == "today":
            self._open_day(datetime.now().date().isoformat())
            return
        if key in {"journal", "calendar", "pages", "whiteboards", "classes", "collections", "sources", "contacts", "assets", "readLater"}:
            self._show_collection_hub(key)

    def _show_collection_hub(self, key: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        rows = store.nodes(self._workspace_id)
        by_id = {row.id: row for row in rows}
        extends = store.class_extends_edges()
        titles = {
            "journal": "Journal",
            "calendar": "Calendar",
            "pages": "Pages",
            "whiteboards": "Whiteboards",
            "classes": "Classes",
            "collections": "Collections",
            "sources": "Sources",
            "contacts": "Contacts",
            "assets": "Assets",
            "readLater": "Read later",
        }
        self._show_hub_chrome(titles[key])
        self._sidebar.select_hub(key)
        if key == "pages":
            self._pages_hub.show_items(page_items(rows, by_id, extends, self._node_title))
        elif key == "whiteboards":
            self._whiteboards_hub.show_items(
                [
                    CollectionItem(id=row.id, title=self._node_title(row), subtitle=row.content_plain or "Empty whiteboard", icon=row.icon)
                    for row in rows
                    if row.parent_id is None and system_class_uuid("whiteboard") in row.class_ids
                ]
            )
        elif key == "classes":
            self._classes_hub.show_items(class_items(rows))
        elif key == "collections":
            self._collections_hub.show_queries(self._query_tabs())
        elif key == "sources":
            self._sources_hub.show_items(self._source_items())
        elif key == "contacts":
            self._contacts_hub.show_items(self._contact_items())
        elif key == "assets":
            self._assets_hub.show_items(self._asset_items())
        elif key == "readLater":
            self._read_later_hub.show_items(self._source_items(web_page_only=True))
        elif key == "journal":
            self._journal_hub.show_items(journal_items(rows))
        self._content_stack.set_visible_child_name(key)

    def _refresh_collection_hubs(self) -> None:
        visible = self._content_stack.get_visible_child_name()
        if visible in {"journal", "pages", "whiteboards", "classes"}:
            self._show_collection_hub(visible)

    def _open_day(self, iso_day: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID
        envelopes = date_chain_envelopes(
            workspace_id=self._workspace_id,
            actor_id=actor_id,
            device_id=config_store.ensure_device_id(),
            iso_day=iso_day,
            store_reads=lambda node_id: store.node(self._workspace_id or "", node_id),
            clock=self._clock,
        )
        node_id = day_node_id(iso_day)
        self._write_and_open(envelopes, node_id, "Day page ready — syncing…")

    def _on_back(self, *_args: object) -> None:
        node_id = self._history.back()
        if node_id is not None:
            self._open_node(node_id, record_history=False)
        self._update_history_buttons()

    def _on_forward(self, *_args: object) -> None:
        node_id = self._history.forward()
        if node_id is not None:
            self._open_node(node_id, record_history=False)
        self._update_history_buttons()

    def _update_history_buttons(self) -> None:
        self._back_button.set_sensitive(self._history.index > 0)
        self._forward_button.set_sensitive(0 <= self._history.index < len(self._history.entries) - 1)

    def _on_quick_capture(self, *_args: object) -> None:
        QuickCaptureDialog(on_create=self._on_quick_capture_create).present(self)

    def _on_quick_capture_create(self, destination: str, text: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID
        device_id = config_store.ensure_device_id()
        if destination == "inbox":
            parent_id = SYSTEM_PAGE_INBOX
            envelopes = []
        else:
            iso_day = datetime.now().date().isoformat()
            parent_id = day_node_id(iso_day)
            envelopes = date_chain_envelopes(
                workspace_id=self._workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                iso_day=iso_day,
                store_reads=lambda node_id: store.node(self._workspace_id or "", node_id),
                clock=self._clock,
            )
        envelopes.extend(
            quick_capture_envelopes(
                workspace_id=self._workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                parent_id=parent_id,
                text=text,
                clock=self._clock,
            )
        )
        self._write_and_open(envelopes, parent_id, "Blocks added — syncing…")

    def _on_create_whiteboard(self) -> None:
        self._prompt_for_name("New whiteboard", "Untitled whiteboard", self._create_whiteboard_named)

    def _create_whiteboard_named(self, title: str) -> None:
        if self._workspace_id is None:
            return
        envelope = create_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            parent_id=None,
            content_ast=[{"type": "text", "text": title}],
            clock=self._clock,
            embedded=False,
            class_ids=[system_class_uuid("whiteboard")],
        )
        self._write_and_open([envelope], str(envelope.payload["objectId"]), "Whiteboard created — syncing…")

    def _on_create_page(self) -> None:
        self._prompt_for_name("New page", "Untitled page", self._create_page_named)

    def _create_page_named(self, title: str) -> None:
        if self._workspace_id is None:
            return
        envelope = object_create_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            title=title,
            clock=self._clock,
        )
        self._write_and_open([envelope], str(envelope.payload["objectId"]), "Page created — syncing…")

    def _on_create_class(self) -> None:
        self._prompt_for_name("New class", "Untitled class", self._create_class_named)

    def _create_class_named(self, title: str) -> None:
        if self._workspace_id is None:
            return
        envelope = class_create_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            title=title,
            clock=self._clock,
        )
        self._write_and_open([envelope], str(envelope.payload["classId"]), "Class created — syncing…")

    def _prompt_for_name(self, title: str, default: str, on_create: Callable[[str], None]) -> None:
        dialog = Adw.Dialog(title=title, content_width=360, content_height=160)
        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=12, margin_bottom=12, margin_start=18, margin_end=18)
        entry = Adw.EntryRow(title="Title", text=default)
        create = Gtk.Button(label="Create", halign=Gtk.Align.END)
        create.add_css_class("suggested-action")
        body.append(entry)
        body.append(create)
        dialog.set_child(body)

        def submit(*_args: object) -> None:
            on_create(entry.get_text())
            dialog.close()

        create.connect("clicked", submit)
        entry.connect("activate", submit)
        dialog.present(self)

    def _history_snapshots(self, envelopes: Sequence[RelayEnvelope]) -> dict[str, Any]:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return {}
        ids = dict.fromkeys(node_id for envelope in envelopes for node_id in envelope.affected_node_ids)
        snapshots: dict[str, Any] = {}
        for node_id in ids:
            row = store.node(self._workspace_id, node_id)
            if row is None:
                snapshots[node_id] = None
                continue
            properties = tuple(
                PropertySnapshot(
                    schema_id=prop.property_schema_id,
                    idx=prop.idx,
                    value=prop.value,
                    metadata=prop.metadata,
                )
                for prop in store.get_effective_properties(node_id)
                if prop.source == "authored"
            )
            siblings = store.children(self._workspace_id, row.parent_id) if row.parent_id is not None else []
            sibling_ids = [sibling.id for sibling in siblings]
            index = sibling_ids.index(node_id) if node_id in sibling_ids else -1
            snapshots[node_id] = snapshot_of(
                row,
                properties,
                before_sibling_id=sibling_ids[index - 1] if index > 0 else None,
                after_sibling_id=sibling_ids[index + 1] if index >= 0 and index + 1 < len(sibling_ids) else None,
            )
        return snapshots

    def _record_history(self, envelopes: Sequence[RelayEnvelope], before: dict[str, Any], origin: str = "window") -> None:
        self._journal.push(UndoEntry(before=before, after=self._history_snapshots(envelopes), origin=origin))
        self._editor.refresh_history_buttons()

    def _undo_shared(self, *_args: object) -> None:
        entry = self._journal.undo()
        if entry is not None:
            self._editor.restore_history_entry(entry)
            self._editor.refresh_history_buttons()
            self._refresh_sidebar()

    def _redo_shared(self, *_args: object) -> None:
        entry = self._journal.redo()
        if entry is not None:
            self._editor.restore_history_entry(entry, redo=True)
            self._editor.refresh_history_buttons()
            self._refresh_sidebar()

    def _write_and_open(self, envelopes: list[RelayEnvelope], node_id: str, message: str) -> None:
        store = self._require_store()
        if store is None:
            return
        before = self._history_snapshots(envelopes)
        try:
            for envelope in envelopes:
                store.enqueue(envelope)
                store.apply_remote(envelope)
        except (EnvelopeValidationError, MoveGuardError, ValueError) as exc:
            self.show_toast(str(exc))
            return
        self._record_history(envelopes, before, "creation")
        self.show_toast(message)
        self._open_node(node_id)
        self._refresh_collection_hubs()
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._on_sync_ok(), on_error=self._on_sync_error)

    def _on_favorite_toggled(self, button: Gtk.ToggleButton) -> None:
        if self._updating_favorite:
            return
        node_id = self._current_node_id
        if node_id is None:
            return
        if button.get_active():
            self._favorites = (node_id, *(item for item in self._favorites if item != node_id))
        else:
            self._favorites = tuple(item for item in self._favorites if item != node_id)
        config_store.save_favorites(self._favorites)
        button.set_tooltip_text("Remove from favorites" if button.get_active() else "Add to favorites")
        client = self._client
        if client is not None and self._prefs_loaded:
            run_in_worker(
                partial(client.patch_prefs, favorites=self._favorites),
                on_done=self._on_prefs_loaded,
                on_error=self._on_prefs_unreachable,
            )

    # ------------------------------------------------------------ cards hub

    def _on_create_query(self) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        dialog = QueryBuilderDialog(
            raw_ast=None,
            facts=self._builder_facts(store, self._workspace_id),
            self_node_id=None,
            pick_candidates=lambda family: self._query_pick_candidates(store, self._workspace_id or "", family),
            on_apply=self._create_query_ast,
            preview=lambda raw: self._preview_query_ast(store, self._workspace_id or "", raw, None),
        )
        dialog.present(self)

    def _create_query_ast(self, ast: dict[str, Any]) -> None:
        if self._workspace_id is None:
            return
        envelope = create_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            parent_id=None,
            content_ast=[{"type": "query", "queryAst": ast}],
            class_ids=[system_class_uuid("query")],
            clock=self._clock,
            embedded=False,
        )
        self._apply_collection_envelopes([envelope], "Query created — syncing…")

    def _apply_collection_envelopes(self, envelopes: list[RelayEnvelope], message: str) -> None:
        store = self._require_store()
        if store is None:
            return
        before = self._history_snapshots(envelopes)
        for envelope in envelopes:
            store.enqueue(envelope)
            store.apply_remote(envelope)
        self._record_history(envelopes, before, "collection")
        self.show_toast(message)
        self._on_hub_selected("collections")
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._on_hub_selected("collections"), on_error=self._on_sync_error)

    def _query_tabs(self) -> list[QueryTab]:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return []
        tabs: list[QueryTab] = []
        for node in store.class_members(self._workspace_id, system_class_uuid("query")):
            ast = next((token.get("queryAst") for token in parse_content_ast(node.content) if isinstance(token, dict) and token.get("type") == "query"), None)
            if ast is not None:
                tabs.append(QueryTab(id=node.id, title=self._node_title(node), ast=ast))
        return tabs

    def _on_query_collection_run(self, tab: QueryTab) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        try:
            result = store.run_query_ast(self._workspace_id, tab.ast, self_node_id=tab.id)
        except ValueError as exc:
            self.show_toast(str(exc))
            return
        columns = list(result.rows[0].keys()) if result.rows else ["id", "content_plain"]
        rows = [[row.get(column) for column in columns] for row in result.rows]
        names = {row.id: self._node_title(row) for row in store.nodes(self._workspace_id)}
        self._collections_hub.show_results(columns, rows, names)

    def _on_export_collection_csv(self, _filename: str, columns: Sequence[str], rows: Sequence[Sequence[Any]]) -> None:
        self._prompt_for_path("Export collection as CSV", "collection.csv", partial(self._export_collection_csv_path, columns, rows))

    def _export_collection_csv_path(self, columns: Sequence[str], rows: Sequence[Sequence[Any]], path: str) -> None:
        try:
            AdvancedCollectionView.write_csv(path, columns, rows)
        except OSError as exc:
            self.show_toast(str(exc))
            return
        self.show_toast("Collection exported")

    def _source_items(self, *, web_page_only: bool = False) -> list[LibraryItem]:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return []
        class_id = system_class_uuid("web_page" if web_page_only else "source")
        items: list[LibraryItem] = []
        for member in store.class_members(self._workspace_id, class_id):
            properties = store.get_effective_properties(member.id)
            stored = next(
                (citekey_text_of(store, self._workspace_id, prop.value) for prop in properties if prop.property_schema_id == CITEKEY_PROPERTY_ID),
                "",
            )
            derived = derived_citekey_for(store, self._workspace_id, member.id)
            citekey = derived if derived is not None else stored
            kinds = [
                self._node_title(class_row)
                for class_id in member.class_ids
                if (class_row := store.node(self._workspace_id, class_id)) is not None
            ]
            subtitle = " · ".join(value for value in (citekey, ", ".join(kinds)) if value)
            items.append(LibraryItem(id=member.id, title=self._node_title(member), subtitle=subtitle, kind=", ".join(kinds)))
        return items

    def _contact_items(self) -> list[LibraryItem]:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return []
        items: list[LibraryItem] = []
        for member in store.class_members(self._workspace_id, system_class_uuid("person")):
            values = [
                str(prop.value)
                for prop in store.get_effective_properties(member.id)
                if prop.schema is not None and prop.schema.name.casefold() in {"email", "phone"} and prop.value
            ]
            items.append(LibraryItem(id=member.id, title=self._node_title(member), subtitle=" · ".join(values), kind="Person"))
        return items

    def _asset_items(self) -> list[LibraryItem]:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return []
        return [
            LibraryItem(
                id=node.id,
                title=asset.original_name or self._node_title(node),
                subtitle=f"{asset.mime_type} · {format_bytes(asset.size)}",
                kind=asset.mime_type,
                action_id=asset.asset_id,
            )
            for node, asset in store.asset_rows(self._workspace_id)
        ]

    def _on_create_source(self) -> None:
        client = self._require_client()
        store = self._require_store()
        if client is None or store is None or self._workspace_id is None:
            return
        workspace_id = self._workspace_id
        SourceDialog(
            resolve=lambda raw: resolve_source_input(client, raw),
            find_duplicate=lambda record: find_source_duplicate(store, workspace_id, record),
            on_create=self._create_resolved_source,
            on_manual=lambda: self._prompt_for_name("New source", "Untitled source", self._create_source_named),
            on_open=self._open_node,
        ).present(self)

    def _create_resolved_source(self, record: ResolvedSource) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelopes = resolved_source_envelopes(
            record,
            store=store,
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            clock=self._clock,
        )
        self._write_and_open(envelopes, str(envelopes[0].payload["objectId"]), "Source created — syncing…")

    def _create_source_named(self, title: str) -> None:
        self._create_library_node(title, system_class_uuid("web_page"), "Source created — syncing…")

    def _on_create_contact(self) -> None:
        self._prompt_for_name("New contact", "Untitled contact", self._create_contact_named)

    def _create_contact_named(self, title: str) -> None:
        self._create_library_node(title, system_class_uuid("person"), "Contact created — syncing…")

    def _create_library_node(self, title: str, class_id: str, message: str) -> None:
        if self._workspace_id is None:
            return
        envelope = create_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            parent_id=None,
            content_ast=[{"type": "text", "text": title}],
            class_ids=[class_id],
            clock=self._clock,
            embedded=False,
        )
        self._write_and_open([envelope], str(envelope.payload["objectId"]), message)

    def _on_export_bibtex(self) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        rows = store.class_members(self._workspace_id, system_class_uuid("source"))
        properties = {
            row.id: {
                prop.schema.name: prop.value
                for prop in store.get_effective_properties(row.id)
                if prop.schema is not None
            }
            for row in rows
        }
        citekeys = {
            row.id: derived_citekey_for(store, self._workspace_id, row.id) or next(
                (citekey_text_of(store, self._workspace_id, prop.value) for prop in store.get_effective_properties(row.id) if prop.property_schema_id == CITEKEY_PROPERTY_ID),
                "",
            )
            for row in rows
        }
        self._prompt_for_path("Export sources as BibTeX", "sources.bib", partial(self._export_bibtex_path, rows, properties, citekeys))

    def _export_bibtex_path(self, rows: list[NodeRow], properties: dict[str, dict[str, Any]], citekeys: dict[str, str], path: str) -> None:
        try:
            Path(path).write_text(bibtex_for_sources(rows, properties, citekeys), encoding="utf-8")
        except OSError as exc:
            self.show_toast(str(exc))
            return
        self.show_toast("BibTeX exported")

    def _on_import_vcard(self) -> None:
        self._prompt_for_path("Import vCard", "", self._import_vcard_path)

    def _import_vcard_path(self, path: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        schemas = {schema.name.replace(" ", "").casefold(): schema.id for schema in store.property_schema_summaries(self._workspace_id)}
        schema_ids = {
            "personClassId": system_class_uuid("person"),
            "givenName": schemas.get("givenname", ""),
            "familyName": schemas.get("familyname", ""),
            "email": schemas.get("email", ""),
            "phone": schemas.get("phone", ""),
        }
        try:
            envelopes = vcard_import_envelopes(
                Path(path).read_text(encoding="utf-8"),
                schema_ids=schema_ids,
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                clock=self._clock,
            )
        except (OSError, UnicodeError, ValueError) as exc:
            self.show_toast(str(exc))
            return
        if not envelopes:
            self.show_toast("No contacts found in the vCard")
            return
        self._commit_metadata_envelopes(envelopes, str(envelopes[0].payload["objectId"]), "Contacts imported — syncing…")

    def _on_export_vcard(self) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        rows = store.class_members(self._workspace_id, system_class_uuid("person"))
        properties = {
            row.id: {
                prop.schema.name: prop.value
                for prop in store.get_effective_properties(row.id)
                if prop.schema is not None
            }
            for row in rows
        }
        self._prompt_for_path("Export contacts as vCard", "contacts.vcf", partial(self._export_vcard_path, rows, properties))

    def _export_vcard_path(self, rows: list[NodeRow], properties: dict[str, dict[str, Any]], path: str) -> None:
        try:
            Path(path).write_text(vcard_for_contacts(rows, properties), encoding="utf-8")
        except OSError as exc:
            self.show_toast(str(exc))
            return
        self.show_toast("vCard exported")

    def _on_asset_download(self, _node_id: str, asset_id: str) -> None:
        client = self._require_client()
        context = self._asset_context
        if client is None or context is None or self._workspace_id is None:
            return
        store = self._require_store()
        info = store.asset_info(asset_id) if store is not None else None
        filename = info.original_name if info is not None else f"{asset_id}.bin"
        run_in_worker(
            lambda: download_asset_bytes(client, context.crypto, workspace_id=self._workspace_id or "", asset_id=asset_id, cache=self._asset_cache),
            on_done=lambda data: self._prompt_for_path("Download asset", filename, partial(self._write_asset_download, data)),
            on_error=self._on_sync_error,
        )

    def _write_asset_download(self, data: bytes, path: str) -> None:
        try:
            Path(path).write_bytes(data)
        except OSError as exc:
            self.show_toast(str(exc))
            return
        self.show_toast("Asset downloaded")

    def _on_asset_delete(self, node_id: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelope = object_delete_envelope(
            store=store,
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            object_id=node_id,
            clock=self._clock,
            permanent=True,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Asset deleted — syncing…")

    def _show_hub_chrome(self, title: str) -> None:
        self.set_title(f"{title} — Notees")
        self._edit_toggle.set_visible(False)
        self._attach_button.set_visible(False)
        self._record_button.set_visible(False)
        self._context_toggle.set_visible(False)
        self._favorite_button.set_visible(False)
        self._context_split.set_show_sidebar(False)

    def _show_cards_hub(self) -> None:
        """The hub surface: a sibling of view/edit in the content stack,
        never a node — the pinned sidebar row selects it, a node selection
        switches back (``_show_node ``)."""
        self._show_hub_chrome("Cards")
        self._refresh_hub()
        self._sidebar.select_cards()
        self._content_stack.set_visible_child_name("cards")

    def _show_graph(self) -> None:
        """The graph surface: a sibling of view/edit/cards in the content
        stack — the pinned sidebar row selects it, clicking a node opens it
        (the window's navigate seam, which switches back to the page view)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        self._show_hub_chrome("Graph")
        self._graph_view.show_graph(
            store=store, workspace_id=self._workspace_id, current_node_id=self._current_node_id
        )
        self._sidebar.select_graph()
        self._content_stack.set_visible_child_name("graph")

    def _refresh_hub(self) -> None:
        """Recompute the hub from the live mirror: card members → bucket
        rows over the effective cardDue read → the pure partition. Runs on
        workspace sync, interval sync, and post-session close (the last via
        ``_show_cards_hub ``)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        rows = store.nodes(self._workspace_id)
        members = card_members(rows, store.class_extends_edges())
        due_schema = card_property_uuid("cardDue")
        bucket_rows = [
            CardBucketRow(member.id, card_due_day(store.get_effective_properties(member.id), due_schema))
            for member in members
        ]
        today = datetime.now().date().isoformat()
        buckets = partition_cards_into_buckets(bucket_rows, today)
        names = {member.id: self._node_title(member) for member in members}
        self._cards_hub.show_hub(buckets=buckets, names=names, algorithm=self.cards_algorithm())

    # ------------------------------------------------------------- tasks hub

    def _show_tasks_hub(self) -> None:
        """The tasks surface: a sibling of view/edit/cards in the content
        stack, never a node — the pinned sidebar row selects it, a node
        selection switches back (``_show_node ``)."""
        self._show_hub_chrome("Tasks")
        self._refresh_tasks_hub()
        self._sidebar.select_tasks()
        self._content_stack.set_visible_child_name("tasks")

    def _tasks_facts(self) -> tuple[list[TaskFacts], dict[str, NodeRow], dict[str, str]]:
        """The hub's derived inputs: the member facts, the live node rows by
        id, and the status schema's option id → label map. The pure
        :func:`task_facts_of` adapter reads each member's effective
        properties (derived Pending included — the class supplies it)."""
        store = self._require_store()
        assert store is not None and self._workspace_id is not None
        rows = store.nodes(self._workspace_id)
        by_id = {row.id: row for row in rows}
        members = task_members(rows, store.class_extends_edges())
        summaries = {schema.id: schema for schema in store.property_schema_summaries(self._workspace_id)}
        status_summary = summaries.get(task_property_uuid("taskStatus"))
        status_options = dict(status_summary.options) if status_summary is not None else {}
        live_ids = frozenset(by_id)
        facts = [
            task_facts_of(
                member.id,
                store.get_effective_properties(member.id),
                status_options=status_options,
                live_node_ids=live_ids,
                rows_by_id=by_id,
            )
            for member in members
        ]
        return facts, by_id, status_options

    def _refresh_tasks_hub(self) -> None:
        """Recompute the hub from the live mirror (workspace sync, interval
        sync, post-write). The selected scope persists device-locally
        (``tasks_section `` — never an op); the model sanitizes a stale key."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        facts, by_id, status_options = self._tasks_facts()
        selected = config_store.load_tasks_section()
        today = datetime.now().date().isoformat()
        model = hub_model(facts, selected=selected, today_iso=today)
        titles = {task.id: self._node_title(by_id[task.id]) for task in facts if task.id in by_id}
        project_names = {
            project_id: self._node_title(by_id[project_id])
            for project_id, _count in model.project_buckets
            if project_id in by_id
        }
        self._tasks_hub.set_offline(self._sync_offline)
        self._tasks_hub.show_hub(
            model=model,
            selected=model.selected,
            titles=titles,
            project_names=project_names,
            status_options=tuple(sorted(status_options.items(), key=lambda entry: entry[1])),
        )

    def _on_task_scope_selected(self, key: str) -> None:
        """The panel's scope pick — device-local persistence, then a
        re-render (the model re-derives; nothing writes)."""
        config_store.save_tasks_section(key)
        self._refresh_tasks_hub()

    def _on_task_toggle(self, task_id: str, done: bool) -> None:
        """The checkbox gesture: the shared close/reopen command with the
        Done/Pending target resolved against the LIVE options (a renamed
        option is an honest decline, never a designed-UUID write)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        summaries = {schema.id: schema for schema in store.property_schema_summaries(self._workspace_id)}
        status_summary = summaries.get(task_property_uuid("taskStatus"))
        status_options = dict(status_summary.options) if status_summary is not None else {}
        option_id = checkbox_target_option(done, status_options)
        if option_id is None:
            self.show_toast(f'No "{"Done" if done else "Pending"}" option on the status schema')
            return
        self._write_task_status(task_id, option_id, status_options, closed_present=task_property_uuid("taskClosedDate") in summaries)

    def _on_task_status_selected(self, task_id: str, option_id: str) -> None:
        """The direct Status selection — the SAME shared command as the
        checkbox (identical status + Closed-stamp batch)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        summaries = {schema.id: schema for schema in store.property_schema_summaries(self._workspace_id)}
        status_summary = summaries.get(task_property_uuid("taskStatus"))
        status_options = dict(status_summary.options) if status_summary is not None else {}
        self._write_task_status(task_id, option_id, status_options, closed_present=task_property_uuid("taskClosedDate") in summaries)

    def _write_task_status(
        self,
        task_id: str,
        option_id: str,
        status_options: dict[str, str],
        *,
        closed_present: bool,
    ) -> None:
        """The one close/reopen write path: build the batch (status +
        Closed stamp/clear), enqueue with the optimistic mirror apply, one
        sync — the web's single undo entry is the GTK batch."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelopes = task_status_envelopes(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            task_id=task_id,
            target_option_id=option_id,
            props=store.get_effective_properties(task_id),
            status_options=status_options,
            closed_schema_present=closed_present,
            clock=self._clock,
            at=datetime.now(),
        )
        self._enqueue_task_write(envelopes, "Task updated")

    def _on_task_postpone(self, task_id: str) -> None:
        """Push to tomorrow: the Scheduled rewrite (the clock time
        preserved), never a deadline, never a recurring task — the
        eligibility read gates the affordance, this is the write."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        facts_list, _by_id, _options = self._tasks_facts()
        facts = next((task for task in facts_list if task.id == task_id), None)
        if facts is None:
            return
        target = postpone_target_of(facts)
        if target is None:
            return  # the affordance never renders ineligible — belt and braces
        envelopes = postpone_task_envelopes(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            task_id=task_id,
            target=target,
            props=store.get_effective_properties(task_id),
            store_reads=lambda node_id: store.node(self._workspace_id or "", node_id),
            clock=self._clock,
            today_iso=datetime.now().date().isoformat(),
        )
        self._enqueue_task_write(envelopes, "Pushed to tomorrow")

    def _on_task_repeat(self, task_id: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        repeat = next(
            (prop for prop in store.get_effective_properties(task_id) if prop.property_schema_id == task_property_uuid("repeat")),
            None,
        )
        try:
            rule = parse_recurrence_rule(repeat.value) if repeat is not None and repeat.value is not None else None
        except ValueError as exc:
            self.show_toast(str(exc))
            return
        RecurrenceDialog(
            rule=rule,
            metadata=repeat.metadata if repeat is not None else None,
            on_save=lambda text, metadata: self._save_task_repeat(task_id, text, metadata),
            on_clear=lambda: self._clear_task_repeat(task_id),
        ).present(self)

    def _save_task_repeat(self, task_id: str, text: str, metadata: dict[str, Any]) -> None:
        if self._workspace_id is None:
            return
        envelope = property_set_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=task_id,
            schema_id=task_property_uuid("repeat"),
            idx=0,
            value=text,
            metadata=metadata,
            clock=self._clock,
        )
        self._enqueue_task_write([envelope], "Recurrence updated")

    def _clear_task_repeat(self, task_id: str) -> None:
        if self._workspace_id is None:
            return
        envelope = property_unset_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=task_id,
            schema_id=task_property_uuid("repeat"),
            idx=0,
            element_id=None,
            clock=self._clock,
        )
        self._enqueue_task_write([envelope], "Recurrence removed")

    def _enqueue_task_write(self, envelopes: list[RelayEnvelope], message: str) -> None:
        """The task-write outbox seam — the ``_enqueue_tag_write `` flow: one
        batch enqueued with the optimistic mirror apply (op-id dedupe makes
        the server echo harmless), then one sync on a worker thread. A
        structural guard failure toasts and stops the loop."""
        store = self._require_store()
        if store is None:
            return
        before = self._history_snapshots(envelopes)
        for envelope in envelopes:
            store.enqueue(envelope)
            try:
                store.apply_remote(envelope)
            except (CycleError, MoveGuardError) as exc:
                self.show_toast(str(exc))
                return
        self._record_history(envelopes, before, "tasks")
        self.show_toast(f"{message} — syncing…")
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._refresh_tasks_hub(), on_error=self._on_sync_error)
        else:
            self._refresh_tasks_hub()

    # --------------------------------------------------------- task capture

    def _on_task_capture(self) -> None:
        """The New-task flow: the capture dialog over the explicit target
        search (SCHEMA.md "Task management" — explicit targets only, no
        inferred targeting; the confirmation preview names the destination
        before anything writes)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        workspace_id = self._workspace_id
        dialog = TaskCaptureDialog(
            candidates_for=lambda query: capture_candidates(
                store.nodes(workspace_id), store.class_extends_edges(), query
            ),
            on_create=self._on_task_capture_create,
        )
        dialog.present(self)

    def _on_task_capture_create(self, title: str, target: CaptureTarget | None) -> None:
        """The confirmed capture: revalidate the pick (a stale target falls
        back honestly to the standalone default), then write the ordinary
        ops — the parent for a page target, the Project property for a
        project target."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        effective, stale = resolve_capture_target(target, lambda node_id: store.node(self._workspace_id or "", node_id))
        if stale:
            self.show_toast("The chosen target is gone — created as a standalone task")
        envelopes = task_capture_envelopes(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            task_id=new_uuid7(),
            title=title,
            target=effective,
            clock=self._clock,
        )
        self._enqueue_task_write(envelopes, "Task created")

    def _start_review(self, card_ids: list[str]) -> None:
        """Open the review session over the hand-off ids (the hub's Review
        action): the queue is the pure due-then-fresh build over the Task-2
        reads — a direct open with no hand-off falls back to all card
        members (the web deep-link fallback)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        members = card_members(store.nodes(self._workspace_id), store.class_extends_edges())
        ids = card_ids if card_ids else [member.id for member in members]
        due_schema = card_property_uuid("cardDue")
        queue_rows = [
            CardBucketRow(card_id, card_due_day(store.get_effective_properties(card_id), due_schema))
            for card_id in ids
        ]
        today = datetime.now().date().isoformat()
        queue = build_review_queue(queue_rows, today)
        if not queue:
            self.show_toast("Nothing to review — no due or new cards")
            return
        # The session's scheduler is read ONCE here (the web's mount-time
        # read; every card.review op records which algorithm ran).
        algorithm = self.cards_algorithm()
        session_id = new_uuid7()
        dialog = ReviewSessionDialog(
            queue=queue,
            load_card=self._load_session_card,
            on_grade=lambda card_id, grade, before: self._grade_session_card(
                session_id, algorithm, card_id, grade, before
            ),
            on_close=self._show_cards_hub,
        )
        dialog.present(self)

    def _load_session_card(self, card_id: str) -> LoadedCard | None:
        """The session's lazy card read: the node, its embedded children
        (the back), and the derived SRS state before grading — the
        JOURNAL-derived state (``card_srs_state `` over ``list_card_reviews ``),
        the plan-sanctioned GTK divergence from the web session's
        effective-properties read (``core.cards.card_srs_state `` is the
        journal twin of that read)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return None
        row = store.node(self._workspace_id, card_id)
        if row is None:
            return None
        children = [child for child in store.children(self._workspace_id, card_id) if child.is_embedded]
        return LoadedCard(
            title=self._node_title(row),
            front=ast_to_view(row.content, resolve_name=self._resolve_name),
            back_children=tuple(ast_to_view(child.content, resolve_name=self._resolve_name) for child in children),
            state=card_srs_state(store.list_card_reviews(card_id)),
        )

    def _grade_session_card(
        self,
        session_id: str,
        algorithm: CardsAlgorithm,
        card_id: str,
        grade: CardGrade,
        state_before: CardSrsState,
    ) -> None:
        """The grade's write path (owner ruling 3 — enqueue + one sync per
        grade; ruling 7 — no undo journal): the Task-4 envelopes in order —
        the due-day date-chain ensure, the property batch at the row's
        existing idx, the ``card.review `` history op last — all enqueued with
        the optimistic mirror apply (the ``_enqueue_tag_write `` pattern).
        A structural guard failure toasts and stops the loop; the envelopes
        ALREADY enqueued stay in the outbox (the fail-loud house posture —
        the loud report, never a silent partial undo)."""
        store = self._require_store()
        workspace_id = self._workspace_id
        if store is None or workspace_id is None:
            return
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID
        device_id = config_store.ensure_device_id()
        today = datetime.now().date().isoformat()
        state_after = next_card_state(state_before, grade, algorithm, today)

        envelopes: list[RelayEnvelope] = []
        if state_after.due is not None:
            envelopes.extend(
                date_chain_envelopes(
                    workspace_id=workspace_id,
                    actor_id=actor_id,
                    device_id=device_id,
                    iso_day=state_after.due,
                    store_reads=lambda node_id: store.node(workspace_id, node_id),
                    clock=self._clock,
                )
            )
        envelopes.extend(
            review_property_envelopes(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                card_id=card_id,
                state_after=state_after,
                algorithm=algorithm,
                props=store.get_effective_properties(card_id),
                clock=self._clock,
            )
        )
        envelopes.append(
            card_review_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                card_id=card_id,
                grade=grade,
                algorithm=algorithm,
                state_before=state_before,
                state_after=state_after,
                session_id=session_id,
                reviewed_at=datetime.now(UTC).isoformat(),
                clock=self._clock,
            )
        )
        before = self._history_snapshots(envelopes)
        for envelope in envelopes:
            store.enqueue(envelope)
            try:
                store.apply_remote(envelope)
            except (CycleError, MoveGuardError) as exc:
                self.show_toast(str(exc))
                return
        self._record_history(envelopes, before, "cards")
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: None, on_error=self._on_sync_error)

    def _on_workspaces_loaded(self, workspaces: list[Any]) -> None:
        self._workspace_names = {ws.id: str(ws.name or ws.id) for ws in workspaces}
        # The fail-loud ruling's selector parity: a keyed workspace shows the
        # lock emblem while no master key is available (one master key serves
        # every workspace, so the badge is session-wide).
        locked_ids = frozenset(ws.id for ws in workspaces if getattr(ws, "encrypted", False) and not self._master_key)
        self._sidebar.set_workspaces(workspaces, locked_ids=locked_ids)
        workspace_id = self._sidebar.selected_workspace()
        if workspace_id is not None and (workspace_id != self._workspace_id or self._engine is None):
            self._on_workspace_selected(workspace_id)

    def _on_workspace_selected(self, workspace_id: str) -> None:
        client = self._require_client()
        store = self._require_store()
        if client is None or store is None:
            return
        self._workspace_id = workspace_id
        self._editor.set_workspace(workspace_id)
        old_runtime = self._shared_space_runtime
        if old_runtime is not None:
            old_runtime.close()
            self._shared_space_runtime = None
        if self._shared_space_source_id:
            GLib.source_remove(self._shared_space_source_id)
            self._shared_space_source_id = 0
        old_engine = self._engine
        if old_engine is not None:
            old_engine.stop_realtime()
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID

        # The crypto is a constructor requirement (E2EE is the only mode):
        # resolve the workspace key on the worker FIRST, then construct the
        # engine with its provider. None → the locked banner, no engine.
        def resolve() -> EnvelopeCrypto | None:
            return self._resolve_workspace_crypto(client, workspace_id)

        def proceed(crypto: EnvelopeCrypto | None) -> None:
            if crypto is None:
                self._on_workspace_opened(workspace_id, False, False)
                return
            def refresh_keyring(new_epoch: int, _reason: str) -> None:
                def load() -> EnvelopeCrypto | None:
                    return self._resolve_workspace_keyring(client, workspace_id)

                def swap(fresh: EnvelopeCrypto | None) -> None:
                    if fresh is not None and fresh.active_epoch >= new_epoch:
                        engine.set_crypto(fresh)

                run_in_worker(load, on_done=swap, on_error=self._on_sync_error)

            engine = SyncEngine(
                client,
                store,
                actor_id=actor_id,
                workspace_id=workspace_id,
                clock=self._clock,
                crypto=crypto,
                on_key_epoch_rotate=refresh_keyring,
                on_presence=self._on_presence,
            )
            engine.start_realtime()
            self._engine = engine
            self._asset_context = AssetContext(client, lambda: engine.crypto, workspace_id, self._asset_cache)
            if self._master_key is not None:
                runtime = SharedSpaceRuntime(
                    client=client,
                    source_store=store,
                    source_engine=engine,
                    master_key=self._master_key,
                    workspace_id=workspace_id,
                    state_dir=self._config.data_dir / "shared-spaces",
                    actor_id=actor_id,
                    device_id=config_store.ensure_device_id(),
                )
                self._shared_space_runtime = runtime
                self._shared_space_source_id = GLib.timeout_add_seconds(10, self._on_shared_space_tick)
                run_in_worker(runtime.resume, on_error=self._on_sync_error)
            self._start_interval_sync()

            def work() -> tuple[bool, bool]:
                restored = engine.maybe_restore_snapshot()
                engine.sync()
                return True, restored

            run_in_worker(work, on_done=lambda result: self._on_workspace_opened(workspace_id, *result), on_error=self._on_sync_error)

        run_in_worker(resolve, on_done=proceed, on_error=self._on_sync_error)

    def _on_record_clicked(self, *_args: object) -> None:
        recorder = self._recorder
        if recorder is not None and recorder.recording:
            recorder.present(self)
            return
        if self._current_node_id is None or self._workspace_id is None:
            self.show_toast("Open a page before recording")
            return
        if self._edit_toggle.get_active():
            self.show_toast("Save or leave editing before recording")
            return
        try:
            recorder = VoiceRecorderDialog(
                library=self._recording_library,
                workspace_id=self._workspace_id,
                node_id=self._current_node_id,
                on_saved=self._on_recording_saved,
                on_state=self._on_recording_state,
            )
        except RuntimeError as exc:
            self.show_toast(str(exc))
            return
        self._recorder = recorder
        recorder.present(self)

    def _on_recording_state(self, active: bool, seconds: int) -> None:
        self._record_button.set_label(f"{seconds // 60}:{seconds % 60:02d}" if active else "")
        if not active:
            self._record_button.set_icon_name("audio-input-microphone-symbolic")
        self._record_button.set_tooltip_text("Open active recording" if active else "Record voice")

    def _on_recording_saved(self) -> None:
        self.show_toast("Recording stored on this device — uploading…")
        self._drain_recordings()

    def _drain_recordings(self) -> None:
        client = self._require_client()
        store = self._require_store()
        engine = self._engine
        context = self._asset_context
        workspace_id = self._workspace_id
        if (
            self._recording_drain_running
            or client is None
            or store is None
            or engine is None
            or context is None
            or workspace_id is None
            or not self._recording_library.pending()
        ):
            return
        self._recording_drain_running = True

        def work() -> list[tuple[str, str]]:
            failures = drain_recordings(
                self._recording_library,
                lambda record, data: save_recording(
                    client,
                    store,
                    context.crypto,
                    workspace_id=workspace_id,
                    actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                    device_id=config_store.ensure_device_id(),
                    node_id=record.node_id,
                    filename=record.filename,
                    data=data,
                    mime_type=record.mime_type,
                    bookmarks=list(record.bookmarks),
                    clock=self._clock,
                ),
                workspace_id=workspace_id,
            )
            if not failures:
                engine.sync()
            return failures

        def done(failures: list[tuple[str, str]]) -> None:
            self._recording_drain_running = False
            if failures:
                self.show_toast(f"{len(failures)} recording(s) pending — retry on the next sync")
            else:
                self.show_toast("Recording uploaded and attached")
            if self._current_node_id is not None:
                self._show_node(self._current_node_id)

        def failed(exc: Exception) -> None:
            self._recording_drain_running = False
            self._on_sync_error(exc)

        run_in_worker(work, on_done=done, on_error=failed)

    def _on_attach_clicked(self, *_args: object) -> None:
        """Pick a file, seal + upload + attach it on a worker, and refresh the page."""
        client = self._require_client()
        store = self._require_store()
        engine = self._engine
        context = self._asset_context
        node_id = self._current_node_id
        workspace_id = self._workspace_id
        if client is None or store is None or engine is None or context is None or node_id is None or workspace_id is None:
            self.show_toast("Open a page before attaching a file")
            return
        if self._edit_toggle.get_active():
            self.show_toast("Save or leave plain-text editing before attaching a file")
            return

        self._prompt_for_path("Attach file", "", self._attach_file_path)

    def _attach_file_path(self, path: str) -> None:
        client = self._require_client()
        store = self._require_store()
        engine = self._engine
        context = self._asset_context
        node_id = self._current_node_id
        workspace_id = self._workspace_id
        if client is None or store is None or engine is None or context is None or node_id is None or workspace_id is None:
            return
        file_path = Path(path)
        mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"

        def work() -> str:
            upload_and_attach_asset(
                client,
                store,
                context.crypto,
                workspace_id=workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                filename=file_path.name,
                data=file_path.read_bytes(),
                mime_type=mime,
                clock=self._clock,
            )
            engine.sync()
            return file_path.name

        def done(name: str) -> None:
            self.show_toast(f"Attached {name}")
            if self._current_node_id is not None:
                self._show_node(self._current_node_id)

        run_in_worker(work, on_done=done, on_error=self._on_sync_error)

    def _on_sharing_clicked(self, *_args: object) -> None:
        client = self._require_client()
        master_key = self._master_key
        workspace_id = self._workspace_id
        store = self._store
        engine = self._engine
        shared_space_runtime = self._shared_space_runtime
        if client is None or master_key is None or workspace_id is None or store is None or engine is None or shared_space_runtime is None:
            self.show_toast("Sign in with your password to manage workspace sharing and keys")
            return
        from notees_gtk.ui.sharing_dialog import SharingDialog

        current_row = store.node(workspace_id, self._current_node_id) if self._current_node_id is not None else None
        SharingDialog(
            client=client,
            store=store,
            engine=engine,
            master_key=master_key,
            workspace_id=workspace_id,
            node_id=self._current_node_id,
            node_title=self._node_title(current_row) if current_row is not None else "Shared page",
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            clock=self._clock,
            shared_space_runtime=shared_space_runtime,
            on_open_workspace=self._on_workspace_selected,
            on_changed=self._load_workspaces,
        ).present(self)

    def _resolve_workspace_keyring(self, client: NoteesClient, workspace_id: str) -> EnvelopeCrypto | None:
        """Open every epoch wrap this member holds (``GET /workspaces/:id/keys ``), or ``None `` when absent."""
        master_key = self._master_key
        if master_key is None:
            return None
        try:
            keyring = client.fetch_workspace_keyring(workspace_id)
            if keyring is None or not keyring["keys"]:
                return None
            keypair = client.fetch_account_keypair()
            seed = (
                unwrap_workspace_key(master_key, keypair["wrappedPrivateKey"])
                if keypair is not None
                else None
            )
            crypto = keyring_from_wraps(master_key, int(keyring["activeEpoch"]), keyring["keys"], private_seed=seed)
            from notees_gtk.core.sharing import load_subtree_keyring

            return load_subtree_keyring(client, master_key, workspace_id, crypto)
        except (ApiError, ValueError) as exc:
            _log.warning("Workspace keyring unwrap failed for %s (%s); refusing content sync", workspace_id, exc)
            return None

    def _resolve_workspace_crypto(self, client: NoteesClient, workspace_id: str) -> EnvelopeCrypto | None:
        """Fetch-or-ensure the workspace key and return the engine's provider.

        Runs on the worker thread BEFORE the engine constructs — the crypto
        is a constructor requirement (E2EE is the only mode). Returns
        ``None `` when content sync must refuse (the window shows the locked
        banner):

        - the key status is undetectable (an operator/API-key principal is
          403'd off ``/key ``; an offline start cannot ask);
        - the workspace is keyed and this session has no usable key (no
          master key in memory, or the wrapped record does not open under
          the account's current master key);
        - the workspace has no key record and no master key to ensure one
          (a pre-E2EE legacy row — the migrate-e2ee script is the
          remediation);
        - the ensure-PUT (mint + store a fresh key) failed.

        There is no plaintext fallback: every arm refuses loud.
        """
        master_key = self._master_key
        try:
            wrapped = client.fetch_workspace_key(workspace_id)
        except ApiError as exc:
            if exc.status is None or exc.status == 429 or exc.status >= 500:
                raise
            _log.warning("Workspace key status unavailable for %s (%s); content sync refused", workspace_id, exc.detail)
            return None
        if master_key is None:
            if wrapped is not None:
                # Keyed workspace, no master key (a fresh key-only session,
                # or a session whose login predates custody): FAIL LOUD.
                _log.warning("Workspace %s is encrypted but no master key is in memory; refusing content sync", workspace_id)
                return None
            # No wrapped key and no master key to ensure one: a pre-E2EE
            # legacy workspace — nothing here can key it; the migrate-e2ee
            # script is the remediation.
            _log.warning(
                "Workspace %s has no key record and no master key to ensure one; refusing content sync "
                "(run the migrate-e2ee script to key it)",
                workspace_id,
            )
            return None
        if wrapped is None:
            try:
                wrapped = client.store_workspace_key(workspace_id, wrap_workspace_key(master_key, generate_workspace_key()))
            except ApiError as exc:
                _log.warning("Workspace key store failed for %s (%s); content sync refused", workspace_id, exc.detail)
                return None
        try:
            keyring = self._resolve_workspace_keyring(client, workspace_id)
            if keyring is not None:
                return keyring
            return WorkspaceKeyCrypto(unwrap_workspace_key(master_key, wrapped))
        except ValueError as exc:
            # The wrapped record does not open under this account's current
            # master key (wrapped under a former password): we KNOW the
            # workspace is keyed and have no usable key — fail loud, never
            # silent plaintext sync.
            _log.warning("Workspace key unwrap failed for %s (%s); refusing content sync", workspace_id, exc)
            return None

    def _on_workspace_opened(self, workspace_id: str, proceed: bool, restored: bool) -> None:
        locked = not proceed
        if locked != self._workspace_locked:
            self._workspace_locked = locked
            self._locked_banner.set_revealed(locked)
        if locked:
            _log.warning("Workspace %s is encrypted and locked; content sync refused", workspace_id)
            return
        self._sync_offline = False
        self._refresh_sidebar()
        self._open_pending_deep_node()
        self._drain_recordings()
        if restored:
            self.show_toast("Restored the latest workspace snapshot")

    # ------------------------------------------------------------------ sync

    def _start_interval_sync(self) -> None:
        if self._sync_source_id:
            GLib.source_remove(self._sync_source_id)
        self._sync_source_id = GLib.timeout_add_seconds(SYNC_INTERVAL_SECONDS, self._on_interval_sync)

    def _on_shared_space_tick(self) -> bool:
        runtime = self._shared_space_runtime
        if runtime is not None:
            run_in_worker(runtime.flush, on_error=self._on_sync_error)
        return True

    def _on_interval_sync(self) -> bool:
        engine = self._engine
        if engine is not None and not self._workspace_locked:
            run_in_worker(engine.sync, on_done=lambda _result: self._on_sync_ok(), on_error=self._on_sync_error)
        return True  # keep the GLib timeout source alive (GLib.SOURCE_CONTINUE)

    def _on_sync_ok(self) -> None:
        """A sync round succeeded: clear the offline flag and refresh."""
        self._sync_offline = False
        tasks_hub = getattr(self, "_tasks_hub", None)
        if tasks_hub is not None:
            tasks_hub.set_offline(False)
        self._refresh_sidebar()

    def _on_page_add_block(self) -> None:
        self._editor.add_block()

    def _on_editor_caret(self, node_id: str | None, anchor: int | None, head: int | None, typing: bool) -> None:
        if self._engine is not None:
            self._engine.send_presence(
                node_id=node_id,
                anchor=anchor,
                head=head,
                typing=typing,
                device_id=config_store.ensure_device_id(),
            )

    def _on_presence(self, presence: RemotePresence) -> None:
        GLib.idle_add(self._apply_presence, presence)

    def _apply_presence(self, presence: RemotePresence) -> bool:
        key = (presence.actor_id, presence.device_id)
        if presence.left:
            self._presence.pop(key, None)
        else:
            self._presence[key] = presence
        self._refresh_presence_label()
        return False

    def _refresh_presence_label(self) -> None:
        peers = [presence for presence in self._presence.values() if presence.node_id == self._current_node_id]
        if not peers:
            self._presence_label.set_visible(False)
            return
        labels = []
        for peer in peers:
            name = peer.display_name or peer.actor_id[:8]
            if peer.typing:
                name += " typing"
            if peer.anchor is not None:
                name += f" · {peer.anchor}"
            labels.append(name)
        self._presence_label.set_text(" · ".join(labels))
        self._presence_label.set_visible(True)

    def _on_editor_structure_changed(self, node_id: str, focus_id: str) -> None:
        self._refresh_sidebar()
        self._show_node(node_id)
        self._edit_toggle.set_active(True)
        self._editor.focus_node(focus_id)
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._on_sync_ok(), on_error=self._on_sync_error)

    def _on_editor_autosaved(self, node_id: str) -> None:
        self._refresh_sidebar()
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._on_sync_ok(), on_error=self._on_sync_error)

    def _on_editor_saved(self, node_id: str) -> None:
        # The editor already applied the envelope to the local mirror before
        # this callback, so the toggle-off refresh below renders fresh content;
        # the sync round only needs to push the outbox and pick up the echo.
        self.show_toast("Saved — syncing…")
        self._edit_toggle.set_active(False)
        engine = self._engine
        if engine is not None:
            run_in_worker(
                engine.sync, on_done=lambda _result: self._after_save_sync(node_id), on_error=self._on_sync_error
            )
        else:
            self._show_node(node_id)

    def _after_save_sync(self, node_id: str) -> None:
        self._refresh_sidebar()
        self._show_node(node_id)

    def _on_sync_error(self, exc: Exception) -> None:
        if isinstance(exc, AuthenticationError):
            self._show_login("Session expired — please sign in again")
        elif isinstance(exc, ApiError):
            # A failed round marks the hubs' offline banner; reads keep
            # answering from the local mirror.
            self._sync_offline = True
            tasks_hub = getattr(self, "_tasks_hub", None)
            if tasks_hub is not None:
                tasks_hub.set_offline(True)
            self.show_toast(exc.detail)
        else:
            self.show_toast(str(exc))

    # -------------------------------------------------------- command palette

    def _open_palette(self) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        commands = [
            PaletteCommand("new-page", "New page", "create add"),
            PaletteCommand("quick-add", "Quick add", "capture inbox"),
            PaletteCommand("new-whiteboard", "New whiteboard", "create canvas"),
            PaletteCommand("new-class", "New class", "create schema"),
            PaletteCommand("new-source", "New source", "create research"),
            PaletteCommand("new-contact", "New contact", "create person"),
            PaletteCommand("new-task", "New task", "capture todo"),
            PaletteCommand("new-query", "New saved query", "collection create"),
            PaletteCommand("search", "Search pages and content", "find query"),
            PaletteCommand("today", "Today", "daily journal"),
            PaletteCommand("journal", "Journal", "days"),
            PaletteCommand("calendar", "Calendar", "month"),
            PaletteCommand("pages", "Pages", "hub"),
            PaletteCommand("whiteboards", "Whiteboards", "canvas hub"),
            PaletteCommand("classes", "Classes", "hub"),
            PaletteCommand("collections", "Collections", "saved queries"),
            PaletteCommand("sources", "Sources", "library"),
            PaletteCommand("contacts", "Contacts", "people"),
            PaletteCommand("assets", "Assets", "files"),
            PaletteCommand("readLater", "Read later", "web sources"),
            PaletteCommand("tasks", "Tasks", "todo"),
            PaletteCommand("graph", "Graph", "links"),
            PaletteCommand("operations", "Workspace operations", "settings trash sync"),
            PaletteCommand("account", "Account and security", "profile password recovery api keys"),
            PaletteCommand("sharing", "Sharing and shared spaces", "members publish"),
            PaletteCommand("sync", "Sync now", "relay outbox"),
            PaletteCommand("toggle-edit", "Toggle edit mode", "view editor"),
            PaletteCommand("outline", "Outline view", "outliner"),
            PaletteCommand("prose", "Prose view", "flat"),
            PaletteCommand("cards", "Cards view", "frames"),
            PaletteCommand("table", "Table view", "grid"),
            PaletteCommand("condensed", "Toggle condensed", "excerpts stretchtext"),
            PaletteCommand("undo", "Undo", "history"),
            PaletteCommand("redo", "Redo", "history"),
            PaletteCommand("attach", "Attach file", "asset upload"),
            PaletteCommand("record", "Record voice", "audio microphone"),
            PaletteCommand("open-floating", "Open current node in floating window", "pin side by side"),
            PaletteCommand("copy-link", "Copy current node deep link", "url share"),
            PaletteCommand("open-link", "Open deep link", "url navigate"),
            PaletteCommand("theme", "Toggle light/dark theme", "appearance"),
            PaletteCommand("sign-out", "Sign out", "account logout"),
        ]
        nodes = [PaletteNode(row.id, self._node_title(row)) for row in store.nodes(self._workspace_id)]
        CommandPaletteDialog(commands=commands, nodes=nodes, on_command=self._on_palette_command, on_node=self._open_node).present(self)

    def _on_palette_command(self, command_id: str) -> None:
        hubs = {
            "today": lambda: self._on_hub_selected("today"),
            "journal": lambda: self._on_hub_selected("journal"),
            "calendar": lambda: self._on_hub_selected("calendar"),
            "pages": lambda: self._on_hub_selected("pages"),
            "whiteboards": lambda: self._on_hub_selected("whiteboards"),
            "classes": lambda: self._on_hub_selected("classes"),
            "collections": lambda: self._on_hub_selected("collections"),
            "sources": lambda: self._on_hub_selected("sources"),
            "contacts": lambda: self._on_hub_selected("contacts"),
            "assets": lambda: self._on_hub_selected("assets"),
            "readLater": lambda: self._on_hub_selected("readLater"),
            "tasks": self._show_tasks_hub,
            "graph": self._show_graph,
            "operations": self._show_operations,
            "account": self._show_account,
        }
        if command_id in hubs:
            hubs[command_id]()
            return
        actions = {
            "new-page": self._on_create_page,
            "quick-add": self._on_quick_capture,
            "new-whiteboard": self._on_create_whiteboard,
            "new-class": self._on_create_class,
            "new-source": self._on_create_source,
            "new-contact": self._on_create_contact,
            "new-task": self._on_task_capture,
            "new-query": self._on_create_query,
            "sharing": self._on_sharing_clicked,
            "sync": self._on_sync_now,
            "attach": self._on_attach_clicked,
            "record": self._on_record_clicked,
            "open-floating": self._open_current_floating,
            "copy-link": self._copy_current_deep_link,
            "open-link": self._prompt_deep_link,
            "sign-out": self._show_login,
            "search": lambda: self._search_entry.grab_focus(),
            "toggle-edit": lambda: self._edit_toggle.set_active(not self._edit_toggle.get_active()),
            "outline": lambda: self._editor.set_view_mode("outline"),
            "prose": lambda: self._editor.set_view_mode("prose"),
            "cards": lambda: self._editor.set_view_mode("cards"),
            "table": lambda: self._editor.set_view_mode("table"),
            "condensed": self._editor.toggle_condensed,
            "undo": self._undo_shared,
            "redo": self._redo_shared,
            "theme": self._toggle_theme,
        }
        if command_id in actions:
            actions[command_id]()

    def _toggle_theme(self) -> None:
        manager = Adw.StyleManager.get_default()
        manager.set_color_scheme(Adw.ColorScheme.FORCE_LIGHT if manager.get_dark() else Adw.ColorScheme.FORCE_DARK)

    def _open_current_floating(self) -> None:
        if self._current_node_id is not None:
            self._open_floating_node(self._current_node_id)

    def _open_floating_node(self, node_id: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        existing = self._floating_windows.get(node_id)
        if existing is not None:
            existing.present()
            return
        try:
            window = FloatingNodeWindow(
                parent=self,
                store=store,
                workspace_id=self._workspace_id,
                node_id=node_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                clock=self._clock,
                resolve_name=self._resolve_name,
                on_open_main=self._open_node,
                on_sync=self._on_floating_sync,
            )
        except ValueError as exc:
            self.show_toast(str(exc))
            return
        self._floating_windows[node_id] = window
        window.connect("close-request", self._on_floating_closed)
        window.present()

    def _on_floating_closed(self, window: FloatingNodeWindow) -> bool:
        self._floating_windows.pop(window.node_id, None)
        return False

    def _on_floating_sync(self, _node_id: str) -> None:
        self._refresh_sidebar()
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._on_sync_ok(), on_error=self._on_sync_error)

    def _copy_current_deep_link(self) -> None:
        if self._workspace_id is None or self._current_node_id is None:
            return
        display = Gdk.Display.get_default()
        if display is not None:
            display.get_clipboard().set(deep_link_uri(self._workspace_id, self._current_node_id))
            self.show_toast("Deep link copied")

    def _prompt_deep_link(self) -> None:
        dialog = Adw.Dialog(title="Open deep link", content_width=460)
        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=18, margin_bottom=18, margin_start=24, margin_end=24)
        entry = Gtk.Entry(placeholder_text="notees://workspace/…/node/…", activates_default=True)
        open_button = Gtk.Button(label="Open link", css_classes=["suggested-action"])
        body.append(entry)
        body.append(open_button)
        dialog.set_child(body)

        def open(*_args: object) -> None:
            uri = entry.get_text()
            dialog.close()
            self.open_deep_link(uri)

        entry.connect("activate", open)
        open_button.connect("clicked", open)
        dialog.present(self)

    def open_deep_link(self, uri: str) -> None:
        """Open a validated native deep link after its workspace is available."""
        target = parse_deep_link(uri)
        if target is None:
            self.show_toast("Invalid Notees deep link")
            return
        self._pending_deep_node = target.node_id
        if target.workspace_id is not None and target.workspace_id != self._workspace_id:
            self._on_workspace_selected(target.workspace_id)
            return
        self._open_pending_deep_node()

    def _open_pending_deep_node(self) -> None:
        node_id = self._pending_deep_node
        if node_id is None:
            return
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        if store.node(self._workspace_id, node_id) is not None:
            self._pending_deep_node = None
            self._open_node(node_id)
            return
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._open_pending_deep_node(), on_error=self._on_sync_error)

    # ----------------------------------------------------------------- search

    #: Cap on the results list (a search box surface, not a query grid).
    SEARCH_RESULT_LIMIT = 50

    def _on_search_changed(self, entry: Gtk.SearchEntry) -> None:
        """Re-run the global search on every keystroke. Query-language input
        (``looks_like_query_language `` — field prefixes, AND/OR/NOT, quoted
        phrases) parses through the DSL with names resolved against the
        mirror; anything else stays the plain ``content contains <text> ``
        path (the store read is lock-guarded and local — the same posture as
        the sidebar refresh)."""
        text = entry.get_text()
        if not text.strip() or self._workspace_id is None:
            self._search_popover.popdown()
            return
        store = self._require_store()
        if store is None:
            return
        try:
            if looks_like_query_language(text):
                result = store.run_query_language(self._workspace_id, text)
            else:
                result = store.run_query_ast(self._workspace_id, search_wire(text))
        except QueryLanguageError as exc:
            # A DSL syntax/resolution error is user input — surface the
            # parser's message (unknown field/class/node) instead of results.
            self.show_toast(str(exc))
            return
        except ValueError:
            # The builder only emits the canonical shape; a failure here is
            # a programming error, not user input — surface it like a sync
            # error rather than crashing the keystroke.
            self.show_toast("Search failed")
            return
        self._search_results = []
        while child := self._search_results_box.get_first_child():
            self._search_results_box.remove(child)
        for row in result.rows[: self.SEARCH_RESULT_LIMIT]:
            node_id = str(row["id"])
            self._search_results.append(node_id)
            title = str(row["content_plain"] or "").strip() or node_id
            label = Gtk.Label(
                label=title,
                xalign=0,
                ellipsize=Pango.EllipsizeMode.END,
                margin_top=4,
                margin_bottom=4,
                margin_start=8,
                margin_end=8,
            )
            self._search_results_box.append(Gtk.ListBoxRow(child=label))
        if self._search_results:
            self._search_popover.popup()
        else:
            self._search_popover.popdown()

    def _on_search_activate(self, _entry: Gtk.SearchEntry) -> None:
        """Enter opens the first hit (the web search surface's convention)."""
        if self._search_results:
            self._open_search_result(self._search_results[0])

    def _on_search_stop(self, entry: Gtk.SearchEntry) -> None:
        """Escape dismisses the popover and clears the entry."""
        self._search_popover.popdown()
        entry.set_text("")

    def _on_search_result_activated(self, _box: Gtk.ListBox, row: Gtk.ListBoxRow) -> None:
        index = row.get_index()
        if 0 <= index < len(self._search_results):
            self._open_search_result(self._search_results[index])

    def _open_search_result(self, node_id: str) -> None:
        self._search_popover.popdown()
        self._open_node(node_id)

    # ----------------------------------------------------------------- nodes

    def _refresh_sidebar(self) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        self._refreshing_sidebar = True
        try:
            self._sidebar.set_nodes(
                store.nodes(self._workspace_id),
                extends=store.class_extends_edges(),
                positions=store.child_positions(self._workspace_id),
            )
        finally:
            self._refreshing_sidebar = False
        if self._current_node_id is None:
            selected_node_id = self._sidebar.selected_node()
            if selected_node_id is not None:
                self._open_node(selected_node_id)
        self._refresh_hub()
        self._refresh_tasks_hub()

    def _show_node(self, node_id: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        row = store.node(self._workspace_id, node_id)
        if row is None:
            return
        self._sidebar.unselect_cards()
        self._sidebar.unselect_graph()
        self._sidebar.unselect_tasks()
        self._current_node_id = node_id
        self._refresh_presence_label()
        if not self._edit_toggle.get_active():
            self._content_stack.set_visible_child_name("view")
        title = self._node_title(row)
        self.set_title(f"{title} — Notees")
        self._edit_toggle.set_visible(True)
        self._attach_button.set_visible(True)
        self._record_button.set_visible(True)
        self._context_toggle.set_visible(True)
        self._favorite_button.set_visible(True)
        self._updating_favorite = True
        self._favorite_button.set_active(node_id in self._favorites)
        self._updating_favorite = False
        self._refresh_context_panel(row)
        content = parse_content_ast(row.content)
        if system_class_uuid("whiteboard") in row.class_ids and not any(
            isinstance(token, dict) and token.get("type") == "whiteboard" for token in content
        ):
            envelope = content_update_envelope(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                content_ast=[*content, {"type": "whiteboard", "layout": {"cards": {}, "shapes": [], "strokes": []}}],
                clock=self._clock,
            )
            self._commit_metadata_envelopes([envelope], node_id, "Whiteboard ready — syncing…")
            return
        outline = [] if system_class_uuid("whiteboard") in row.class_ids else embedded_outline(
            lambda parent_id: store.children(self._workspace_id or "", parent_id), node_id
        )
        standalone_children = [
            child
            for child in store.children(self._workspace_id, node_id)
            if not child.is_embedded and system_class_uuid("comment") not in child.class_ids
        ]
        self._page_view.show_page(
            title,
            ast_to_view(row.content, resolve_name=self._resolve_name, self_node_id=node_id),
            aliases=self._alias_entries(row),
            aliased_main=self._aliased_main_entry(row),
            repoint_candidates=self._repoint_candidates(node_id) if row.aliased_node_id is not None else (),
            tags_row=self._tags_row(row),
            on_open_node=self._open_node,
            on_repoint=partial(self._on_alias_repoint, node_id),
            on_edit_query=self._on_query_edit,
            on_edit_embed=self._on_embed_view,
            whiteboard_callbacks=self._whiteboard_callbacks,
            store=store,
            workspace_id=self._workspace_id,
            asset_context=self._asset_context,
            outline=outline,
            standalone_children=standalone_children,
            on_add_block=self._on_page_add_block,
            show_root_content=system_class_uuid("whiteboard") in row.class_ids or has_root_block_token(content),
            resolve_name=self._resolve_name,
        )
        self._editor.open_node(node_id, ast_to_plaintext(row.content), root_row=row, outline=outline)

    def _on_embed_view(self, host_id: str, token_index: int, view: str | None) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        row = store.node(self._workspace_id, host_id)
        if row is None:
            return
        content = parse_content_ast(row.content)
        if not 0 <= token_index < len(content) or not isinstance(content[token_index], dict) or content[token_index].get("type") != "embed_ref":
            self.show_toast("The embedded token changed; reopen the page before changing its view")
            return
        token = dict(content[token_index])
        if view is None:
            token.pop("view", None)
        else:
            token["view"] = view
        content[token_index] = token
        envelope = content_update_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=host_id,
            content_ast=content,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], host_id, "Embed view updated — syncing…")

    def _on_whiteboard_layout(self, host_id: str, token_index: int, layout: dict) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        row = store.node(self._workspace_id, host_id)
        if row is None:
            return
        content = with_whiteboard_layout(parse_content_ast(row.content), token_index, layout)
        envelope = content_update_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=host_id,
            content_ast=content,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], host_id, "Whiteboard updated — syncing…", preserve_node_view=True)

    def _on_whiteboard_create_card(self, host_id: str, text: str, geometry: dict, color: str | None) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        row = store.node(self._workspace_id, host_id)
        if row is None:
            return
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID
        device_id = config_store.ensure_device_id()
        created = create_envelope(
            workspace_id=self._workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            parent_id=host_id,
            content_ast=[{"type": "text", "text": text}],
            clock=self._clock,
        )
        card_id = str(created.payload["objectId"])
        content = parse_content_ast(row.content)
        token_index = next((index for index, token in enumerate(content) if isinstance(token, dict) and token.get("type") == "whiteboard"), -1)
        if token_index < 0:
            self.show_toast("Whiteboard token is unavailable")
            return
        layout = layout_from_content_ast(content, token_index)
        layout["cards"][card_id] = geometry
        content = with_whiteboard_layout(content, token_index, layout)
        envelopes = [created]
        if color is not None:
            envelopes.append(
                object_update_fields_envelope(
                    workspace_id=self._workspace_id,
                    actor_id=actor_id,
                    device_id=device_id,
                    node_id=card_id,
                    fields={"color": color},
                    clock=self._clock,
                )
            )
        envelopes.append(
            content_update_envelope(
                workspace_id=self._workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=host_id,
                content_ast=content,
                clock=self._clock,
            )
        )
        self._commit_metadata_envelopes(envelopes, host_id, "Card added — syncing…", preserve_node_view=True)

    def _on_whiteboard_delete_card(self, node_id: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID
        device_id = config_store.ensure_device_id()
        envelopes = [
            object_delete_envelope(
                store=store,
                workspace_id=self._workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                object_id=node_id,
                clock=self._clock,
                permanent=False,
            )
        ]
        host_id = self._current_node_id or node_id
        host = store.node(self._workspace_id, host_id)
        if host is not None and (content := without_whiteboard_card(parse_content_ast(host.content), node_id)) is not None:
            envelopes.append(
                content_update_envelope(
                    workspace_id=self._workspace_id,
                    actor_id=actor_id,
                    device_id=device_id,
                    node_id=host_id,
                    content_ast=content,
                    clock=self._clock,
                )
            )
        self._commit_metadata_envelopes(envelopes, host_id, "Card deleted — syncing…", preserve_node_view=True)

    def _on_whiteboard_card_color(self, node_id: str, color: str | None) -> None:
        if self._workspace_id is None:
            return
        envelope = object_update_fields_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            fields={"color": color},
            clock=self._clock,
        )
        self._commit_metadata_envelopes(
            [envelope], self._current_node_id or node_id, "Card color updated — syncing…", preserve_node_view=True
        )

    def _on_whiteboard_card_content(self, node_id: str, content_ast: list) -> None:
        if self._workspace_id is None:
            return
        envelope = content_update_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            content_ast=content_ast,
            clock=self._clock,
        )
        self._commit_metadata_envelopes(
            [envelope], self._current_node_id or node_id, "Card text updated — syncing…", preserve_node_view=True
        )

    # ------------------------------------------------------------- query builder

    def _builder_facts(self, store: LocalStore, workspace_id: str) -> BuilderFacts:
        """The builder's property register: the mirror's active property
        schemas (the ``useBuilderFacts `` read — bound-property names/types/
        options for the operator + value columns)."""
        return BuilderFacts(
            bound_properties=tuple(
                BoundProperty(id=schema.id, name=schema.name, type=schema.type, options=schema.options)
                for schema in store.property_schema_summaries(workspace_id)
            )
        )

    def _preview_query_ast(self, store: LocalStore, workspace_id: str, raw_ast: object, self_node_id: str | None) -> str:
        return query_preview_text(
            raw_ast,
            run_query=lambda raw: store.run_query_ast(workspace_id, raw, self_node_id=self_node_id),
            run_aggregate=lambda raw: store.run_aggregate_ast(workspace_id, raw, self_node_id=self_node_id),
            title_for=lambda node_id: self._query_result_title(store, workspace_id, node_id),
        )

    def _query_result_title(self, store: LocalStore, workspace_id: str, node_id: str) -> str:
        row = store.node(workspace_id, node_id)
        return self._node_title(row) if row is not None else node_id

    def _query_pick_candidates(self, store: LocalStore, workspace_id: str, family: str) -> list[tuple[str, str]]:
        """The Manual-mode picker source per member family (label-sorted):
        classes for the class family, pages for tags (a tag IS a page —
        the tag picker's filter), every non-class node for the rest."""
        rows = store.nodes(workspace_id)
        by_id = {row.id: row for row in rows}
        extends = store.class_extends_edges()
        if family == "class":
            candidates = [row for row in rows if row.is_class]
        elif family == "tags":
            candidates = [row for row in rows if renders_with_document_chrome(row, by_id, extends)]
        else:
            candidates = [row for row in rows if not row.is_class]
        entries = [(row.id, self._node_title(row)) for row in candidates]
        entries.sort(key=lambda entry: (entry[1].casefold(), entry[0]))
        return entries

    def _on_query_edit(self, node_id: str | None, token_index: int, raw_ast: object) -> None:
        """The section builder's edit seam: open the condition builder over
        this token. A ``None `` hosting id means the render carried no host —
        nothing to write back, so the builder stays closed (the section only
        offers the affordance with the store-bound render, where the host
        always rides the view record)."""
        store = self._require_store()
        if store is None or self._workspace_id is None or node_id is None:
            return
        dialog = QueryBuilderDialog(
            raw_ast=raw_ast,
            facts=self._builder_facts(store, self._workspace_id),
            self_node_id=node_id,
            pick_candidates=lambda family: self._query_pick_candidates(store, self._workspace_id or "", family),
            on_apply=lambda wire: self._on_query_ast_commit(node_id, token_index, wire),
            preview=lambda raw: self._preview_query_ast(store, self._workspace_id or "", raw, node_id),
        )
        dialog.present(self)

    def _on_query_ast_commit(self, node_id: str | None, token_index: int, wire_ast: dict[str, Any]) -> None:
        """The builder's commit: splice the token's new AST into the node's
        content and write through the normal content-update op path — the
        same seam the editor's save uses (enqueue + optimistic mirror apply;
        op-id dedupe makes the server echo harmless)."""
        store = self._require_store()
        if store is None or self._workspace_id is None or node_id is None:
            return
        row = store.node(self._workspace_id, node_id)
        if row is None:
            return
        try:
            next_content = update_query_token_ast(row.content, token_index, wire_ast)
            envelope = content_update_envelope(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                content_ast=next_content,
                clock=self._clock,
            )
            before = self._history_snapshots([envelope])
            store.enqueue(envelope)
            store.apply_remote(envelope)
            self._record_history([envelope], before, "query")
        except (IndexError, ValueError) as exc:
            # The token index drifted under the builder (the page re-rendered
            # mid-edit) — the write never lands half-applied.
            self.show_toast(str(exc))
            return
        self.show_toast("Query updated — syncing…")
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _r: self._after_query_write(node_id), on_error=self._on_sync_error)
        else:
            self._show_node(node_id)

    def _after_query_write(self, node_id: str) -> None:
        self._refresh_sidebar()
        self._show_node(node_id)

    def _tags_row(self, row: NodeRow) -> Gtk.Widget:
        """The window-built Tags row for ``row ``: pill records alphabetical
        by tag title with effective colors, candidate pages for the add
        picker (label-sorted), both from the pure
        :mod:`notees_gtk.ui.tag_ops` filters over the live rows."""
        store = self._require_store()
        assert store is not None and self._workspace_id is not None
        rows = store.nodes(self._workspace_id)
        by_id = {node_row.id: node_row for node_row in rows}
        extends = store.class_extends_edges()
        candidates = [
            (candidate.id, self._node_title(candidate))
            for candidate in tag_assign_candidates(rows, row.id, by_id, extends)
        ]
        candidates.sort(key=lambda entry: (entry[1].lower(), entry[0]))
        return build_tags_row(
            pills=tag_pills(row.tag_ids, by_id, extends, self._node_title),
            candidates=candidates,
            colors=content_colors(dark=Adw.StyleManager.get_default().get_dark()),
            on_open_tag=self._open_node,
            on_assign=partial(self._on_tag_assign, row.id),
            on_unassign=partial(self._on_tag_unassign, row.id),
        )

    def _alias_entries(self, row: NodeRow) -> list[tuple[str, str]]:
        """(id, label) for every live node whose alias-terminal is this one
        (the store's reverse read, chains included)."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return []
        entries: list[tuple[str, str]] = []
        for alias_id in store.alias_nodes_of(self._workspace_id, row.id):
            alias_row = store.node(self._workspace_id, alias_id)
            if alias_row is not None:
                entries.append((alias_id, self._node_title(alias_row)))
        return entries

    def _aliased_main_entry(self, row: NodeRow) -> tuple[str, str] | None:
        """(id, label) of the alias's main, or ``None `` for an ordinary node."""
        if row.aliased_node_id is None:
            return None
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return None
        main_row = store.node(self._workspace_id, row.aliased_node_id)
        label = self._node_title(main_row) if main_row is not None else row.aliased_node_id
        return (row.aliased_node_id, label)

    def _repoint_candidates(self, node_id: str) -> list[tuple[str, str]]:
        """The Change picker's (id, label) rows: every live node that may
        receive this alias's field (the pure filter), label-sorted."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return []
        entries = [(r.id, self._node_title(r)) for r in alias_repoint_candidates(store.nodes(self._workspace_id), node_id)]
        entries.sort(key=lambda entry: (entry[1].lower(), entry[0]))
        return entries

    def _open_node(self, node_id: str, *, record_history: bool = True) -> None:
        """Navigate to ``node_id `` — the alias chrome's Open/Navigate seam.

        Selects the node in the sidebar (expanding ancestors as needed; the
        selection signal drives the show) and shows it here too, which covers
        the already-selected case where no selection signal fires.
        """
        if self._refreshing_sidebar:
            return
        self._sidebar.select_node(node_id)
        self._show_node(node_id)
        if self._current_node_id != node_id:
            return
        if record_history:
            self._history.visit(node_id)
            self._update_history_buttons()
        self._favorites, self._recents = recently_opened(self._favorites, self._recents, node_id)
        config_store.save_recents(self._recents)
        client = self._client
        if client is not None and self._prefs_loaded:
            run_in_worker(
                partial(client.patch_prefs, recents=self._recents),
                on_done=self._on_prefs_loaded,
                on_error=self._on_prefs_unreachable,
            )

    def _on_alias_repoint(self, node_id: str, target_id: str | None) -> None:
        """Write the alias's OWN ``aliasedNodeId `` (re-point or present-null
        clear) through ``object.update ``, then push the outbox."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelope = alias_update_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            target_id=target_id,
            clock=self._clock,
        )
        before = self._history_snapshots([envelope])
        try:
            store.enqueue(envelope)
            # Optimistic mirror apply, the editor-save precedent: the
            # toggle-free view refresh after the sync already renders the new
            # target; op-id dedupe makes the server echo harmless.
            store.apply_remote(envelope)
            self._record_history([envelope], before, "alias")
        except CycleError as exc:
            self.show_toast(str(exc))
            return
        self.show_toast("Alias updated — syncing…")
        engine = self._engine
        if engine is not None:
            run_in_worker(
                engine.sync, on_done=lambda _result: self._after_alias_write(node_id), on_error=self._on_sync_error
            )
        else:
            self._show_node(node_id)

    def _after_alias_write(self, node_id: str) -> None:
        self._refresh_sidebar()
        self._show_node(node_id)

    # ------------------------------------------------------------------ tags

    def _on_tag_assign(self, node_id: str, tag_id: str) -> None:
        """Assign a page as a tag: the OR-Set add carrier (a re-issued
        ``object.create `` over the node's own id), built from the row the
        pure helper reads."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        row = store.node(self._workspace_id, node_id)
        if row is None:
            return
        envelope = tag_assign_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node=row,
            tag_id=tag_id,
            clock=self._clock,
        )
        self._enqueue_tag_write(node_id, envelope, "Tag assigned")

    def _on_tag_unassign(self, node_id: str, tag_id: str) -> None:
        """Remove a tag: the ``tag.unassign `` OR-Set tombstone."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelope = tag_unassign_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            tag_id=tag_id,
            clock=self._clock,
        )
        self._enqueue_tag_write(node_id, envelope, "Tag removed")

    def _enqueue_tag_write(self, node_id: str, envelope: RelayEnvelope, message: str) -> None:
        """The tag-write outbox seam — exactly the alias write's flow:
        enqueue, optimistically apply to the local mirror (the toggle-free
        refresh after the sync already renders the new membership; op-id
        dedupe makes the server echo harmless), then push the outbox on a
        worker thread. The applier's structural guards (the date-chain lock
        a tag carrier could trip on a fresh replica) fail loud to a toast.
        """
        store = self._require_store()
        if store is None:
            return
        before = self._history_snapshots([envelope])
        store.enqueue(envelope)
        try:
            store.apply_remote(envelope)
            self._record_history([envelope], before, "tags")
        except (CycleError, MoveGuardError) as exc:
            self.show_toast(str(exc))
            return
        self.show_toast(f"{message} — syncing…")
        engine = self._engine
        if engine is not None:
            run_in_worker(
                engine.sync, on_done=lambda _result: self._after_alias_write(node_id), on_error=self._on_sync_error
            )
        else:
            self._show_node(node_id)

    def _node_title(self, row: NodeRow) -> str:
        store = self._store
        if store is None:
            return node_display_name(row)
        return templated_title_of(row, store, self._resolve_name) or node_display_name(row)

    def _resolve_name(self, target_id: str) -> str | None:
        """Store-backed node-link resolution through the templated title seam."""
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return None
        row: NodeRow | None = store.node(self._workspace_id, target_id)
        if row is None or not row.content:
            return None
        return self._node_title(row)

    # ------------------------------------------------------------------ edit

    def _sync_responsive_layout(self) -> bool:
        width = self._navigation_split.get_width()
        layout = responsive_layout(width)
        if layout.compact_navigation != self._compact_navigation:
            self._compact_navigation = layout.compact_navigation
            self._navigation_split.set_collapsed(layout.compact_navigation)
            self._sidebar_page.set_visible(not layout.compact_navigation)
            if layout.compact_navigation:
                self._navigation_split.set_show_content(True)
            self._page_view.reset_scroll()
            self._editor.reset_scroll()
        if layout.compact_context != self._compact_context:
            self._compact_context = layout.compact_context
            self._context_split.set_collapsed(layout.compact_context)
            if layout.compact_context:
                self._context_split.set_show_sidebar(False)
        node_chrome = self._content_stack.get_visible_child_name() in {"view", "edit"}
        self._record_button.set_visible(node_chrome and not layout.compact_chrome)
        self._attach_button.set_visible(node_chrome and not layout.compact_chrome)
        self._favorite_button.set_visible(node_chrome and not layout.compact_chrome)
        self._sharing_button.set_visible(not layout.compact_chrome)
        self._settings_button.set_visible(not layout.compact_chrome)
        self._back_button.set_visible(not layout.narrow_chrome)
        self._forward_button.set_visible(not layout.narrow_chrome)
        self._content_bar.set_decoration_layout(":close" if layout.narrow_chrome else None)
        self._edit_icon.set_visible(layout.compact_chrome)
        self._edit_label.set_visible(not layout.compact_chrome)
        self._context_icon.set_visible(layout.compact_chrome)
        self._context_label.set_visible(not layout.compact_chrome)
        return True

    def _on_sidebar_toggle(self, *_args: object) -> None:
        split = self._navigation_split
        if not split.get_collapsed():
            split.set_collapsed(True)
            split.set_show_content(False)
            return
        split.set_show_content(not split.get_show_content())

    # -------------------------------------------------------- account security

    def _show_account(self) -> None:
        client = self._require_client()
        if client is None:
            return
        self._show_hub_chrome("Account and security")
        self._content_stack.set_visible_child_name("account")
        run_in_worker(client.fetch_me, on_done=self._account_view.show_profile, on_error=self._on_sync_error)
        self._load_recovery_codes()
        self._load_api_keys()

    def _load_recovery_codes(self) -> None:
        client = self._require_client()
        if client is not None:
            run_in_worker(client.list_recovery_codes, on_done=self._account_view.show_recovery, on_error=self._on_sync_error)

    def _load_api_keys(self) -> None:
        client = self._require_client()
        if client is not None:
            run_in_worker(client.list_api_keys, on_done=self._account_view.show_api_keys, on_error=self._on_sync_error)

    def _on_profile_save(self, fields: dict[str, Any]) -> None:
        client = self._require_client()
        if client is None:
            return
        def done(user: dict[str, Any]) -> None:
            self._account_view.show_profile(user)
            self.show_toast("Profile updated")

        run_in_worker(lambda: client.update_profile(fields), on_done=done, on_error=self._on_sync_error)

    def _on_password_change(self, _current: str, _new: str) -> None:
        client = self._require_client()
        current, new, confirmation = self._account_view.password_values()
        if client is None or self._master_key is None:
            self.show_toast("Unlock the workspace before changing the password")
            return
        if new != confirmation:
            self.show_toast("New passwords do not match")
            return
        if len(new) < 8:
            self.show_toast("New password must be at least 8 characters")
            return
        record = create_kdf_record(self._master_key, new).to_dict()
        run_in_worker(
            lambda: client.change_password(current, new, record),
            on_done=lambda _result: self.show_toast("Password changed — other devices will use it at next unlock"),
            on_error=self._on_sync_error,
        )

    def _on_generate_recovery(self) -> None:
        client = self._require_client()
        if client is None or self._master_key is None:
            self.show_toast("Unlock the workspace before generating recovery codes")
            return
        generated = build_recovery_records(self._master_key)
        records = [record for _code, record in generated]
        def done(_count: int) -> None:
            self._account_view.show_once("Recovery codes — shown once", "\n".join(code for code, _record in generated))
            self._load_recovery_codes()

        run_in_worker(lambda: client.install_recovery_codes(records), on_done=done, on_error=self._on_sync_error)

    def _on_create_api_key(self, name: str) -> None:
        client = self._require_client()
        if client is None or self._master_key is None:
            self.show_toast("Unlock the workspace before creating an API key")
            return
        if not name:
            self.show_toast("Enter a key name")
            return

        def work() -> dict[str, Any]:
            created = client.create_api_key(name)
            custody = machine_key_custody(self._master_key or b"", created["token"])
            client.install_api_key_custody(str(created["apiKey"]["id"]), custody)
            return created

        def done(created: dict[str, Any]) -> None:
            self._account_view.show_once("API key — shown once", created["token"])
            self._load_api_keys()

        run_in_worker(work, on_done=done, on_error=self._on_sync_error)

    def _on_revoke_api_key(self, key_id: str) -> None:
        client = self._require_client()
        if client is not None:
            run_in_worker(lambda: client.revoke_api_key(key_id), on_done=lambda _result: self._load_api_keys(), on_error=self._on_sync_error)

    def _show_operations(self, *_args: object) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        self._show_hub_chrome("Workspace settings")
        self._operations_view.show_features(store.feature_states(self._workspace_id))
        names = {row.id: self._node_title(row) for row in store.nodes(self._workspace_id, include_inactive=True)}
        self._operations_view.show_trash(
            store.trashed_nodes(self._workspace_id),
            store.archived_nodes(self._workspace_id),
            names,
        )
        self._operations_view.show_sync(
            cursor=store.cursor(self._workspace_id),
            pending=store.pending_outbox_count(self._workspace_id),
            quarantined=store.quarantined_outbox_count(),
            rebuild_pending=store.rebuild_pending(self._workspace_id),
            records=store.outbox_records(self._workspace_id),
        )
        self._content_stack.set_visible_child_name("operations")

    def _close_operations(self) -> None:
        if self._current_node_id is not None:
            self._show_node(self._current_node_id)

    def _prompt_for_path(self, title: str, default: str, on_submit: Callable[[str], None]) -> None:
        dialog = Adw.Dialog(title=title, content_width=460, content_height=170)
        body = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=12, margin_bottom=12, margin_start=18, margin_end=18)
        entry = Adw.EntryRow(title="File path", text=default)
        submit = Gtk.Button(label="Continue", halign=Gtk.Align.END)
        submit.add_css_class("suggested-action")
        body.append(entry)
        body.append(submit)
        dialog.set_child(body)

        def run(*_args: object) -> None:
            on_submit(entry.get_text())
            dialog.close()

        submit.connect("clicked", run)
        entry.connect("activate", run)
        dialog.present(self)

    def _on_import_document(self, *_args: object) -> None:
        TransferDialog(mode="import", formats=IMPORT_FORMATS, on_submit=self._choose_import_format).present(self)

    def _choose_import_format(self, format_id: str) -> None:
        self._prompt_for_path("Import document", "", partial(self._import_document_path, format_id))

    def _import_document_path(self, format_id: str, path: str) -> None:
        if self._workspace_id is None:
            return
        kwargs: dict[str, Any] = {
            "workspace_id": self._workspace_id,
            "actor_id": config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            "device_id": config_store.ensure_device_id(),
            "clock": self._clock,
        }
        try:
            source = Path(path)
            if format_id == "markdown":
                envelopes = markdown_import_envelopes(source.read_text(encoding="utf-8"), **kwargs)
            elif format_id == "html":
                envelopes = html_import_envelopes(source.read_text(encoding="utf-8"), **kwargs)
            elif format_id == "docx":
                envelopes = docx_import_envelopes(source.read_bytes(), **kwargs)
            elif format_id == "latex":
                envelopes = latex_import_envelopes(source.read_text(encoding="utf-8"), **kwargs)
            elif format_id == "json":
                envelopes = json_archive_import_envelopes(source.read_text(encoding="utf-8"), **kwargs)
            else:
                raise ValueError(f"Unsupported import format: {format_id}")
        except (OSError, UnicodeError, ValueError, KeyError) as exc:
            self.show_toast(str(exc))
            return
        self._commit_metadata_envelopes(envelopes, str(envelopes[0].payload["objectId"]), "Document imported — syncing…")

    def _on_export_document(self, *_args: object) -> None:
        TransferDialog(mode="export", formats=EXPORT_FORMATS, on_submit=self._choose_export_format).present(self)

    def _choose_export_format(self, format_id: str) -> None:
        store = self._require_store()
        node_id = self._current_node_id or SYSTEM_PAGE_INBOX
        if store is None or self._workspace_id is None:
            return
        root = store.node(self._workspace_id, node_id)
        if root is None:
            return
        children: list[NodeRow] = []

        def collect(parent_id: str) -> None:
            for child in store.children(self._workspace_id or "", parent_id):
                children.append(child)
                collect(child.id)

        collect(node_id)
        schema_options = {schema.id: schema.options for schema in store.property_schema_summaries(self._workspace_id)}
        properties = {
            row.id: [
                {
                    "schemaId": prop.property_schema_id,
                    "schemaName": prop.schema.name,
                    "schemaType": prop.schema.type,
                    "schemaOptions": [
                        {"id": option_id, "label": label}
                        for option_id, label in schema_options.get(prop.property_schema_id, ())
                    ],
                    "value": prop.value,
                    **({"metadata": prop.metadata} if prop.metadata is not None else {}),
                }
                for prop in store.get_effective_properties(row.id)
                if prop.schema is not None and prop.source == "authored" and prop.value is not None
            ]
            for row in (root, *children)
        }
        self._prompt_for_path(
            "Export current page",
            f"{self._node_title(root).replace('/', '-')}.{extension_for(format_id)}",
            partial(self._export_document_path, format_id, root, children, properties),
        )

    def _export_document_path(
        self,
        format_id: str,
        root: NodeRow,
        children: list[NodeRow],
        properties: dict[str, list[dict[str, Any]]],
        path: str,
    ) -> None:
        try:
            export_document(format_id, root=root, children=children, properties=properties, path=Path(path))
        except (OSError, ValueError, RuntimeError) as exc:
            self.show_toast(str(exc))
            return
        self.show_toast(f"{format_id.capitalize()} exported")

    def _on_feature_changed(self, feature: str, enabled: bool) -> None:
        if self._workspace_id is None:
            return
        envelope = workspace_feature_set_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            feature=feature,
            enabled=enabled,
            clock=self._clock,
        )
        self._apply_operations_envelopes([envelope], "Feature updated — syncing…")

    def _on_trash_action(self, action: str, node_id: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        node_id = node_id or self._current_node_id or SYSTEM_PAGE_INBOX
        if action == "archive":
            envelope = object_update_fields_envelope(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                fields={"active": False},
                clock=self._clock,
            )
        elif action == "restore":
            envelope = object_restore_envelope(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                clock=self._clock,
            )
        elif action == "unarchive":
            envelope = object_update_fields_envelope(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                fields={"active": True},
                clock=self._clock,
            )
        elif action == "delete":
            envelope = object_delete_envelope(
                store=store,
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                object_id=node_id,
                clock=self._clock,
                permanent=True,
            )
        else:
            return
        self._apply_operations_envelopes([envelope], "Trash updated — syncing…")

    def _on_empty_trash(self, *_args: object) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelope = trash_empty_envelope(
            store=store,
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            clock=self._clock,
        )
        self._apply_operations_envelopes([envelope], "Trash emptied — syncing…")

    def _apply_operations_envelopes(self, envelopes: list[RelayEnvelope], message: str) -> None:
        store = self._require_store()
        if store is None:
            return
        before = self._history_snapshots(envelopes)
        try:
            for envelope in envelopes:
                store.enqueue(envelope)
                store.apply_remote(envelope)
        except (EnvelopeValidationError, PropertyValueShapeError, MoveGuardError, ValueError) as exc:
            self.show_toast(str(exc))
            self._show_operations()
            return
        self._record_history(envelopes, before, "operations")
        self.show_toast(message)
        self._show_operations()
        engine = self._engine
        if engine is not None:
            run_in_worker(engine.sync, on_done=lambda _result: self._show_operations(), on_error=self._on_sync_error)

    def _on_sync_now(self, *_args: object) -> None:
        if self._engine is None:
            self.show_toast("Workspace is offline")
            return
        self.show_toast("Syncing…")
        run_in_worker(self._engine.sync, on_done=lambda _result: self._show_operations(), on_error=self._on_sync_error)

    def _on_rebuild_from_server(self, *_args: object) -> None:
        if self._engine is None:
            self.show_toast("Workspace is offline")
            return
        self.show_toast("Rebuilding from the relay…")
        run_in_worker(self._engine.rebuild_from_server, on_done=lambda _result: self._show_operations(), on_error=self._on_sync_error)

    def _on_toc(self, node_id: str) -> None:
        self._edit_toggle.set_active(True)
        self._editor.scroll_to_node(node_id)

    def _on_context_toggled(self, *_args: object) -> None:
        self._context_split.set_show_sidebar(not self._context_split.get_show_sidebar())

    def _on_edit_toggled(self, toggle: Gtk.ToggleButton) -> None:
        if toggle.get_active():
            self._content_stack.set_visible_child_name("edit")
            self._edit_toggle.set_label("View")
        else:
            node_id = self._editor.current_node()
            self._content_stack.set_visible_child_name("view")
            self._edit_toggle.set_label("Edit")
            if node_id is not None:
                self._show_node(node_id)

    # ----------------------------------------------------------------- misc

    def _refresh_context_panel(self, row: NodeRow) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        all_nodes = store.nodes(self._workspace_id)
        class_names = {candidate.id: self._node_title(candidate) for candidate in all_nodes}
        schemas = store.property_schema_summaries(self._workspace_id)
        option_labels = {schema.id: dict(schema.options) for schema in schemas}
        properties = store.get_effective_properties(row.id)
        realized = {prop.property_schema_id for prop in properties if prop.source != "bound"}
        available_classes = sorted(
            (
                (candidate.id, class_names[candidate.id])
                for candidate in all_nodes
                if candidate.is_class and candidate.id != row.id and candidate.id not in row.class_ids
            ),
            key=lambda item: item[1].casefold(),
        )
        reference_candidates = sorted(
            ((candidate.id, class_names[candidate.id]) for candidate in all_nodes if not candidate.is_class and candidate.id != row.id),
            key=lambda item: item[1].casefold(),
        )

        def comment_entries(parent_id: str) -> list[tuple[str, str]]:
            entries: list[tuple[str, str]] = []

            def walk(current_id: str, depth: int, path: frozenset[str], *, direct: bool) -> None:
                for child in store.children(self._workspace_id or "", current_id):
                    if direct and system_class_uuid("comment") not in child.class_ids:
                        continue
                    label = f"{'   ' * depth}{self._node_title(child)}"
                    entries.append((child.id, label))
                    if child.id not in path:
                        walk(child.id, depth + 1, path | {child.id}, direct=False)

            walk(parent_id, 0, frozenset({parent_id}), direct=True)
            return entries

        outline = embedded_outline(lambda parent: store.children(self._workspace_id or "", parent), row.id)
        self._context_panel.show_node(
            row,
            properties,
            class_names=class_names,
            option_labels=option_labels,
            resolve_name=lambda target: class_names.get(target),
            available_classes=available_classes,
            available_properties=[schema for schema in schemas if schema.id not in realized],
            reference_candidates=reference_candidates,
            class_candidates=sorted(
                ((candidate.id, class_names[candidate.id]) for candidate in all_nodes if candidate.is_class),
                key=lambda item: item[1].casefold(),
            ),
            display_template=store.get_class_display_template(row.id) if row.is_class else None,
            bindings=store.class_property_bindings(row.id) if row.is_class else (),
            extends=store.class_extends_edges().get(row.id, ()) if row.is_class else (),
            schema_definitions=schemas,
            backlinks=lambda: [
                (candidate.id, self._node_title(candidate))
                for candidate in store.backlinks(self._workspace_id or "", row.id)
            ],
            unlinked=lambda: [
                (candidate.id, self._node_title(candidate))
                for candidate in store.unlinked_mentions(self._workspace_id or "", row.id, self._node_title(row))
            ],
            activity=store.node_activity(self._workspace_id, row.id),
            comments=lambda: comment_entries(row.id),
            history=lambda on_done, on_error: self._start_version_history(
                row.id,
                {schema.id: schema.name for schema in schemas},
                on_done,
                on_error,
            ),
            toc=toc_entries(outline),
        )

    def _start_version_history(
        self,
        node_id: str,
        schema_names: dict[str, str],
        on_done: Callable[[Sequence[VersionRecord]], None],
        on_error: Callable[[Exception], None],
    ) -> None:
        client = self._client
        engine = self._engine
        workspace_id = self._workspace_id
        if client is None or engine is None or workspace_id is None:
            on_error(RuntimeError("Connect to the relay to read version history."))
            return

        def load() -> list[VersionRecord]:
            return version_history_for_node(
                client,
                engine.crypto,
                workspace_id=workspace_id,
                node_id=node_id,
                schema_names=schema_names,
            )

        run_in_worker(load, on_done=on_done, on_error=on_error)

    def _on_add_comment(self, parent_id: str, text: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelope = comment_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            parent_id=parent_id,
            text=text,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], parent_id, "Comment added — syncing…")

    def _on_delete_comment(self, node_id: str) -> None:
        store = self._require_store()
        if store is None or self._workspace_id is None:
            return
        envelope = object_delete_envelope(
            store=store,
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            object_id=node_id,
            clock=self._clock,
            permanent=False,
        )
        parent_id = store.node(self._workspace_id, node_id)
        refresh_id = parent_id.parent_id if parent_id is not None and parent_id.parent_id is not None else node_id
        self._commit_metadata_envelopes([envelope], refresh_id, "Comment deleted — syncing…")

    def _on_restore_version(self, version: VersionRecord) -> None:
        store = self._require_store()
        node_id = self._current_node_id
        if store is None or self._workspace_id is None or node_id is None or version.content_ast is None:
            return
        envelope = restore_version_envelope(
            store,
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            content_ast=version.content_ast,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Version restored — syncing…")

    def _on_property_edit(self, prop: EffectiveProperty, value: Any) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        envelope = property_set_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            schema_id=prop.property_schema_id,
            idx=prop.idx,
            value=value,
            clock=self._clock,
            element_id=wire_element_id(prop),
            metadata=prop.metadata,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Property updated — syncing…")

    def _on_property_action(self, action: str, prop: EffectiveProperty) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        actor_id = config_store.load_actor_id() or config_store.GTK_ACTOR_ID
        device_id = config_store.ensure_device_id()
        if action == "unset":
            envelope = property_unset_envelope(
                workspace_id=self._workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=node_id,
                schema_id=prop.property_schema_id,
                idx=prop.idx,
                element_id=wire_element_id(prop),
                clock=self._clock,
            )
        elif action in {"empty", "unassign"}:
            envelope = property_lifecycle_envelope(
                f"property.{action}",  # type: ignore[arg-type]
                workspace_id=self._workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                node_id=node_id,
                schema_id=prop.property_schema_id,
                clock=self._clock,
            )
        else:
            return
        self._commit_metadata_envelopes([envelope], node_id, "Property updated — syncing…")

    def _on_property_assign(self, schema_id: str) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        envelope = property_lifecycle_envelope(
            "property.assign",
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            schema_id=schema_id,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Property assigned — syncing…")

    def _on_schema_create(self, draft: SchemaDraft) -> None:
        store = self._require_store()
        node_id = self._current_node_id
        if store is None or self._workspace_id is None or node_id is None:
            return
        if any(schema.name.casefold() == draft.name.strip().casefold() for schema in store.property_schema_summaries(self._workspace_id)):
            self.show_toast("A property with this name already exists")
            return
        row = store.node(self._workspace_id, node_id)
        try:
            envelopes = schema_draft_envelopes(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                draft=draft,
                clock=self._clock,
                context_class_id=node_id if row is not None and row.is_class else None,
            )
        except ValueError as exc:
            self.show_toast(str(exc))
            return
        self._commit_metadata_envelopes(envelopes, node_id, "Property schema created — syncing…")

    def _on_datetime_edit(
        self,
        prop: EffectiveProperty,
        start_day: str,
        start_time: str,
        end_day: str,
        end_time: str,
        is_range: bool,
    ) -> None:
        store = self._require_store()
        node_id = self._current_node_id
        if store is None or self._workspace_id is None or node_id is None:
            return
        try:
            envelopes = datetime_property_envelopes(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                schema_id=prop.property_schema_id,
                idx=prop.idx,
                element_id=wire_element_id(prop),
                metadata=prop.metadata,
                start_day=start_day,
                start_time=start_time,
                end_day=end_day,
                end_time=end_time,
                is_range=is_range,
                store_reads=lambda target_id: store.node(self._workspace_id or "", target_id),
                clock=self._clock,
            )
        except ValueError as exc:
            self.show_toast(str(exc))
            return
        self._commit_metadata_envelopes(envelopes, node_id, "Date updated — syncing…")

    def _on_class_edit(self, class_id: str, assign: bool) -> None:
        store = self._require_store()
        node_id = self._current_node_id
        if store is None or self._workspace_id is None or node_id is None:
            return
        row = store.node(self._workspace_id, node_id)
        if row is None:
            return
        if assign:
            envelope = class_assign_envelope(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node=row,
                class_id=class_id,
                clock=self._clock,
            )
        else:
            envelope = class_unassign_envelope(
                workspace_id=self._workspace_id,
                actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
                device_id=config_store.ensure_device_id(),
                node_id=node_id,
                class_id=class_id,
                clock=self._clock,
            )
        self._commit_metadata_envelopes([envelope], node_id, "Classes updated — syncing…")

    def _on_class_reorder(self, class_ids: tuple[str, ...]) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        envelope = class_reorder_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            node_id=node_id,
            class_ids=class_ids,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Class order updated — syncing…")

    def _on_class_definition_update(self, fields: dict[str, Any]) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        envelope = class_update_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            class_id=node_id,
            fields=fields,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Class updated — syncing…")

    def _on_class_extends(self, parent_class_ids: tuple[str, ...]) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        envelope = class_set_extends_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            class_id=node_id,
            parent_class_ids=parent_class_ids,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Extends updated — syncing…")

    def _on_class_binding(self, schema_id: str, field: str, value: bool) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        envelope = class_property_set_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            class_id=node_id,
            schema_id=schema_id,
            clock=self._clock,
            **{field: value},
        )
        self._commit_metadata_envelopes([envelope], node_id, "Binding updated — syncing…")

    def _on_class_bind_schema(self, schema_id: str) -> None:
        node_id = self._current_node_id
        if self._workspace_id is None or node_id is None:
            return
        envelope = class_property_set_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            class_id=node_id,
            schema_id=schema_id,
            clock=self._clock,
            active=True,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Property bound — syncing…")

    def _on_property_schema_update(self, schema_id: str, fields: dict[str, Any]) -> None:
        store = self._require_store()
        node_id = self._current_node_id
        if store is None or self._workspace_id is None or node_id is None:
            return
        name = fields.get("name")
        if isinstance(name, str) and any(
            schema.id != schema_id and schema.name.casefold() == name.casefold()
            for schema in store.property_schema_summaries(self._workspace_id)
        ):
            self.show_toast("A property with this name already exists")
            return
        envelope = property_schema_update_envelope(
            workspace_id=self._workspace_id,
            actor_id=config_store.load_actor_id() or config_store.GTK_ACTOR_ID,
            device_id=config_store.ensure_device_id(),
            schema_id=schema_id,
            fields=fields,
            clock=self._clock,
        )
        self._commit_metadata_envelopes([envelope], node_id, "Property schema updated — syncing…")

    def _commit_metadata_envelopes(
        self,
        envelopes: list[RelayEnvelope],
        node_id: str,
        message: str,
        *,
        preserve_node_view: bool = False,
    ) -> None:
        store = self._require_store()
        if store is None:
            return
        before = self._history_snapshots(envelopes)
        try:
            for envelope in envelopes:
                store.enqueue(envelope)
                store.apply_remote(envelope)
        except (EnvelopeValidationError, PropertyValueShapeError, MoveGuardError, CycleError, SystemExtendsLockError, ValueError) as exc:
            self.show_toast(str(exc))
            if not preserve_node_view:
                self._show_node(node_id)
            return
        self._record_history(envelopes, before, "metadata")
        self.show_toast(message)
        if not preserve_node_view:
            self._show_node(node_id)
        engine = self._engine
        if engine is not None:
            on_done = (lambda _result: self._refresh_sidebar()) if preserve_node_view else (lambda _result: self._after_alias_write(node_id))
            run_in_worker(engine.sync, on_done=on_done, on_error=self._on_sync_error)

    def show_toast(self, message: str) -> None:
        """Display a transient toast over the window."""
        self._toast_overlay.add_toast(Adw.Toast(title=message))

    def _require_client(self) -> NoteesClient | None:
        if self._client is None:
            self._show_login()
        return self._client

    def _require_store(self) -> LocalStore | None:
        if self._store is None:
            self.show_toast("Local store is not available yet")
        return self._store
