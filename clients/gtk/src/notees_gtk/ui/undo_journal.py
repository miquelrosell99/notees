"""Bounded cross-surface snapshot history."""

from __future__ import annotations

from dataclasses import dataclass

from notees_gtk.ui.editor_ops import NodeSnapshot

__all__ = ["UndoEntry", "UndoJournal"]


@dataclass(frozen=True)
class UndoEntry:
    before: dict[str, NodeSnapshot | None]
    after: dict[str, NodeSnapshot | None]
    origin: str = "editor"


class UndoJournal:
    """One linear undo/redo history shared by every native editing surface."""

    def __init__(self, *, limit: int = 200) -> None:
        self._limit = limit
        self._undo: list[UndoEntry] = []
        self._redo: list[UndoEntry] = []

    @property
    def can_undo(self) -> bool:
        return bool(self._undo)

    @property
    def can_redo(self) -> bool:
        return bool(self._redo)

    def push(self, entry: UndoEntry) -> None:
        if entry.before == entry.after:
            return
        self._undo.append(entry)
        if len(self._undo) > self._limit:
            del self._undo[0]
        self._redo.clear()

    def undo(self) -> UndoEntry | None:
        if not self._undo:
            return None
        entry = self._undo.pop()
        self._redo.append(entry)
        return entry

    def redo(self) -> UndoEntry | None:
        if not self._redo:
            return None
        entry = self._redo.pop()
        self._undo.append(entry)
        return entry
