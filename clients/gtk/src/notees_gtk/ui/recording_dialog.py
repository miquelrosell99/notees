"""Native PipeWire voice capture with durable, page-scoped takes."""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import time
from collections.abc import Callable
from datetime import UTC, datetime

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, GLib, Gtk

from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.recording import RecordingLibrary

__all__ = ["VoiceRecorderDialog"]


class VoiceRecorderDialog(Adw.Dialog):
    """Keep one take alive when its dialog closes or the open page changes."""

    def __init__(
        self,
        *,
        library: RecordingLibrary,
        workspace_id: str,
        node_id: str,
        on_saved: Callable[[], None],
        on_state: Callable[[bool, int], None],
        command: list[str] | None = None,
    ) -> None:
        super().__init__(title="Voice recording", content_width=420, content_height=330)
        self._library = library
        self._workspace_id = workspace_id
        self._node_id = node_id
        self._on_saved = on_saved
        self._on_state = on_state
        self._command = command
        self._process: subprocess.Popen[str] | None = None
        self._path = library.directory / f".capture-{new_uuid7()}.wav"
        self._started = 0.0
        self._paused_at: float | None = None
        self._paused_total = 0.0
        self._timer = 0
        self._finishing = False
        self._bookmarks: list[dict[str, object]] = []

        toolbar = Adw.ToolbarView()
        header = Adw.HeaderBar()
        toolbar.add_top_bar(header)
        body = Gtk.Box(
            orientation=Gtk.Orientation.VERTICAL,
            spacing=12,
            margin_top=18,
            margin_bottom=18,
            margin_start=18,
            margin_end=18,
        )
        self._elapsed = Gtk.Label(label="0:00", css_classes=["title-1"])
        body.append(self._elapsed)
        self._status = Gtk.Label(label="Recording locally. Closing this window keeps the take active.", wrap=True)
        self._status.set_lines(2)
        body.append(self._status)
        pending = library.pending()
        self._pending_label = Gtk.Label(
            label=f"{len(pending)} take(s) waiting to upload" if pending else "The take stays on this device until upload succeeds.",
            wrap=True,
            xalign=0,
            css_classes=["dim-label"],
        )
        body.append(self._pending_label)
        self._flag_entry = Gtk.Entry(placeholder_text="Flag label (optional)", activates_default=False)
        body.append(self._flag_entry)
        self._error = Gtk.Label(xalign=0, wrap=True, css_classes=["error"])
        body.append(self._error)
        controls = Gtk.Box(spacing=6, homogeneous=True)
        cancel = Gtk.Button(label="Cancel")
        cancel.connect("clicked", lambda _button: self.cancel())
        controls.append(cancel)
        flag = Gtk.Button(label="Add flag")
        flag.connect("clicked", self._on_flag)
        controls.append(flag)
        self._pause = Gtk.Button(label="Pause")
        self._pause.connect("clicked", self._on_pause)
        controls.append(self._pause)
        self._save = Gtk.Button(label="Save", css_classes=["suggested-action"])
        self._save.connect("clicked", self._on_save)
        controls.append(self._save)
        body.append(controls)
        toolbar.set_content(body)
        self.set_child(toolbar)
        self._start()

    @property
    def recording(self) -> bool:
        return self._process is not None

    def _start(self) -> None:
        executable = shutil.which("pw-record")
        if self._command is None and executable is None:
            raise RuntimeError("Voice recording requires PipeWire's pw-record command")
        command = self._command or [executable or "pw-record", "--rate", "48000", "--channels", "2", "{path}"]
        self._process = subprocess.Popen(
            [part.format(path=str(self._path)) for part in command],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        self._started = time.monotonic()
        self._timer = GLib.timeout_add(250, self._tick)
        self._on_state(True, 0)

    def _elapsed_seconds(self) -> int:
        end = self._paused_at if self._paused_at is not None else time.monotonic()
        return max(0, int(end - self._started - self._paused_total))

    def _tick(self) -> bool:
        seconds = self._elapsed_seconds()
        self._elapsed.set_label(f"{seconds // 60}:{seconds % 60:02d}")
        self._on_state(True, seconds)
        if self._process is not None and self._process.poll() is not None and not self._finishing:
            detail = self._process.stderr.read().strip() if self._process.stderr is not None else ""
            self._error.set_text(detail or "The microphone recorder stopped unexpectedly. Cancel this take and try again.")
            self._save.set_sensitive(False)
            self._pause.set_sensitive(False)
        return self._process is not None

    def _on_pause(self, _button: Gtk.Button) -> None:
        process = self._process
        if process is None or self._finishing:
            return
        if self._paused_at is None:
            os.kill(process.pid, signal.SIGSTOP)
            self._paused_at = time.monotonic()
            self._pause.set_label("Resume")
            self._status.set_label("Paused. The current take is preserved.")
        else:
            os.kill(process.pid, signal.SIGCONT)
            self._paused_total += time.monotonic() - self._paused_at
            self._paused_at = None
            self._pause.set_label("Pause")
            self._status.set_label("Recording locally. Closing this window keeps the take active.")

    def _on_flag(self, _button: Gtk.Button) -> None:
        if self._process is None or self._finishing:
            return
        label = self._flag_entry.get_text().strip()
        self._bookmarks.append({"seconds": self._elapsed_seconds(), **({"label": label} if label else {})})
        self._flag_entry.set_text("")
        self._status.set_label(f"{len(self._bookmarks)} flag(s) added to this take.")

    def _on_save(self, _button: Gtk.Button) -> None:
        self._finish(save=True)

    def cancel(self) -> None:
        self._finish(save=False)

    def _finish(self, *, save: bool) -> None:
        process = self._process
        if process is None or self._finishing:
            return
        self._finishing = True
        self._save.set_sensitive(False)
        self._pause.set_sensitive(False)
        if self._paused_at is not None:
            os.kill(process.pid, signal.SIGCONT)
            self._paused_at = None
        if process.poll() is None:
            process.send_signal(signal.SIGINT)

        def work() -> None:
            process.wait(timeout=10)
            if save:
                stamp = datetime.now(UTC).isoformat().replace("T", " ")[:16].replace(":", "h")
                self._library.save(
                    workspace_id=self._workspace_id,
                    node_id=self._node_id,
                    filename=f"Recording — {stamp}.wav",
                    mime_type="audio/wav",
                    data=self._path.read_bytes(),
                    bookmarks=self._bookmarks,
                )
            self._path.unlink(missing_ok=True)

        def done(_result: None) -> None:
            self._process = None
            if self._timer:
                GLib.source_remove(self._timer)
                self._timer = 0
            self._on_state(False, 0)
            self.close()
            if save:
                self._on_saved()

        def failed(exc: Exception) -> None:
            self._finishing = False
            self._save.set_sensitive(True)
            self._pause.set_sensitive(True)
            self._error.set_text(str(exc))

        from notees_gtk.ui.worker import run_in_worker

        run_in_worker(work, on_done=done, on_error=failed)
