"""Unicode PDF export through the native Pango/Cairo renderer."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

import cairo
import gi

gi.require_version("Pango", "1.0")
gi.require_version("PangoCairo", "1.0")
from gi.repository import Pango, PangoCairo

from notees_gtk.core.protocol.content import parse_content_ast, plaintext_excerpt
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.export_ops import serialize_inline

__all__ = ["pdf_for_node"]


def pdf_for_node(root: NodeRow, children: Sequence[NodeRow], path: Path) -> None:
    """Render the page and ordered descendants into selectable PDF text."""
    title = plaintext_excerpt(parse_content_ast(root.content)) or "Untitled"
    lines = [title, ""]
    for child in (row for row in children if row.is_active):
        depth = 0
        parent = child.parent_id
        while parent != root.id and parent is not None:
            depth += 1
            parent = next((row.parent_id for row in children if row.id == parent), None)
        lines.append("  " * depth + "• " + serialize_inline(child.content))

    surface = cairo.PDFSurface(str(path), 540.0, 740.0)
    context = cairo.Context(surface)
    layout = PangoCairo.create_layout(context)
    layout.set_width(480 * Pango.SCALE)
    layout.set_wrap(Pango.WrapMode.WORD_CHAR)
    layout.set_text("\n".join(lines), -1)
    iterator = layout.get_iter()
    y = 30.0
    while True:
        line = iterator.get_line_readonly()
        extents = line.get_extents()
        height = extents[1].height / Pango.SCALE
        if y + height > 710:
            surface.show_page()
            y = 30.0
        context.move_to(30.0, y)
        PangoCairo.show_layout_line(context, line)
        y += height + 4.0
        if not iterator.next_line():
            break
    surface.show_page()
    surface.finish()
