"""Markdown import/export over the object graph."""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import parse_content_ast, plaintext_excerpt
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.editor_ops import create_envelope

__all__ = ["markdown_for_node", "markdown_import_envelopes", "serialize_inline"]


def serialize_inline(content: str | Sequence[Any] | None) -> str:
    """Serialize rich tokens to readable Markdown without dropping atomics."""
    parts: list[str] = []
    for token in parse_content_ast(content):
        if not isinstance(token, dict):
            continue
        kind = token.get("type")
        if kind == "text":
            text = str(token.get("text") or "")
            marks = set(token.get("marks") or ())
            if "code" in marks:
                text = f"`{text}`"
            if "bold" in marks:
                text = f"**{text}**"
            if "italic" in marks:
                text = f"*{text}*"
            if "strike" in marks:
                text = f"~~{text}~~"
            if "highlight" in marks:
                text = f"=={text}=="
            parts.append(text)
        elif kind == "hard_break":
            parts.append("  \n")
        elif kind == "mention":
            parts.append(f"[[{token.get('customLabel') or token.get('targetNodeId')}]]")
        elif kind == "class_link":
            parts.append(f"[[{token.get('displayText') or token.get('classId')}]]")
        elif kind == "typed_link":
            parts.append(f"[{token.get('text') or token.get('target')}]({token.get('target')})")
        elif kind == "math":
            parts.append(f"${token.get('expression') or ''}$")
        elif kind == "quote":
            parts.append("> " + serialize_inline(token.get("children") or []))
        elif kind == "heading":
            parts.append("## " + serialize_inline(token.get("children") or []))
        elif kind == "asset_ref":
            parts.append(f"[Attachment: {token.get('assetId')}]")
        elif kind == "query":
            parts.append("```query\n" + json.dumps(token.get("queryAst"), ensure_ascii=False) + "\n```")
        elif kind == "embed_ref":
            parts.append(f"![[{token.get('targetNodeId')}]]")
        elif kind == "whiteboard":
            parts.append("```json\n" + json.dumps(token.get("document"), ensure_ascii=False) + "\n```")
        else:
            parts.append(plaintext_excerpt([token]))
    return "".join(parts)


def markdown_for_node(root: NodeRow, children: Sequence[NodeRow]) -> str:
    """Export one page and its ordered embedded descendants as Markdown."""
    lines = [f"# {plaintext_excerpt(parse_content_ast(root.content)) or 'Untitled'}", ""]

    def walk(parent_id: str, depth: int) -> None:
        for child in (candidate for candidate in children if candidate.parent_id == parent_id and candidate.is_active):
            lines.append("  " * depth + "- " + serialize_inline(child.content))
            walk(child.id, depth + 1)

    walk(root.id, 0)
    return "\n".join(lines).rstrip() + "\n"


def markdown_import_envelopes(
    text: str,
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    clock: Clock,
    parent_id: str | None = None,
) -> list[RelayEnvelope]:
    """Create one page with anchored nested blocks from Markdown."""
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    title = next((line[2:].strip() for line in lines if line.startswith("# ")), "Imported page")
    root = create_envelope(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        parent_id=parent_id,
        content_ast=[{"type": "text", "text": title}],
        clock=clock,
        embedded=parent_id is not None,
    )
    root_id = str(root.payload["objectId"])
    envelopes = [root]
    previous: dict[int, str | None] = {-1: None}
    for raw in lines:
        stripped = raw.strip()
        if not stripped or stripped.startswith("# ") or stripped == "---":
            continue
        bullet = raw.lstrip().startswith("- ")
        depth = (len(raw) - len(raw.lstrip(" "))) // 2 if bullet else 0
        content = raw.lstrip()[2:] if bullet else stripped
        if content.startswith("#"):
            continue
        created = create_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            parent_id=root_id if depth == 0 else previous[depth - 1],
            after_id=previous.get(depth),
            content_ast=[{"type": "text", "text": content}],
            clock=clock,
        )
        previous[depth] = str(created.payload["objectId"])
        envelopes.append(created)
        for deeper in [key for key in previous if key > depth]:
            previous[deeper] = None
    return envelopes
