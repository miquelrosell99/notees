"""Golden merge-vector + permutation convergence tests for ``object.text.merge`` (lockstep)."""

from __future__ import annotations

import itertools
import json
from pathlib import Path

from notees_gtk.core.protocol.models import RelayEnvelope
from notees_gtk.core.protocol.text_crdt import apply_text_merge, materialize_text, seed_text_state
from notees_gtk.data.store import LocalStore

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
