"""Deterministic RGA sequence CRDT over inline content atoms (lockstep with ``packages/domain/src/text-crdt.ts``).

Unicode code points (with marks) + atomic rich tokens (mentions, class links,
embeds, …). Sibling insertions at one origin order by descending
``(lamport, replica, index)``; descendants follow their ancestor. Structural
``object.update`` writes splice against ``baseAst`` / ``baseAnchors`` in the
reserved ``SPLICE_LAMPORT_BASE + hlc.physical * 1000 + hlc.logical`` band so
``object.update`` and ``object.text.merge`` commute in any arrival order.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

TEXT_CRDT_STATE_VERSION = 1
SEED_REPLICA_ID = "00000000-0000-0000-0000-000000000000"
SPLICE_LAMPORT_BASE = 1_000_000_000_000_000

ElementId = tuple[int, str, int]
Atom = dict[str, Any]
ContentAst = list[dict[str, Any]]


@dataclass
class TextElement:
    id: ElementId
    origin: ElementId | None
    atom: Atom
    deleted: bool = False


@dataclass
class TextCrdtState:
    lamport: int
    base_ast: ContentAst
    base_anchors: list[ElementId]
    elements: list[TextElement]

    def to_json(self) -> str:
        return json.dumps(
            {
                "v": TEXT_CRDT_STATE_VERSION,
                "lamport": self.lamport,
                "baseAst": self.base_ast,
                "baseAnchors": [list(a) for a in self.base_anchors],
                "elements": [
                    {
                        "id": list(el.id),
                        "origin": list(el.origin) if el.origin is not None else None,
                        "atom": el.atom,
                        "deleted": el.deleted,
                    }
                    for el in self.elements
                ],
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )

    @classmethod
    def from_json(cls, raw: str) -> TextCrdtState:
        data = json.loads(raw)
        return cls(
            lamport=int(data["lamport"]),
            base_ast=data["baseAst"],
            base_anchors=[(int(a[0]), str(a[1]), int(a[2])) for a in data["baseAnchors"]],
            elements=[
                TextElement(
                    id=(int(e["id"][0]), str(e["id"][1]), int(e["id"][2])),
                    origin=None if e["origin"] is None else (int(e["origin"][0]), str(e["origin"][1]), int(e["origin"][2])),
                    atom=e["atom"],
                    deleted=bool(e["deleted"]),
                )
                for e in data["elements"]
            ],
        )


def element_key(eid: ElementId) -> str:
    return f"{eid[0]}:{eid[1]}:{eid[2]}"


def _same_marks(a: list[str] | None, b: list[str] | None) -> bool:
    return (a or []) == (b or [])


def same_text_atom(a: Atom, b: Atom) -> bool:
    if a["kind"] != b["kind"]:
        return False
    if a["kind"] == "text":
        return a["char"] == b["char"] and _same_marks(a.get("marks"), b.get("marks"))
    return json.dumps(a["token"], sort_keys=True, ensure_ascii=False) == json.dumps(
        b["token"], sort_keys=True, ensure_ascii=False
    )


def content_ast_to_atoms(ast: ContentAst) -> list[Atom]:
    atoms: list[Atom] = []
    for token in ast:
        if token["type"] == "text":
            marks = token.get("marks")
            for char in token["text"]:
                atom: Atom = {"kind": "text", "char": char}
                if marks:
                    atom["marks"] = list(marks)
                atoms.append(atom)
        else:
            atoms.append({"kind": "token", "token": token})
    return atoms


def seed_text_state(ast: ContentAst) -> TextCrdtState:
    elements: list[TextElement] = []
    anchors: list[ElementId] = []
    origin: ElementId | None = None
    for index, atom in enumerate(content_ast_to_atoms(ast)):
        eid: ElementId = (0, SEED_REPLICA_ID, index)
        elements.append(TextElement(id=eid, origin=origin, atom=atom))
        anchors.append(eid)
        origin = eid
    return TextCrdtState(lamport=0, base_ast=ast, base_anchors=anchors, elements=elements)


def order_text_elements(elements: list[TextElement]) -> list[TextElement]:
    """O(N log N) RGA linearization: descending-id sibling buckets + iterative pre-order DFS."""
    by_id = {element_key(el.id): el for el in elements}
    roots: list[TextElement] = []
    children: dict[str, list[TextElement]] = {}
    for el in elements:
        origin_key = element_key(el.origin) if el.origin is not None else None
        if origin_key is None or origin_key not in by_id:
            roots.append(el)
        else:
            children.setdefault(origin_key, []).append(el)

    roots.sort(key=lambda el: el.id, reverse=True)
    for bucket in children.values():
        bucket.sort(key=lambda el: el.id, reverse=True)

    out: list[TextElement] = []
    visited: set[str] = set()
    stack: list[TextElement] = list(reversed(roots))
    while stack:
        el = stack.pop()
        key = element_key(el.id)
        if key in visited:
            continue
        visited.add(key)
        out.append(el)
        for kid in reversed(children.get(key, ())):
            stack.append(kid)
    if len(out) < len(elements):
        for el in sorted(elements, key=lambda item: item.id, reverse=True):
            key = element_key(el.id)
            if key not in visited:
                visited.add(key)
                out.append(el)
    return out


def materialize_text(state: TextCrdtState) -> ContentAst:
    return materialize_ordered_elements(order_text_elements(state.elements))


def materialize_ordered_elements(ordered_live: list[TextElement]) -> ContentAst:
    out: ContentAst = []
    for el in ordered_live:
        if el.deleted:
            continue
        if el.atom["kind"] == "token":
            out.append(el.atom["token"])
            continue
        marks = el.atom.get("marks") or None
        if out and out[-1]["type"] == "text" and _same_marks(out[-1].get("marks"), marks):
            out[-1]["text"] += el.atom["char"]
        else:
            token: dict[str, Any] = {"type": "text", "text": el.atom["char"]}
            if marks:
                token["marks"] = list(marks)
            out.append(token)
    return out


def apply_text_merge(state: TextCrdtState | None, current_ast: ContentAst, payload: dict[str, Any], replica_id: str) -> TextCrdtState:
    st = state if state is not None else seed_text_state(current_ast)
    by_id = {element_key(el.id): el for el in st.elements}
    batch_lamport = int(payload["lamport"])
    lamport = max(st.lamport, batch_lamport)
    for edit in payload["edits"]:
        if edit["type"] == "delete":
            for target in edit["targets"]:
                el = by_id.get(element_key((int(target[0]), str(target[1]), int(target[2]))))
                if el is not None:
                    el.deleted = True
            continue
        raw_after = edit["after"]
        origin: ElementId | None = None if raw_after is None else (int(raw_after[0]), str(raw_after[1]), int(raw_after[2]))
        for index, atom in enumerate(edit["atoms"]):
            eid: ElementId = (batch_lamport, replica_id, index)
            key = element_key(eid)
            if key not in by_id:
                el = TextElement(id=eid, origin=origin, atom=atom)
                st.elements.append(el)
                by_id[key] = el
            origin = eid
    return TextCrdtState(
        lamport=lamport,
        base_ast=st.base_ast,
        base_anchors=st.base_anchors,
        elements=order_text_elements(st.elements),
    )


def _text_change_bounds(live: list[TextElement], next_atoms: list[Atom]) -> tuple[int, int]:
    prefix = 0
    while prefix < len(live) and prefix < len(next_atoms) and same_text_atom(live[prefix].atom, next_atoms[prefix]):
        prefix += 1
    suffix = 0
    while (
        suffix < len(live) - prefix
        and suffix < len(next_atoms) - prefix
        and same_text_atom(live[len(live) - 1 - suffix].atom, next_atoms[len(next_atoms) - 1 - suffix])
    ):
        suffix += 1
    return prefix, suffix


def build_text_merge_edits(state: TextCrdtState, next_ast: ContentAst) -> dict[str, Any]:
    """Build the minimal delete/insert script from live text to ``next_ast``."""
    live = [el for el in order_text_elements(state.elements) if not el.deleted]
    next_atoms = content_ast_to_atoms(next_ast)
    prefix, suffix = _text_change_bounds(live, next_atoms)
    edits: list[dict[str, Any]] = []
    removed = live[prefix : len(live) - suffix]
    if removed:
        edits.append({"type": "delete", "targets": [list(el.id) for el in removed]})
    inserted = next_atoms[prefix : len(next_atoms) - suffix]
    if inserted:
        edits.append(
            {
                "type": "insert",
                "after": list(live[prefix - 1].id) if prefix > 0 else None,
                "atoms": inserted,
            }
        )
    return {"lamport": state.lamport + 1, "edits": edits}


def build_text_splice(state: TextCrdtState, next_ast: ContentAst) -> dict[str, Any]:
    """Build the author-observed RGA splice from ``state``'s live text to ``next_ast``."""
    live = [el for el in order_text_elements(state.elements) if not el.deleted]
    next_atoms = content_ast_to_atoms(next_ast)
    prefix, suffix = _text_change_bounds(live, next_atoms)
    return {
        "prefixAnchors": [list(el.id) for el in live[:prefix]],
        "delete": [list(el.id) for el in live[prefix : len(live) - suffix]],
        "after": list(live[prefix - 1].id) if prefix > 0 else None,
        "atoms": next_atoms[prefix : len(next_atoms) - suffix],
        "suffixAnchors": [list(el.id) for el in live[len(live) - suffix :]] if suffix > 0 else [],
    }


def splice_text_update(
    state: TextCrdtState | None,
    current_ast: ContentAst,
    next_ast: ContentAst,
    replica_id: str,
    hlc_physical: int,
    hlc_logical: int,
    text_splice: dict[str, Any] | None = None,
) -> TextCrdtState:
    st = state if state is not None else seed_text_state(current_ast)
    by_id = {element_key(el.id): el for el in st.elements}
    lamport = SPLICE_LAMPORT_BASE + hlc_physical * 1000 + hlc_logical

    if text_splice is not None:
        for raw_target in text_splice["delete"]:
            el = by_id.get(element_key((int(raw_target[0]), str(raw_target[1]), int(raw_target[2]))))
            if el is not None:
                el.deleted = True
        inserted_ids: list[ElementId] = []
        raw_after = text_splice["after"]
        origin: ElementId | None = None if raw_after is None else (int(raw_after[0]), str(raw_after[1]), int(raw_after[2]))
        for offset, atom in enumerate(text_splice["atoms"]):
            eid: ElementId = (lamport, replica_id, offset)
            if element_key(eid) not in by_id:
                el = TextElement(id=eid, origin=origin, atom=atom)
                st.elements.append(el)
                by_id[element_key(eid)] = el
            inserted_ids.append(eid)
            origin = eid
        anchors = (
            [(int(a[0]), str(a[1]), int(a[2])) for a in text_splice["prefixAnchors"]]
            + inserted_ids
            + [(int(a[0]), str(a[1]), int(a[2])) for a in text_splice["suffixAnchors"]]
        )
    else:
        base_atoms = content_ast_to_atoms(st.base_ast)
        next_atoms = content_ast_to_atoms(next_ast)

        prefix = 0
        while prefix < len(base_atoms) and prefix < len(next_atoms) and same_text_atom(base_atoms[prefix], next_atoms[prefix]):
            prefix += 1
        suffix = 0
        while (
            suffix < len(base_atoms) - prefix
            and suffix < len(next_atoms) - prefix
            and same_text_atom(base_atoms[len(base_atoms) - 1 - suffix], next_atoms[len(next_atoms) - 1 - suffix])
        ):
            suffix += 1

        for i in range(prefix, len(base_atoms) - suffix):
            el = by_id.get(element_key(st.base_anchors[i]))
            if el is not None:
                el.deleted = True

        inserted_ids = []
        origin = st.base_anchors[prefix - 1] if prefix > 0 else None
        for offset, atom in enumerate(next_atoms[prefix : len(next_atoms) - suffix]):
            eid = (lamport, replica_id, offset)
            if element_key(eid) not in by_id:
                el = TextElement(id=eid, origin=origin, atom=atom)
                st.elements.append(el)
                by_id[element_key(eid)] = el
            inserted_ids.append(eid)
            origin = eid

        anchors = st.base_anchors[:prefix] + inserted_ids + (st.base_anchors[len(base_atoms) - suffix :] if suffix > 0 else [])
    return TextCrdtState(
        lamport=st.lamport,
        base_ast=next_ast,
        base_anchors=anchors,
        elements=order_text_elements(st.elements),
    )
