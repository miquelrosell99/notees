"""Query preview executes plain and aggregate draft arms."""

from __future__ import annotations

from notees_gtk.core.query.execute import AggregateResult, QueryResult
from notees_gtk.ui.query_preview import query_preview_text


def test_plain_preview_counts_and_names_results() -> None:
    text = query_preview_text(
        {},
        run_query=lambda _raw: QueryResult(ids=("a", "b"), rows=()),
        run_aggregate=lambda _raw: AggregateResult(columns=(), rows=()),
        title_for=lambda node_id: node_id.upper(),
    )
    assert text == "2 matching nodes · A, B"


def test_aggregate_preview_counts_groups() -> None:
    text = query_preview_text(
        {"aggregation": {"dimensions": [], "measures": []}},
        run_query=lambda _raw: QueryResult(ids=(), rows=()),
        run_aggregate=lambda _raw: AggregateResult(columns=("count",), rows=((1,),)),
        title_for=lambda node_id: node_id,
    )
    assert text == "1 aggregate group"
