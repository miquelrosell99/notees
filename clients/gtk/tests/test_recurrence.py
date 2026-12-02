"""Recurrence RR5 port parity (``packages/domain/src/recurrence.ts``).

The expansion/parse cases mirror the TS reference suite
(``packages/domain/test/recurrence.test.ts``) case-for-case on the shared
semantics — same anchors, same windows, same expected day lists — so a
drift in either implementation fails loudly here.
"""

from __future__ import annotations

import pytest

from notees_gtk.core.protocol.recurrence import (
    RECURRENCE_WEEKDAYS,
    RecurrenceParseError,
    RecurrenceRule,
    RecurrenceSeries,
    completed_occurrences_of,
    exdates_of,
    occurrence_isos,
    occurs_on_day,
    parse_recurrence_rule,
    recurrence_series_of,
    until_of,
)


def expand(rule: RecurrenceRule, anchor: str, from_iso: str, to_iso: str, **series_kwargs: object) -> list[str]:
    return occurrence_isos(RecurrenceSeries(rule=rule, anchor_iso=anchor, **series_kwargs), from_iso, to_iso)  # type: ignore[arg-type]


class TestParse:
    def test_canonical_forms(self) -> None:
        assert parse_recurrence_rule("RRULE:FREQ=WEEKLY") == RecurrenceRule(freq="weekly", interval=1)
        assert parse_recurrence_rule("RRULE:FREQ=DAILY;INTERVAL=3") == RecurrenceRule(freq="daily", interval=3)
        assert parse_recurrence_rule("RRULE:FREQ=YEARLY;UNTIL=20280229") == RecurrenceRule(
            freq="yearly", interval=1, until="2028-02-29"
        )

    def test_normalizes_unsorted_lists(self) -> None:
        assert parse_recurrence_rule("RRULE:FREQ=WEEKLY;BYDAY=FR,MO,TU").byday == ("MO", "TU", "FR")
        assert parse_recurrence_rule("RRULE:FREQ=MONTHLY;BYMONTHDAY=15,3").bymonthday == (3, 15)

    def test_accepts_explicit_interval_one_and_whitespace(self) -> None:
        assert parse_recurrence_rule("RRULE:FREQ=DAILY;INTERVAL=1") == RecurrenceRule(freq="daily", interval=1)
        assert parse_recurrence_rule("  RRULE:FREQ=WEEKLY  ") == RecurrenceRule(freq="weekly", interval=1)

    @pytest.mark.parametrize(
        "bad",
        [
            "daily",  # the retired legacy grammar
            "whenever",
            "RRULE:",
            "RRULE:FREQ=HOURLY",
            "RRULE:INTERVAL=2;FREQ=DAILY",  # keys out of canonical order
            "RRULE:FREQ=DAILY;FREQ=DAILY",  # duplicate key
            "RRULE:FREQ=DAILY;COUNT=3;UNTIL=20261010",  # mutually exclusive
            "RRULE:FREQ=DAILY;UNTIL=20261010;COUNT=3",
            "RRULE:FREQ=WEEKLY;BYDAY=XX",
            "RRULE:FREQ=MONTHLY;BYMONTHDAY=32",
            "RRULE:FREQ=DAILY;INTERVAL=0",
            "RRULE:FREQ=DAILY;INTERVAL=1000",
            "RRULE:FREQ=DAILY;UNTIL=20261301",  # not a real calendar day
            "RRULE:FREQ=DAILY;BYSETPOS=1",  # outside the subset
            "RRULE:FREQ=DAILY;WKST=MO",
        ],
    )
    def test_rejection_corpus(self, bad: str) -> None:
        with pytest.raises(RecurrenceParseError):
            parse_recurrence_rule(bad)

    def test_rejects_non_strings(self) -> None:
        with pytest.raises(RecurrenceParseError):
            parse_recurrence_rule(42)
        with pytest.raises(RecurrenceParseError):
            parse_recurrence_rule({"nodeId": "00000000-0000-0000-0000-000000000000"})


class TestExpansion:
    def test_daily_across_a_month_boundary(self) -> None:
        assert expand(RecurrenceRule(freq="daily", interval=1), "2026-10-30", "2026-10-30", "2026-11-02") == [
            "2026-10-30",
            "2026-10-31",
            "2026-11-01",
            "2026-11-02",
        ]

    def test_daily_interval_anchor_is_occurrence_one(self) -> None:
        assert expand(RecurrenceRule(freq="daily", interval=3), "2026-10-01", "2026-10-01", "2026-10-10") == [
            "2026-10-01",
            "2026-10-04",
            "2026-10-07",
            "2026-10-10",
        ]

    def test_weekly_without_byday_recurs_on_the_anchor_weekday(self) -> None:
        # Anchor Wednesday 2026-10-07; the window starts on the Monday before.
        assert expand(RecurrenceRule(freq="weekly", interval=1), "2026-10-07", "2026-10-05", "2026-10-19") == [
            "2026-10-07",
            "2026-10-14",
        ]

    def test_weekly_byday(self) -> None:
        assert expand(
            RecurrenceRule(freq="weekly", interval=1, byday=("MO", "FR")), "2026-10-05", "2026-10-05", "2026-10-18"
        ) == ["2026-10-05", "2026-10-09", "2026-10-12", "2026-10-16"]

    def test_weekly_interval_two_skips_whole_weeks(self) -> None:
        assert expand(
            RecurrenceRule(freq="weekly", interval=2, byday=("MO", "FR")), "2026-10-05", "2026-10-05", "2026-10-31"
        ) == ["2026-10-05", "2026-10-09", "2026-10-19", "2026-10-23"]

    def test_monthly_skips_months_lacking_the_day(self) -> None:
        assert expand(RecurrenceRule(freq="monthly", interval=1), "2026-01-31", "2026-01-31", "2026-06-30") == [
            "2026-01-31",
            "2026-03-31",
            "2026-05-31",
        ]

    def test_monthly_bymonthday_across_february(self) -> None:
        assert expand(
            RecurrenceRule(freq="monthly", interval=1, bymonthday=(3,)), "2025-12-03", "2025-12-01", "2026-03-31"
        ) == ["2025-12-03", "2026-01-03", "2026-02-03", "2026-03-03"]

    def test_yearly_feb_29_never_clamped(self) -> None:
        assert expand(RecurrenceRule(freq="yearly", interval=1), "2024-02-29", "2023-01-01", "2028-12-31") == [
            "2024-02-29",
            "2028-02-29",
        ]

    def test_count_ends_after_n_generated_occurrences(self) -> None:
        assert expand(RecurrenceRule(freq="daily", interval=1, count=3), "2026-10-01", "2026-10-01", "2026-11-30") == [
            "2026-10-01",
            "2026-10-02",
            "2026-10-03",
        ]

    def test_count_counts_every_byday_occurrence_in_order(self) -> None:
        assert expand(
            RecurrenceRule(freq="weekly", interval=1, byday=("MO", "FR"), count=5),
            "2026-10-05",
            "2026-10-01",
            "2026-11-30",
        ) == ["2026-10-05", "2026-10-09", "2026-10-12", "2026-10-16", "2026-10-19"]

    def test_count_bookkeeping_across_a_skipped_window(self) -> None:
        # The occurrences before the window consume COUNT indices.
        assert expand(RecurrenceRule(freq="daily", interval=1, count=5), "2026-10-01", "2026-10-04", "2026-11-30") == [
            "2026-10-04",
            "2026-10-05",
        ]

    def test_until_is_inclusive(self) -> None:
        assert expand(
            RecurrenceRule(freq="daily", interval=1, until="2026-10-03"), "2026-10-01", "2026-10-01", "2026-10-10"
        ) == ["2026-10-01", "2026-10-02", "2026-10-03"]

    def test_exdates_do_not_shift_count_indices(self) -> None:
        assert expand(
            RecurrenceRule(freq="daily", interval=1, count=3),
            "2026-10-01",
            "2026-10-01",
            "2026-10-31",
            exdates=("2026-10-02",),
        ) == ["2026-10-01", "2026-10-03"]

    def test_rule_until_and_metadata_until_both_bound(self) -> None:
        assert expand(
            RecurrenceRule(freq="daily", interval=1, until="2026-10-10"),
            "2026-10-01",
            "2026-10-01",
            "2026-10-31",
            until="2026-10-05",
        ) == ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05"]

    def test_window_after_the_bound_is_empty(self) -> None:
        assert (
            expand(RecurrenceRule(freq="daily", interval=1), "2026-10-01", "2026-10-06", "2026-10-31", until="2026-10-05")
            == []
        )

    def test_cap_truncates(self) -> None:
        assert len(occurrence_isos(RecurrenceSeries(rule=RecurrenceRule(freq="daily", interval=1), anchor_iso="2026-01-01"), "2026-01-01", "2026-12-31", 10)) == 10

    def test_inverted_window_throws(self) -> None:
        with pytest.raises(ValueError, match="after"):
            occurrence_isos(
                RecurrenceSeries(rule=RecurrenceRule(freq="daily", interval=1), anchor_iso="2026-01-01"),
                "2026-02-01",
                "2026-01-01",
            )

    def test_occurs_on_day(self) -> None:
        rule = RecurrenceRule(freq="weekly", interval=1)
        assert occurs_on_day(rule, "2026-03-04", "2026-03-11") is True
        assert occurs_on_day(rule, "2026-03-04", "2026-03-12") is False
        assert occurs_on_day(rule, "2026-03-04", "2026-03-01") is False  # before the anchor

    def test_weekday_codes(self) -> None:
        assert RECURRENCE_WEEKDAYS == ("MO", "TU", "WE", "TH", "FR", "SA", "SU")


class TestExceptions:
    def test_absent_metadata_reads_as_defaults(self) -> None:
        assert exdates_of(None) == []
        assert exdates_of({}) == []
        assert until_of(None) is None
        assert completed_occurrences_of(None) == []

    def test_sorted_deduped_reads(self) -> None:
        assert exdates_of({"exdates": ["2026-10-03", "2026-10-01", "2026-10-01"]}) == ["2026-10-01", "2026-10-03"]
        assert completed_occurrences_of({"completedOccurrences": ["2026-10-02", "2026-10-01"]}) == [
            "2026-10-01",
            "2026-10-02",
        ]

    @pytest.mark.parametrize(
        "metadata",
        [
            {"exdates": "2026-10-01"},
            {"exdates": ["not-a-day"]},
            {"exdates": ["2026-13-01"]},
            {"until": "2026-10-32"},
            {"completedOccurrences": [42]},
        ],
    )
    def test_corrupt_metadata_throws(self, metadata: dict[str, object]) -> None:
        with pytest.raises(ValueError):
            exdates_of(metadata)
            until_of(metadata)
            completed_occurrences_of(metadata)

    def test_series_assembly(self) -> None:
        rule = RecurrenceRule(freq="daily", interval=1)
        assert recurrence_series_of(None, {}, "2026-10-01") is None
        series = recurrence_series_of(rule, {"exdates": ["2026-10-02"], "until": "2026-10-09"}, "2026-10-01")
        assert series is not None
        assert series.exdates == ("2026-10-02",)
        assert series.until == "2026-10-09"
