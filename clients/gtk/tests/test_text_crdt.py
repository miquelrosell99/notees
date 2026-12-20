"""Golden merge-vector + permutation convergence tests for ``object.text.merge`` (lockstep)."""

from __future__ import annotations

import itertools
import json
from pathlib import Path

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.protocol.text_crdt import apply_text_merge, materialize_text, seed_text_state
from notees_gtk.data.store import LocalStore
from notees_gtk.ui.editor_ops import merge_text_envelope

FIXTURE = json.loads(
    (Path(__file__).resolve().parent / "fixtures" / "wire" / "object-text-merge.json").read_text(encoding="utf-8")
)


def _dump_text_crdt(store: LocalStore, node_id: str) -> str:
    header = store._conn.execute(
        "SELECT lamport, base_ast, base_anchors FROM node_text_crdt_state WHERE node_id = ?", (node_id,)
    ).fetchone()
    elements = store._conn.execute(
        "SELECT elem_key, origin_key, atom_json, deleted, origin_known FROM node_text_crdt "
        "WHERE node_id = ? ORDER BY elem_key",
        (node_id,),
    ).fetchall()
    return json.dumps({"header": header, "elements": elements}, separators=(",", ":"))


def test_golden_merge_vectors_converge_across_every_permutation(tmp_path: Path) -> None:
    by_node: dict[str, list[RelayEnvelope]] = {}
    for raw in FIXTURE["envelopes"]:
        env = RelayEnvelope.model_validate(raw)
        by_node.setdefault(str(env.payload["objectId"]), []).append(env)

    for node_id, envelopes in by_node.items():
        create, *merges = envelopes
        expected = FIXTURE["expectedContent"][node_id]
        created_ast = create.payload.get("contentAst") or []
        reference_state: str | None = None
        for idx, order in enumerate(itertools.permutations(merges)):
            store = LocalStore(tmp_path / f"perm-{node_id}-{idx}.db")
            try:
                store.apply_remote(create)
                for env in order:
                    store.apply_remote(env)
                row = store.node(create.workspace_id, node_id)
                assert row is not None
                assert json.loads(row.content) == expected
                state_dump = _dump_text_crdt(store, node_id)
                if reference_state is None:
                    reference_state = state_dump
                else:
                    assert state_dump == reference_state

                pure = seed_text_state(created_ast)
                for env in order:
                    pure = apply_text_merge(pure, materialize_text(pure), env.payload, env.id)
                assert materialize_text(pure) == expected
            finally:
                store.close()


def test_structural_update_and_merge_commute(tmp_path: Path) -> None:
    create, merge_a, *_ = [RelayEnvelope.model_validate(raw) for raw in FIXTURE["envelopes"][:3]]
    store_a = LocalStore(tmp_path / "a.db")
    store_b = LocalStore(tmp_path / "b.db")
    try:
        for store in (store_a, store_b):
            store.apply_remote(create)
        store_a.apply_remote(merge_a)
        store_b.apply_remote(merge_a)
        row = store_a.node(create.workspace_id, str(create.payload["objectId"]))
        assert row is not None
        assert json.loads(row.content) == [{"type": "text", "text": "Hello beautiful world"}]
    finally:
        store_a.close()
        store_b.close()


def test_author_merge_diffs_converge_without_duplicated_text(tmp_path: Path) -> None:
    """Independent typing must merge both edits regardless of relay delivery order."""
    create = RelayEnvelope.model_validate(FIXTURE["envelopes"][0])
    node_id = str(create.payload["objectId"])
    store_a = LocalStore(tmp_path / "author-a.db")
    store_b = LocalStore(tmp_path / "author-b.db")
    try:
        for store in (store_a, store_b):
            store.apply_remote(create)

        next_a = [{"type": "text", "text": "Hello world from A"}]
        next_b = [{"type": "text", "text": "Hello world from B"}]
        diff_a = store_a.build_text_merge_edits(node_id, next_a)
        diff_b = store_b.build_text_merge_edits(node_id, next_b)
        assert diff_a is not None and diff_b is not None
        assert len(diff_a["edits"]) == 1 and diff_a["edits"][0]["type"] == "insert"
        assert len(diff_b["edits"]) == 1 and diff_b["edits"][0]["type"] == "insert"
        merge_a = merge_text_envelope(
            workspace_id=create.workspace_id,
            actor_id="author-a",
            device_id="device-a",
            node_id=node_id,
            lamport=diff_a["lamport"],
            edits=diff_a["edits"],
            clock=Clock("device-a"),
        )
        merge_b = merge_text_envelope(
            workspace_id=create.workspace_id,
            actor_id="author-b",
            device_id="device-b",
            node_id=node_id,
            lamport=diff_b["lamport"],
            edits=diff_b["edits"],
            clock=Clock("device-b"),
        )
        store_a.apply_remote(merge_a)
        store_b.apply_remote(merge_b)
        store_a.apply_remote(merge_b)
        store_b.apply_remote(merge_a)

        row_a = store_a.node(create.workspace_id, node_id)
        row_b = store_b.node(create.workspace_id, node_id)
        assert row_a is not None and row_b is not None
        assert row_a.content == row_b.content
        merged = json.loads(row_a.content)
        assert merged[0]["text"].startswith("Hello world")
        assert merged[0]["text"].count("from A") == 1
        assert merged[0]["text"].count("from B") == 1
    finally:
        store_a.close()
        store_b.close()


def test_merge_diff_handles_replacement_and_class_fallback(tmp_path: Path) -> None:
    """Typing replacements use anchored deletes; class rows never enter the merge path."""
    create = RelayEnvelope.model_validate(FIXTURE["envelopes"][0])
    node_id = str(create.payload["objectId"])
    store = LocalStore(tmp_path / "replacement.db")
    try:
        store.apply_remote(create)
        next_ast = [{"type": "text", "text": "Hello cosmos planet"}]
        diff = store.build_text_merge_edits(node_id, next_ast)
        assert diff is not None
        assert [edit["type"] for edit in diff["edits"]] == ["delete", "insert"]
        assert diff["edits"][1]["after"] is not None
        unchanged = store.build_text_merge_edits(node_id, json.loads(str(store.node(create.workspace_id, node_id).content)))
        assert unchanged is not None and unchanged["edits"] == []
        store._conn.execute("UPDATE nodes SET is_class = 1 WHERE id = ?", (node_id,))
        assert store.build_text_merge_edits(node_id, next_ast) is None
        assert store.build_text_merge_edits("missing", next_ast) is None
    finally:
        store.close()
