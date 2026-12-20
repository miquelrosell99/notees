"""Deterministic breadth-first graph neighborhoods for the local graph view."""

from __future__ import annotations

from collections import deque
from dataclasses import replace

from notees_gtk.core.graph.model import GraphTopology

__all__ = ["focus_topology"]


def focus_topology(topology: GraphTopology, root_id: str, depth: int) -> GraphTopology:
    """Return the undirected neighborhood within ``depth`` edges of ``root_id``.

    An isolated root remains visible. A root outside the topology produces an
    empty projection; nodes, edges, and adjacency always use deterministic id
    order so the layout does not depend on the source row order.
    """
    if depth < 1:
        raise ValueError("Graph focus depth must be at least 1")
    nodes_by_id = {node.id: node for node in topology.nodes}
    if root_id not in nodes_by_id:
        return GraphTopology(nodes=(), edges=())

    adjacency: dict[str, set[str]] = {node_id: set() for node_id in nodes_by_id}
    for edge in topology.edges:
        adjacency[edge.source].add(edge.target)
        adjacency[edge.target].add(edge.source)

    distances = {root_id: 0}
    queue = deque([root_id])
    while queue:
        node_id = queue.popleft()
        distance = distances[node_id]
        if distance == depth:
            continue
        for neighbor in sorted(adjacency[node_id]):
            if neighbor not in distances:
                distances[neighbor] = distance + 1
                queue.append(neighbor)

    edges = tuple(
        sorted(
            (edge for edge in topology.edges if edge.source in distances and edge.target in distances),
            key=lambda edge: (edge.kind, edge.source, edge.target),
        )
    )
    degrees = dict.fromkeys(distances, 0)
    for edge in edges:
        degrees[edge.source] += 1
        degrees[edge.target] += 1
    nodes = tuple(
        replace(nodes_by_id[node_id], degree=degrees[node_id])
        for node_id in sorted(distances)
    )
    return GraphTopology(nodes=nodes, edges=edges)
