"""Rich document transfer projections and archive re-import."""

from __future__ import annotations

import csv
import io
import json
import re
import zipfile
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from xml.etree import ElementTree
from xml.sax.saxutils import escape as xml_escape

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.content import parse_content_ast, plaintext_excerpt
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.context_model import property_set_envelope
from notees_gtk.ui.export_ops import markdown_for_node, markdown_import_envelopes, serialize_inline

__all__ = [
    "EXPORT_FORMATS",
    "IMPORT_FORMATS",
    "docx_import_envelopes",
    "export_document",
    "html_import_envelopes",
    "json_archive_import_envelopes",
    "latex_import_envelopes",
]

EXPORT_FORMATS = ("markdown", "html", "pdf", "docx", "latex", "csv", "json")
IMPORT_FORMATS = ("markdown", "html", "docx", "latex", "json")
_EXTENSIONS = {"markdown": "md", "html": "html", "pdf": "pdf", "docx": "docx", "latex": "tex", "csv": "csv", "json": "json"}


def extension_for(format_id: str) -> str:
    return _EXTENSIONS[format_id]


def _html_inline(content: str | Sequence[Any] | None) -> str:
    parts: list[str] = []
    for token in parse_content_ast(content):
        kind = token.get("type")
        if kind == "text":
            text = escape(str(token.get("text") or ""))
            marks = set(token.get("marks") or ())
            if "code" in marks:
                text = f"<code>{text}</code>"
            if "bold" in marks:
                text = f"<strong>{text}</strong>"
            if "italic" in marks:
                text = f"<em>{text}</em>"
            if "strike" in marks:
                text = f"<s>{text}</s>"
            if "highlight" in marks:
                text = f"<mark>{text}</mark>"
            parts.append(text)
        elif kind == "hard_break":
            parts.append("<br>")
        elif kind == "heading":
            parts.append(f"<strong>{_html_inline(token.get('children') or [])}</strong>")
        elif kind == "quote":
            parts.append(f"<blockquote>{_html_inline(token.get('children') or [])}</blockquote>")
        elif kind == "math":
            parts.append(f"<code>{escape(str(token.get('expression') or ''))}</code>")
        else:
            parts.append(escape(serialize_inline([token])))
    return "".join(parts)


def html_for_node(root: NodeRow, children: Sequence[NodeRow]) -> str:
    title = plaintext_excerpt(parse_content_ast(root.content)) or "Untitled"

    def walk(parent_id: str) -> str:
        items = []
        for child in (row for row in children if row.parent_id == parent_id and row.is_active):
            items.append(f"<li>{_html_inline(child.content)}{walk(child.id)}</li>")
        return f"<ul>{''.join(items)}</ul>" if items else ""

    return (
        "<!doctype html><html><head><meta charset=\"utf-8\">"
        f"<title>{escape(title)}</title></head><body><main><h1>{escape(title)}</h1>"
        f"{walk(root.id)}</main></body></html>\n"
    )


def _latex_escape(value: str) -> str:
    replacements = {"\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#", "_": r"\_", "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}"}
    return "".join(replacements.get(char, char) for char in value)


def latex_for_node(root: NodeRow, children: Sequence[NodeRow]) -> str:
    title = plaintext_excerpt(parse_content_ast(root.content)) or "Untitled"
    lines = [r"\documentclass{article}", r"\usepackage[utf8]{inputenc}", r"\begin{document}", rf"\section*{{{_latex_escape(title)}}}", r"\begin{itemize}"]

    def walk(parent_id: str, depth: int) -> None:
        for child in (row for row in children if row.parent_id == parent_id and row.is_active):
            lines.append("  " * depth + rf"\item {_latex_escape(plaintext_excerpt(parse_content_ast(child.content)))}")
            walk(child.id, depth + 1)

    walk(root.id, 0)
    lines.extend([r"\end{itemize}", r"\end{document}", ""])
    return "\n".join(lines)


def _docx_runs(content: str | Sequence[Any] | None) -> str:
    runs: list[str] = []
    for token in parse_content_ast(content):
        if token.get("type") == "text":
            marks = set(token.get("marks") or ())
            props = "".join(f"<w:{mark}/>" for mark in ("b", "i", "strike") if {"b": "bold", "i": "italic", "strike": "strike"}[mark] in marks)
            if "highlight" in marks:
                props += '<w:highlight w:val="yellow"/>'
            if "code" in marks:
                props += '<w:rFonts w:ascii="Monospace" w:hAnsi="Monospace"/>'
            text = str(token.get("text") or "")
            runs.append(f"<w:r>{f'<w:rPr>{props}</w:rPr>' if props else ''}<w:t xml:space=\"preserve\">{xml_escape(text)}</w:t></w:r>")
        else:
            text = serialize_inline([token])
            runs.append(f"<w:r><w:t xml:space=\"preserve\">{xml_escape(text)}</w:t></w:r>")
    return "".join(runs)


def docx_for_node(root: NodeRow, children: Sequence[NodeRow]) -> bytes:
    title = plaintext_excerpt(parse_content_ast(root.content)) or "Untitled"
    paragraphs = [f'<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>{xml_escape(title)}</w:t></w:r></w:p>']
    for child in (row for row in children if row.is_active):
        depth = 0
        parent = child.parent_id
        while parent != root.id and parent is not None:
            depth += 1
            parent = next((row.parent_id for row in children if row.id == parent), None)
        paragraphs.append(
            f'<w:p><w:pPr><w:ind w:left="{depth * 360}"/></w:pPr>{_docx_runs(child.content)}</w:p>'
        )
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        + "".join(paragraphs)
        + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>'
    )
    styles = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>'
        "</w:styles>"
    )
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            "</Types>",
        )
        archive.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            "</Relationships>",
        )
        archive.writestr("word/document.xml", document)
        archive.writestr("word/styles.xml", styles)
    return output.getvalue()


def csv_for_node(root: NodeRow, children: Sequence[NodeRow]) -> str:
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(("id", "parentId", "isClass", "isEmbedded", "displayName", "contentAst", "classIds"))
    for row in (root, *children):
        writer.writerow(
            (
                row.id,
                row.parent_id or "",
                int(row.is_class),
                int(row.is_embedded),
                plaintext_excerpt(parse_content_ast(row.content)),
                row.content,
                json.dumps(list(row.class_ids)),
            )
        )
    return output.getvalue()


def _node_refs(value: Any) -> list[str]:
    if isinstance(value, list):
        return [ref for item in value for ref in _node_refs(item)]
    if isinstance(value, dict):
        refs = [value["nodeId"]] if isinstance(value.get("nodeId"), str) else []
        return refs + [ref for item in value.values() for ref in _node_refs(item)]
    return []


def _archive_edges(row: NodeRow, properties: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    edges: list[dict[str, Any]] = []
    for token in parse_content_ast(row.content):
        kind = token.get("type")
        if kind == "mention":
            edges.append({"kind": "mention", "targetNodeId": token.get("targetNodeId")})
        elif kind == "embed_ref":
            edges.append({"kind": "embed", "targetNodeId": token.get("nodeId")})
        elif kind == "class_link":
            edges.append({"kind": "class", "classId": token.get("classId")})
        elif kind == "asset_ref":
            edges.append({"kind": "asset", "assetId": token.get("assetId")})
    for prop in properties:
        for target in _node_refs(prop.get("value")):
            edges.append({"kind": "property", "schemaId": prop.get("schemaId"), "targetNodeId": target})
    return edges


def json_archive_for_node(
    root: NodeRow,
    children: Sequence[NodeRow],
    properties: Mapping[str, Sequence[Mapping[str, Any]]],
    *,
    now: str | None = None,
) -> str:
    rows = (root, *children)
    records = []
    for row in rows:
        props = properties.get(row.id, ())
        records.append(
            {
                "id": row.id,
                "isClass": row.is_class,
                "isEmbedded": row.is_embedded,
                "parentId": row.parent_id,
                "displayName": plaintext_excerpt(parse_content_ast(row.content)),
                "contentAst": parse_content_ast(row.content),
                "classIds": list(row.class_ids),
                "properties": list(props),
                "children": [child.id for child in children if child.parent_id == row.id and child.is_active],
                "edges": _archive_edges(row, props),
                "coverAssetId": row.cover_asset_id,
                "bannerAssetId": row.banner_asset_id,
                "aliasedNodeId": row.aliased_node_id,
            }
        )
    generated_at = now or datetime.now(UTC).isoformat().replace("+00:00", "Z")
    return json.dumps({"format": "notees-json-archive", "version": 2, "generatedAt": generated_at, "nodes": records}, ensure_ascii=False, indent=2) + "\n"


def _remap(value: Any, ids: Mapping[str, str]) -> Any:
    if isinstance(value, list):
        return [_remap(item, ids) for item in value]
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for key, item in value.items():
            if key in {"nodeId", "targetNodeId", "classId", "parentId", "afterId", "beforeId", "assetId", "aliasedNodeId", "coverAssetId", "bannerAssetId"} and isinstance(item, str):
                result[key] = ids.get(item, item)
            else:
                result[key] = _remap(item, ids)
        return result
    return value


def json_archive_import_envelopes(
    text: str,
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    clock: Clock,
) -> list[RelayEnvelope]:
    """Import the version-2 view archive with fresh identities and fresh envelopes."""
    body = json.loads(text)
    if not isinstance(body, dict) or body.get("format") != "notees-json-archive" or body.get("version") != 2:
        raise ValueError("Expected a version-2 Notees JSON archive")
    rows = body.get("nodes")
    if not isinstance(rows, list) or not rows or any(not isinstance(row, dict) or not isinstance(row.get("id"), str) for row in rows):
        raise ValueError("The JSON archive has no valid nodes")
    ids = {row["id"]: new_uuid7() for row in rows}
    after: dict[str, str] = {}
    for row in rows:
        previous: str | None = None
        for child in row.get("children", []):
            if isinstance(child, str) and child in ids:
                if previous is not None:
                    after[child] = previous
                previous = child
    envelopes: list[RelayEnvelope] = []
    deferred: list[RelayEnvelope] = []
    for row in rows:
        schema_indices: dict[str, int] = {}
        old_id = row["id"]
        node_id = ids[old_id]
        parent = row.get("parentId")
        parent_id = ids.get(parent) if isinstance(parent, str) else None
        content = _remap(row.get("contentAst", []), ids)
        if row.get("isClass"):
            payload: dict[str, Any] = {"classId": node_id, "contentAst": content}
            op_type = "class.create"
        else:
            payload = {
                "objectId": node_id,
                "parentId": parent_id,
                "isEmbedded": bool(row.get("isEmbedded", True)),
                "contentAst": content,
                "classIds": _remap(row.get("classIds", []), ids),
            }
            if old_id in after:
                payload["afterId"] = ids[after[old_id]]
            op_type = "object.create"
        envelopes.append(
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type=op_type,
                payload=payload,
                clock=clock,
                affected_node_ids=(node_id, parent_id) if parent_id is not None else (node_id,),
            )
        )
        for prop in row.get("properties", []):
            if not isinstance(prop, dict) or not isinstance(prop.get("schemaId"), str):
                continue
            schema_id = prop["schemaId"]
            index = schema_indices.get(schema_id, 0)
            schema_indices[schema_id] = index + 1
            deferred.append(
                property_set_envelope(
                    workspace_id=workspace_id,
                    actor_id=actor_id,
                    device_id=device_id,
                    node_id=node_id,
                    schema_id=schema_id,
                    idx=index,
                    value=_remap(prop.get("value"), ids),
                    metadata=_remap(prop.get("metadata"), ids) if isinstance(prop.get("metadata"), dict) else None,
                    clock=clock,
                )
            )
        updates = {
            key: ids.get(row[key], row[key])
            for key in ("coverAssetId", "bannerAssetId", "aliasedNodeId")
            if isinstance(row.get(key), str)
        }
        if updates:
            deferred.append(
                new_envelope(
                    workspace_id=workspace_id,
                    actor_id=actor_id,
                    device_id=device_id,
                    op_type="object.update",
                    payload={"objectId": node_id, **updates},
                    clock=clock,
                    affected_node_ids=(node_id,),
                )
            )
    return [*envelopes, *deferred]


class _HtmlImport(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.lines: list[str] = []
        self.current = ""
        self.prefix = ""
        self.list_depth = 0

    def handle_starttag(self, tag: str, _attrs: list[tuple[str, str | None]]) -> None:
        if tag == "ul" or tag == "ol":
            self.list_depth += 1
        if tag in {"h1", "h2", "h3", "p", "li"}:
            self._flush()
            self.prefix = "# " if tag == "h1" else "  " * max(0, self.list_depth - 1) + "- " if tag == "li" else ""

    def handle_endtag(self, tag: str) -> None:
        if tag in {"h1", "h2", "h3", "p", "li"}:
            self._flush()
        if tag in {"ul", "ol"}:
            self.list_depth = max(0, self.list_depth - 1)

    def handle_data(self, data: str) -> None:
        self.current += data

    def _flush(self) -> None:
        text = " ".join(self.current.split())
        if text:
            self.lines.append(self.prefix + text)
        self.current = ""
        self.prefix = ""


def html_import_envelopes(text: str, **kwargs: Any) -> list[RelayEnvelope]:
    parser = _HtmlImport()
    parser.feed(text)
    parser._flush()
    return markdown_import_envelopes("\n".join(parser.lines), **kwargs)


def docx_import_envelopes(data: bytes, **kwargs: Any) -> list[RelayEnvelope]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        xml = archive.read("word/document.xml")
    root = ElementTree.fromstring(xml)
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    lines = []
    for paragraph in root.findall(".//w:body/w:p", ns):
        text = "".join(node.text or "" for node in paragraph.findall(".//w:t", ns))
        if not text.strip():
            continue
        style = paragraph.find("./w:pPr/w:pStyle", ns)
        is_title = style is not None and style.get(f"{{{ns['w']}}}val") == "Title"
        indent = paragraph.find("./w:pPr/w:ind", ns)
        left = int(indent.get(f"{{{ns['w']}}}left", "0")) if indent is not None else 0
        lines.append("# " + text if is_title else "  " * (left // 360) + "- " + text)
    return markdown_import_envelopes("\n".join(lines), **kwargs)


def latex_import_envelopes(text: str, **kwargs: Any) -> list[RelayEnvelope]:
    lines = []
    for raw in text.splitlines():
        stripped = raw.strip()
        section = re.match(r"\\section\*?\{(.+)\}", stripped)
        if section:
            lines.append("# " + section.group(1))
        elif stripped.startswith("\\item"):
            lines.append("- " + stripped.removeprefix("\\item").strip())
    return markdown_import_envelopes("\n".join(lines), **kwargs)


def export_document(
    format_id: str,
    *,
    root: NodeRow,
    children: Sequence[NodeRow],
    properties: Mapping[str, Sequence[Mapping[str, Any]]],
    path: Path,
) -> None:
    """Write one registered export format to the chosen local path."""
    if format_id == "markdown":
        path.write_text(markdown_for_node(root, children), encoding="utf-8")
    elif format_id == "html":
        path.write_text(html_for_node(root, children), encoding="utf-8")
    elif format_id == "latex":
        path.write_text(latex_for_node(root, children), encoding="utf-8")
    elif format_id == "docx":
        path.write_bytes(docx_for_node(root, children))
    elif format_id == "csv":
        path.write_text(csv_for_node(root, children), encoding="utf-8")
    elif format_id == "json":
        path.write_text(json_archive_for_node(root, children, properties), encoding="utf-8")
    elif format_id == "pdf":
        from notees_gtk.ui.transfer_pdf import pdf_for_node

        pdf_for_node(root, children, path)
    else:
        raise ValueError(f"Unsupported export format: {format_id}")
