"""Headless query-builder preview summaries."""

from __future__ import annotations

from collections.abc import Callable

from notees_gtk.core.query.execute import AggregateResult, QueryResult

__all__ = ["query_preview_text"]


def query_preview_text(
    raw_ast: object,
    *,
    run_query: Callable[[object], QueryResult],
    run_aggregate: Callable[[object], AggregateResult],
    title_for: Callable[[str], str],
) -> str:
    """Run the current draft and summarize groups or matching nodes."""
    if isinstance(raw_ast, dict) and raw_ast.get("aggregation") is not None:
        result = run_aggregate(raw_ast)
        count = len(result.rows)
        return f"{count} aggregate group{'s' if count != 1 else ''}"
    plain = run_query(raw_ast)
    count = len(plain.ids)
    noun = "node" if count == 1 else "nodes"
    examples = [title_for(node_id) for node_id in plain.ids[:3]]
    suffix = f" · {', '.join(examples)}" if examples else ""
    return f"{count} matching {noun}{suffix}"
