"""Lossless rich-token ↔ editable-buffer mapping."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import Any

from notees_gtk.core.protocol.content import parse_content_ast, plaintext_excerpt

__all__ = [
    "RichModel",
    "RichSpan",
    "build_rich_model",
    "insert_hard_break",
    "remap_spans",
    "slice_spans",
    "splice_atomic_span",
    "toggle_marks",
    "tokens_from_rich_buffer",
]

_MARK_ORDER = ("bold", "italic", "strike", "highlight", "code")


@dataclass(frozen=True)
class RichSpan:
    """One editable or atomic buffer segment."""

    start: int
    end: int
    marks: frozenset[str] = frozenset()
    source: dict[str, Any] | None = None
    hard_break: bool = False
    text: str = ""


@dataclass(frozen=True)
class RichModel:
    """The editable text and its original token mapping."""

    text: str
    spans: tuple[RichSpan, ...]


def build_rich_model(content: str | Sequence[Any] | None, *, resolve_name: Callable[[str], str | None]) -> RichModel:
    """Map every content token to editable text or an atomic original token."""
    spans: list[RichSpan] = []
    parts: list[str] = []

    def append(
        text: str,
        *,
        marks: Sequence[str] = (),
        source: dict[str, Any] | None = None,
        hard_break: bool = False,
    ) -> None:
        if not text:
            return
        start = sum(len(part) for part in parts)
        parts.append(text)
        spans.append(RichSpan(start=start, end=start + len(text), marks=frozenset(marks), source=source, hard_break=hard_break, text=text))

    for token in parse_content_ast(content):
        if not isinstance(token, dict):
            continue
        kind = token.get("type")
        if kind == "text":
            append(str(token.get("text") or ""), marks=token.get("marks") or ())
        elif kind == "hard_break":
            append("\n", hard_break=True)
        elif kind == "mention":
            target = str(token.get("targetNodeId") or "")
            append(str(token.get("customLabel") or resolve_name(target) or target), source=token)
        elif kind == "class_link":
            class_id = str(token.get("classId") or "")
            append(str(token.get("displayText") or resolve_name(class_id) or class_id), source=token)
        elif kind == "typed_link":
            append(str(token.get("text") or ""), source=token)
        elif kind == "math":
            append(str(token.get("expression") or ""), source=token)
        elif kind == "quote":
            append(plaintext_excerpt(token.get("children") or []), source=token)
        elif kind == "asset_ref":
            append("Attachment", source=token)
        elif kind == "query":
            append("Live query", source=token)
        elif kind == "embed_ref":
            append("Embedded node", source=token)
        elif kind == "whiteboard":
            append("Whiteboard", source=token)
        else:
            append(plaintext_excerpt([token]), source=token)
    return RichModel(text="".join(parts), spans=tuple(spans))


def tokens_from_rich_buffer(text: str, spans: Sequence[RichSpan]) -> list[dict[str, Any]]:
    """Serialize edited text while returning every atomic original token intact."""
    tokens: list[dict[str, Any]] = []

    def append_text(value: str, marks: frozenset[str]) -> None:
        if not value:
            return
        if tokens and tokens[-1].get("type") == "text" and frozenset(tokens[-1].get("marks") or ()) == marks:
            tokens[-1]["text"] = str(tokens[-1].get("text") or "") + value
            return
        token: dict[str, Any] = {"type": "text", "text": value}
        ordered = [mark for mark in _MARK_ORDER if mark in marks]
        if ordered:
            token["marks"] = ordered
        tokens.append(token)

    for span in remap_spans(text, spans):
        if span.hard_break:
            tokens.append({"type": "hard_break"})
        elif span.source is not None:
            tokens.append(dict(span.source))
        else:
            append_text(text[span.start : span.end], span.marks)
    return tokens


def remap_spans(text: str, spans: Sequence[RichSpan]) -> tuple[RichSpan, ...]:
    """Map a new buffer onto original tokens without overlapping edit boundaries."""
    original = "".join(span.text for span in spans)
    if original == text:
        return tuple(spans)
    mapped: list[RichSpan] = []
    for tag, i1, i2, j1, j2 in SequenceMatcher(a=original, b=text, autojunk=False).get_opcodes():
        if tag == "equal":
            index = i1
            while index < i2:
                span = next(span for span in spans if span.start <= index < span.end)
                if span.source is not None:
                    if index != span.start or i2 < span.end:
                        index += 1
                        continue
                    end = span.end
                else:
                    end = min(i2, span.end)
                start = j1 + index - i1
                mapped.append(
                    RichSpan(
                        start=start,
                        end=start + end - index,
                        marks=span.marks,
                        source=span.source,
                        hard_break=span.hard_break,
                        text=text[start : start + end - index],
                    )
                )
                index = end
        elif tag in {"insert", "replace"}:
            left = next((span for span in spans if span.start <= i1 - 1 < span.end), None)
            right = next((span for span in spans if span.start <= i1 < span.end), None)
            source = left if left is not None and left.source is None and not left.hard_break else right
            marks = source.marks if source is not None and source.source is None and not source.hard_break else frozenset()
            mapped.append(RichSpan(start=j1, end=j2, marks=marks, text=text[j1:j2]))
    return _merge_spans(mapped)


def slice_spans(spans: Sequence[RichSpan], start: int, end: int) -> tuple[RichSpan, ...]:
    """Return one buffer range with original marks and complete atomic tokens."""
    sliced: list[RichSpan] = []
    for span in spans:
        left = max(start, span.start)
        right = min(end, span.end)
        if left >= right:
            continue
        if span.source is not None and (left != span.start or right != span.end):
            continue
        sliced.append(
            RichSpan(
                start=left - start,
                end=right - start,
                marks=span.marks,
                source=span.source,
                hard_break=span.hard_break,
                text=span.text[left - span.start : right - span.start],
            )
        )
    return _merge_spans(sliced)


def splice_atomic_span(
    spans: Sequence[RichSpan],
    start: int,
    end: int,
    source: dict[str, Any] | None,
    label: str,
) -> tuple[RichSpan, ...]:
    """Replace a buffer range with one atomic token, or remove it when source is None."""
    original = "".join(span.text for span in spans)
    before = slice_spans(spans, 0, start)
    after = slice_spans(spans, end, len(original))
    shifted_after = tuple(
        RichSpan(
            start=span.start + start + len(label),
            end=span.end + start + len(label),
            marks=span.marks,
            source=span.source,
            hard_break=span.hard_break,
            text=span.text,
        )
        for span in after
    )
    atomic = () if source is None else (RichSpan(start=start, end=start + len(label), source=source, text=label),)
    return _merge_spans((*before, *atomic, *shifted_after))


def insert_hard_break(spans: Sequence[RichSpan], start: int, end: int) -> tuple[RichSpan, ...]:
    """Replace a selection with one atomic hard-break span."""
    before: list[RichSpan] = []
    after: list[RichSpan] = []
    shift = 1 - end + start
    for span in spans:
        if span.end <= start:
            before.append(span)
        elif span.start >= end:
            after.append(
                RichSpan(
                    start=span.start + shift,
                    end=span.end + shift,
                    marks=span.marks,
                    source=span.source,
                    hard_break=span.hard_break,
                    text=span.text,
                )
            )
        elif span.source is None and not span.hard_break:
            if span.start < start:
                before.append(RichSpan(start=span.start, end=start, marks=span.marks, text=span.text[: start - span.start]))
            if span.end > end:
                after.append(
                    RichSpan(
                        start=start + 1,
                        end=span.end + shift,
                        marks=span.marks,
                        text=span.text[end - span.start :],
                    )
                )
    hard_break = RichSpan(start=start, end=start + 1, hard_break=True, text="\n")
    return _merge_spans((*before, hard_break, *after))


def toggle_marks(spans: Sequence[RichSpan], start: int, end: int, mark: str) -> tuple[RichSpan, ...]:
    """Toggle one mark over exactly the selected ordinary text range."""
    if mark not in _MARK_ORDER or start >= end:
        return tuple(spans)
    updated: list[RichSpan] = []
    for span in spans:
        if span.source is not None or span.end <= start or span.start >= end:
            updated.append(span)
            continue
        left_end = min(end, span.end)
        right_start = max(start, span.start)
        if span.start < start:
            updated.append(RichSpan(start=span.start, end=start, marks=span.marks, text=span.text[: start - span.start]))
        selected = RichSpan(
            start=right_start,
            end=left_end,
            marks=span.marks.symmetric_difference({mark}),
            text=span.text[right_start - span.start : left_end - span.start],
        )
        updated.append(selected)
        if left_end < span.end:
            updated.append(RichSpan(start=left_end, end=span.end, marks=span.marks, text=span.text[left_end - span.start :]))
    return _merge_spans(updated)


def _merge_spans(spans: Sequence[RichSpan]) -> tuple[RichSpan, ...]:
    merged: list[RichSpan] = []
    for span in spans:
        if span.start == span.end:
            continue
        if (
            merged
            and merged[-1].source is None
            and span.source is None
            and not merged[-1].hard_break
            and not span.hard_break
            and merged[-1].marks == span.marks
            and merged[-1].end == span.start
        ):
            previous = merged.pop()
            span = RichSpan(start=previous.start, end=span.end, marks=span.marks, text=previous.text + span.text)
        merged.append(span)
    return tuple(merged)
