"""Graph focus pins neighborhood boundaries, isolated roots, and ordering."""

from __future__ import annotations

import pytest

from notees_gtk.core.graph.focus import focus_topology
from notees_gtk.core.graph.model import GraphEdge, GraphNode, GraphTopology


def _node(node_id: str) -> GraphNode:
    return GraphNode(
        id=node_id,
        is_class=False,
        parent_id=None,
        class_ids=(),
        color=None,
        icon=None,
        created_at=None,
        degree=99,
    )


def _topology() -> GraphTopology:
    return GraphTopology(
        nodes=tuple(_node(node_id) for node_id in ("root", "a", "b", "c", "far", "isolated")),
        edges=(
            GraphEdge(source="root", target="a", kind="mention", weight=2, created_at=None),
            GraphEdge(source="a", target="b", kind="parent", weight=1, created_at=None),
            GraphEdge(source="b", target="c", kind="tag", weight=1, created_at=None),
            GraphEdge(source="c", target="far", kind="class", weight=1, created_at=None),
        ),
    )


def test_depth_bounds_every_shortest_path_and_recomputes_degree() -> None:
    focused = focus_topology(_topology(), "root", 2)

    assert [node.id for node in focused.nodes] == ["a", "b", "root"]
    assert {node.id: node.degree for node in focused.nodes} == {"root": 1, "a": 2, "b": 1}
    assert [(edge.kind, edge.source, edge.target) for edge in focused.edges] == [
        ("mention", "root", "a"),
        ("parent", "a", "b"),
    ]


def test_reverse_edges_are_traversable_and_boundary_edges_are_excluded() -> None:
    focused = focus_topology(_topology(), "c", 2)

    assert {node.id for node in focused.nodes} == {"a", "b", "c", "far"}
    assert all({edge.source, edge.target} <= {node.id for node in focused.nodes} for edge in focused.edges)


def test_isolated_root_stays_visible_and_missing_root_is_empty() -> None:
    isolated = focus_topology(_topology(), "isolated", 3)
    assert [node.id for node in isolated.nodes] == ["isolated"]
    assert isolated.nodes[0].degree == 0
    assert isolated.edges == ()
    assert focus_topology(_topology(), "missing", 1) == GraphTopology(nodes=(), edges=())


def test_invalid_depth_cannot_render_a_deceptively_empty_graph() -> None:
    with pytest.raises(ValueError, match="at least 1"):
        focus_topology(_topology(), "root", 0)
