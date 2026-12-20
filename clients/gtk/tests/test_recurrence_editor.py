"""RR5 editor formatting and metadata regressions."""

from __future__ import annotations

from notees_gtk.core.protocol.recurrence import parse_recurrence_rule
from notees_gtk.ui.recurrence_editor import recurrence_metadata, recurrence_summary, recurrence_text


def test_rule_round_trip_and_summary() -> None:
    rule = parse_recurrence_rule("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;COUNT=4")
    assert recurrence_text(rule) == "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;COUNT=4"
    assert recurrence_summary(rule) == "Weekly every 2 on MO,FR · 4 occurrences"


def test_metadata_preserves_completion_and_validates_exdates() -> None:
    metadata = recurrence_metadata(
        {"completedOccurrences": ["2026-12-01"], "exdates": ["2026-12-02"]},
        exdates="2026-12-03, 2026-12-04",
        until="2026-12-31",
    )
    assert metadata == {
        "completedOccurrences": ["2026-12-01"],
        "exdates": ["2026-12-03", "2026-12-04"],
        "until": "2026-12-31",
    }
    cleared = recurrence_metadata(metadata, exdates="", until="")
    assert cleared == {"completedOccurrences": ["2026-12-01"]}
