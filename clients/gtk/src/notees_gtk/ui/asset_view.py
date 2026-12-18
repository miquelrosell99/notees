"""GTK rendering of an ``asset_ref`` token (the ``apps/web/src/ui/AssetView.tsx`` port).

Reads the local ``node_asset`` metadata synchronously, then resolves bytes on
a worker thread through the E2EE CAS boundary (:mod:`notees_gtk.core.assets`):

- image bytes render inline (click opens a full-size lightbox dialog);
- anything else — or an image whose bytes cannot load/decrypt — renders a
  filename + human-size chip that saves the decrypted bytes on click;
- an unknown asset (no ``node_asset`` row) keeps the raw-id placeholder.
"""

from __future__ import annotations

import os
import tempfile
from collections.abc import Callable

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
gi.require_version("Gdk", "4.0")
from gi.repository import Adw, Gdk, GLib, Gtk

from notees_gtk.core.api import NoteesClient
from notees_gtk.core.assets import AssetByteCache, AssetCrypto, download_asset_bytes, format_bytes
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.worker import run_in_worker

__all__ = ["AssetContext", "AssetRefWidget"]


class AssetContext:
    """Per-window asset dependencies handed down from the workspace session."""

    def __init__(
        self,
        client: NoteesClient,
        crypto: AssetCrypto | Callable[[], AssetCrypto],
        workspace_id: str,
        cache: AssetByteCache | None = None,
    ) -> None:
        self.client = client
        self._crypto_source = crypto
        self.workspace_id = workspace_id
        self.cache = cache if cache is not None else AssetByteCache()

    @property
    def crypto(self) -> AssetCrypto:
        return self._crypto_source() if callable(self._crypto_source) else self._crypto_source


class AssetRefWidget(Gtk.Box):
    """Image preview or download chip for one ``asset_ref`` token."""

    def __init__(
        self,
        asset_id: str,
        *,
        full_bleed: bool,
        store: LocalStore,
        context: AssetContext,
        on_error: Callable[[Exception], None] | None = None,
    ) -> None:
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        self._asset_id = asset_id
        self._store = store
        self._context = context
        self._on_error = on_error
        info = store.asset_info(asset_id)
        if info is None:
            missing = Gtk.Label(label=f"[asset {asset_id}]", xalign=0)
            missing.add_css_class("dim-label")
            self.append(missing)
            return
        self._info = info

        name = self._info.original_name or asset_id
        is_image = self._info.mime_type.startswith("image/")
        self._chip_label = f"{name} ({format_bytes(self._info.size)})" if self._info.size > 0 else name
        self._button = Gtk.Button(
            label=self._chip_label,
            tooltip_text=f"{name} — download",
            halign=Gtk.Align.FILL if full_bleed else Gtk.Align.START,
        )
        self._button.add_css_class("flat")
        self._button.connect("clicked", self._on_download_clicked)
        self.append(self._button)

        if is_image:
            run_in_worker(
                self._load_bytes,
                on_done=self._on_image_loaded,
                on_error=self._on_load_error,
            )

    def _load_bytes(self) -> bytes:
        return download_asset_bytes(
            self._context.client,
            self._context.crypto,
            workspace_id=self._context.workspace_id,
            asset_id=self._asset_id,
            cache=self._context.cache,
        )

    def _on_image_loaded(self, data: bytes) -> None:
        try:
            texture = Gdk.Texture.new_from_bytes(GLib.Bytes.new(data))
        except GLib.Error:
            return  # Keep the honest filename chip when no image loader accepts the bytes.
        picture = Gtk.Picture.new_for_paintable(texture)
        picture.set_content_fit(Gtk.ContentFit.CONTAIN)
        picture.set_can_shrink(True)
        picture.set_size_request(-1, min(texture.get_height(), 720))
        picture.add_css_class("card")
        preview = Gtk.Button(tooltip_text=f"{self._info.original_name} — view full size")
        preview.add_css_class("flat")
        preview.set_child(picture)
        preview.connect("clicked", lambda *_args: self._open_lightbox(texture))
        self._button.set_visible(False)
        self.append(preview)

    def _open_lightbox(self, texture: Gdk.Texture) -> None:
        dialog = Adw.Dialog(title=self._info.original_name or "Image", content_width=900, content_height=700)
        scrolled = Gtk.ScrolledWindow(hexpand=True, vexpand=True)
        scrolled.set_child(Gtk.Picture.new_for_paintable(texture))
        toolbar = Adw.ToolbarView(content=scrolled)
        toolbar.add_top_bar(Adw.HeaderBar())
        dialog.set_child(toolbar)
        dialog.present(self.get_root())

    def _on_load_error(self, exc: Exception) -> None:
        if self._on_error is not None:
            self._on_error(exc)
        else:
            self._button.set_tooltip_text(f"{self._info.original_name} — couldn't load preview ({exc})")

    def _on_download_clicked(self, *_args: object) -> None:
        self._button.set_sensitive(False)
        run_in_worker(
            self._load_bytes,
            on_done=self._save_bytes,
            on_error=self._on_download_error,
        )

    def _save_bytes(self, data: bytes) -> None:
        self._button.set_sensitive(True)
        safe_name = os.path.basename(self._info.original_name) or f"asset-{self._asset_id[:8]}"
        fd, path = tempfile.mkstemp(prefix="notees-asset-", suffix=f"-{safe_name}")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
        except OSError:
            return
        launcher = Gtk.UriLauncher(uri=GLib.filename_to_uri(path, None))
        launcher.launch(self.get_root(), None, None, None)

    def _on_download_error(self, exc: Exception) -> None:
        self._button.set_sensitive(True)
        self._button.set_label(f"Couldn't download {self._info.original_name}: {exc}")
        if self._on_error is not None:
            self._on_error(exc)
