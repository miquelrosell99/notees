"""Recurrence — the RR5 grammar port (``packages/domain/src/recurrence.ts``).

A recurrence rule lives as the value of a node's dedicated Repeat property:
an RFC-5545-style RRULE string over the supported subset ("RR5"). The
driving date value's own day IS the series anchor — never stored inside the
rule. Occurrences expand COMPUTE-ON-READ; every occurrence is virtual (no
node per occurrence).

Canonical string grammar (the stored form)::

    RRULE:FREQ=<freq>[;INTERVAL=<n>][;BYDAY=<days>][;BYMONTHDAY=<days>]
                 [;COUNT=<n> | ;UNTIL=<day>]

Semantics (the TS module's header is the normative text — SCHEMA.md
"Recurrence"): occurrence #1 is the anchor day; DAILY/WEEKLY/MONTHLY/YEARLY
interval predicates with BYDAY/BYMONTHDAY refinements; a month lacking the
BYMONTHDAY day skips (consuming no COUNT index); exdates remove days without
shifting COUNT indices; UNTIL (the rule's own and the metadata bound) drops
generated days past the bound, the earlier bound winning; expansion walks
the requested window day by day, capped.

Parse is fail loud: garbage in throws :class:`RecurrenceParseError`, never a
silent non-recurring read. Anything outside the subset is rejected outright
— no backward compatibility.
"""

from __future__ import annotations

import calendar
import re
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any, Literal

from notees_gtk.core.protocol.dates import parse_iso_date

__all__ = [
    "RECURRENCE_DEFAULT_CAP",
    "RECURRENCE_MAX_INTERVAL",
    "RECURRENCE_WEEKDAYS",
    "RecurrenceParseError",
    "RecurrenceRule",
    "RecurrenceSeries",
    "completed_occurrences_of",
    "exdates_of",
    "occurrence_isos",
    "occurs_on_day",
    "parse_recurrence_rule",
    "recurrence_series_of",
    "until_of",
]

RecurrenceFreq = Literal["daily", "weekly", "monthly", "yearly"]

#: Canonical weekday order — the BYDAY sort order.
RECURRENCE_WEEKDAYS: tuple[str, ...] = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")

#: Largest accepted INTERVAL.
RECURRENCE_MAX_INTERVAL = 999

#: Default occurrence cap for one expansion window.
RECURRENCE_DEFAULT_CAP = 366

_FREQS: tuple[str, ...] = ("DAILY", "WEEKLY", "MONTHLY", "YEARLY")

#: Canonical key order — FREQ first, then INTERVAL, BYDAY, BYMONTHDAY,
#: COUNT|UNTIL (COUNT and UNTIL share a slot).
_KEY_ORDER: dict[str, int] = {"FREQ": 0, "INTERVAL": 1, "BYDAY": 2, "BYMONTHDAY": 3, "COUNT": 4, "UNTIL": 4}

_YMD = re.compile(r"^(\d{4})(\d{2})(\d{2})$")
_POSITIVE_INT = re.compile(r"^\d+$")
_ISO_DAY = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")


class RecurrenceParseError(ValueError):
    """Fail-loud marker for every recurrence parse/read failure."""


@dataclass(frozen=True)
class RecurrenceRule:
    """A parsed RR5 rule. ``until`` is an inclusive ISO day (YYYY-MM-DD)."""

    freq: RecurrenceFreq
    interval: int = 1
    byday: tuple[str, ...] | None = None
    bymonthday: tuple[int, ...] | None = None
    count: int | None = None
    until: str | None = None


@dataclass(frozen=True)
class RecurrenceSeries:
    """A rule anchored at its series' first day — the expansion input. The
    anchor is the driving date value's own day, supplied by the reader,
    never stored in the rule. ``exdates`` are occurrence days removed from
    the series; ``until`` is the inclusive last occurrence day."""

    rule: RecurrenceRule
    anchor_iso: str
    exdates: tuple[str, ...] | None = None
    until: str | None = None


def _parse_bounded_int(value: str, key: str, maximum: int) -> int:
    if not _POSITIVE_INT.match(value):
        raise RecurrenceParseError(f"invalid recurrence rule: {key} must be a positive integer, got {value!r}")
    number = int(value)
    if number < 1 or number > maximum:
        raise RecurrenceParseError(f"invalid recurrence rule: {key} must be 1..{maximum}, got {value!r}")
    return number


def _parse_byday(value: str) -> tuple[str, ...]:
    if value == "":
        raise RecurrenceParseError("invalid recurrence rule: BYDAY must not be empty")
    days: list[str] = []
    for token in value.split(","):
        if token not in RECURRENCE_WEEKDAYS:
            raise RecurrenceParseError(
                f"invalid recurrence rule: unknown BYDAY weekday {token!r} "
                f"(expected two-letter codes: {', '.join(RECURRENCE_WEEKDAYS)})"
            )
        if token not in days:
            days.append(token)
    return tuple(sorted(days, key=RECURRENCE_WEEKDAYS.index))


def _parse_bymonthday(value: str) -> tuple[int, ...]:
    if value == "":
        raise RecurrenceParseError("invalid recurrence rule: BYMONTHDAY must not be empty")
    days: list[int] = []
    for token in value.split(","):
        day = _parse_bounded_int(token, "BYMONTHDAY", 31)
        if day not in days:
            days.append(day)
    return tuple(sorted(days))


def _parse_until(value: str) -> str:
    match = _YMD.match(value)
    if match is None:
        raise RecurrenceParseError(f"invalid recurrence rule: UNTIL must be a YYYYMMDD day, got {value!r}")
    iso = f"{match.group(1)}-{match.group(2)}-{match.group(3)}"
    try:
        parse_iso_date(iso)
    except ValueError:
        raise RecurrenceParseError(f"invalid recurrence rule: UNTIL is not a real calendar day: {value!r}") from None
    return iso


def parse_recurrence_rule(text: Any) -> RecurrenceRule:
    """Parse a canonical ``RRULE:`` string — keys in the canonical order
    (FREQ first, then INTERVAL, BYDAY, BYMONTHDAY, COUNT|UNTIL), uppercase,
    each at most once. Throws :class:`RecurrenceParseError` on anything else
    — legacy ``<freq>[/<n>]`` forms, unknown keys, keys out of order,
    invalid values, and COUNT+UNTIL together."""
    if not isinstance(text, str):
        raise RecurrenceParseError(f"invalid recurrence rule: expected an RRULE string, got {text!r}")
    trimmed = text.strip()
    if not trimmed.startswith("RRULE:"):
        raise RecurrenceParseError(
            f"invalid recurrence rule: {text!r} (expected a canonical RRULE string, e.g. \"RRULE:FREQ=WEEKLY\")"
        )
    body = trimmed[len("RRULE:"):]
    if body == "":
        raise RecurrenceParseError(f"invalid recurrence rule: {text!r} (FREQ required)")

    freq: RecurrenceFreq | None = None
    interval = 1
    byday: tuple[str, ...] | None = None
    bymonthday: tuple[int, ...] | None = None
    count: int | None = None
    until: str | None = None
    last_order = -1

    for segment in body.split(";"):
        eq = segment.find("=")
        if eq <= 0:
            raise RecurrenceParseError(f"invalid recurrence rule: malformed segment {segment!r} in {text!r}")
        key = segment[:eq]
        value = segment[eq + 1:]
        order = _KEY_ORDER.get(key)
        if order is None:
            raise RecurrenceParseError(
                f"invalid recurrence rule: unknown key {key!r} (supported: {', '.join(_KEY_ORDER)})"
            )
        # Strictly increasing canonical order — this also rejects duplicates
        # (COUNT and UNTIL share a slot and are mutually exclusive below).
        if order <= last_order:
            raise RecurrenceParseError(
                f"invalid recurrence rule: keys out of canonical order in {text!r} "
                "(expected FREQ first, then INTERVAL, BYDAY, BYMONTHDAY, then COUNT|UNTIL)"
            )
        last_order = order
        if key == "FREQ":
            parsed = value.lower()
            if value not in _FREQS:
                raise RecurrenceParseError(
                    f"invalid recurrence rule: unknown FREQ {value!r} (expected {', '.join(_FREQS)})"
                )
            freq = parsed  # type: ignore[assignment]
        elif key == "INTERVAL":
            interval = _parse_bounded_int(value, "INTERVAL", RECURRENCE_MAX_INTERVAL)
        elif key == "BYDAY":
            byday = _parse_byday(value)
        elif key == "BYMONTHDAY":
            bymonthday = _parse_bymonthday(value)
        elif key == "COUNT":
            count = _parse_bounded_int(value, "COUNT", 2**63 - 1)
        else:  # UNTIL
            until = _parse_until(value)

    if freq is None:
        raise RecurrenceParseError(f"invalid recurrence rule: {text!r} (FREQ required, first)")
    if count is not None and until is not None:
        raise RecurrenceParseError("invalid recurrence rule: COUNT and UNTIL are mutually exclusive")
    return RecurrenceRule(freq=freq, interval=interval, byday=byday, bymonthday=bymonthday, count=count, until=until)


# --- recurrence exceptions (the Google-calendar semantics) --------------------


def _is_iso_day(value: Any) -> bool:
    """True for a syntactically valid, real-calendar local ISO day."""
    if not isinstance(value, str) or not _ISO_DAY.match(value):
        return False
    try:
        parse_iso_date(value)
    except ValueError:
        return False
    return True


def exdates_of(metadata: Any) -> list[str]:
    """The removed occurrence days (``metadata.exdates``), sorted, deduped.
    Absent/null reads as none; a present-but-malformed value throws (fail
    loud — corrupt metadata never reads as "no exceptions")."""
    if not isinstance(metadata, dict):
        return []
    raw = metadata.get("exdates")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError(f"invalid exdates: expected an array of YYYY-MM-DD dates, got {raw!r}")
    isos: list[str] = []
    for entry in raw:
        if not _is_iso_day(entry):
            raise ValueError(f"invalid exdates entry: {entry!r} (expected a YYYY-MM-DD date)")
        if entry not in isos:
            isos.append(entry)
    return sorted(isos)


def until_of(metadata: Any) -> str | None:
    """The inclusive series bound (``metadata.until``), or None when
    unbounded. Present-but-malformed throws (fail loud)."""
    if not isinstance(metadata, dict):
        return None
    raw = metadata.get("until")
    if raw is None:
        return None
    if not _is_iso_day(raw):
        raise ValueError(f"invalid until: {raw!r} (expected a YYYY-MM-DD date)")
    return str(raw)


def completed_occurrences_of(metadata: Any) -> list[str]:
    """Per-occurrence completion (``metadata.completedOccurrences`` on the
    Repeat value): the completed days, sorted, deduped. Absent/null reads as
    the empty list; present-but-malformed throws (fail loud)."""
    if not isinstance(metadata, dict):
        return []
    raw = metadata.get("completedOccurrences")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError(f"invalid completedOccurrences: expected an array of YYYY-MM-DD dates, got {raw!r}")
    isos: list[str] = []
    for entry in raw:
        if not _is_iso_day(entry):
            raise ValueError(f"invalid completedOccurrences entry: {entry!r} (expected a YYYY-MM-DD date)")
        if entry not in isos:
            isos.append(entry)
    return sorted(isos)


def recurrence_series_of(rule: RecurrenceRule | None, metadata: Any, anchor_iso: str) -> RecurrenceSeries | None:
    """Assemble the full expansion input: the rule + the exceptions on the
    value's metadata + the anchor (the driving date value's own day). None
    when the node carries no rule. Every exception reader is fail loud, so
    corrupt metadata throws here — never reads as "plain"."""
    if rule is None:
        return None
    exdates = exdates_of(metadata)
    until = until_of(metadata)
    return RecurrenceSeries(
        rule=rule,
        anchor_iso=anchor_iso,
        exdates=tuple(exdates) if exdates else None,
        until=until,
    )


# --- expansion ------------------------------------------------------------------


def _weekday_of(day: date) -> str:
    """The two-letter weekday code (Monday = MO)."""
    return RECURRENCE_WEEKDAYS[day.weekday()]


def _days_in_month(year: int, month: int) -> int:
    return calendar.monthrange(year, month)[1]


def occurrence_isos(series: RecurrenceSeries, from_iso: str, to_iso: str, cap: int = RECURRENCE_DEFAULT_CAP) -> list[str]:
    """Expand a series into the day isos occurring inside the INCLUSIVE
    window [from_iso, to_iso] — the ``occurrenceIsosOf`` port. Occurrence #1
    is the anchor day; generated occurrences are filtered by exdates (skip,
    no index shift), COUNT (index counted from the anchor — occurrences
    before the window consume indices, counted in one analytic pre-pass),
    and UNTIL (inclusive; the rule's own UNTIL and the metadata bound both
    truncate — the earlier one wins). At most ``cap`` occurrences are
    returned — a wider window TRUNCATES. ``from_iso > to_iso`` throws, as
    does any malformed date."""
    if not isinstance(cap, int) or isinstance(cap, bool) or cap < 1:
        raise ValueError(f"invalid recurrence cap: {cap!r} (expected a positive integer)")
    anchor = parse_iso_date(series.anchor_iso)
    start_bound = parse_iso_date(from_iso)
    parse_iso_date(to_iso)  # fail loud on a malformed window bound
    if from_iso > to_iso:
        raise ValueError(f"invalid recurrence window: {from_iso} is after {to_iso}")
    out: list[str] = []
    anchor_iso = anchor.isoformat()

    bounds = [bound for bound in (series.until, series.rule.until) if bound is not None]
    bound_iso = min(bounds) if bounds else None
    if bound_iso is not None and anchor_iso > bound_iso:
        return out

    start = anchor if anchor_iso > from_iso else start_bound
    if start.isoformat() > to_iso:
        return out

    exdates = set(series.exdates) if series.exdates is not None else None
    rule = series.rule
    byday = tuple(sorted(rule.byday, key=RECURRENCE_WEEKDAYS.index)) if rule.byday else None
    bymonthday = tuple(sorted(rule.bymonthday)) if rule.bymonthday else None
    anchor_weekday = _weekday_of(anchor)

    def occurs_on(day: date) -> bool:
        """The RR5 predicate: does ``day`` (>= anchor) generate an occurrence?"""
        if rule.freq == "daily":
            return (day - anchor).days % rule.interval == 0
        if rule.freq == "weekly":
            week = (day - anchor).days // 7
            if week % rule.interval != 0:
                return False
            weekday = _weekday_of(day)
            return weekday == anchor_weekday if byday is None else weekday in byday
        if rule.freq == "monthly":
            if ((day.year - anchor.year) * 12 + (day.month - anchor.month)) % rule.interval != 0:
                return False
            return day.day == anchor.day if bymonthday is None else day.day in bymonthday
        # yearly
        return (
            (day.year - anchor.year) % rule.interval == 0
            and day.month == anchor.month
            and day.day == anchor.day
        )

    # COUNT indices count every generated occurrence from the anchor — the
    # occurrences the window skips over consume indices too. Count them in
    # one analytic pass over [anchor, start), then walk the window.
    seen = _count_generated_before(rule, byday, bymonthday, anchor, anchor_weekday, start)

    current = start
    while True:
        iso = current.isoformat()
        if iso > to_iso or len(out) >= cap:
            break
        if bound_iso is not None and iso > bound_iso:
            break
        if occurs_on(current):
            seen += 1
            if rule.count is not None and seen > rule.count:
                break
            if exdates is None or iso not in exdates:
                out.append(iso)
        current += timedelta(days=1)
    return out


def _count_generated_before(
    rule: RecurrenceRule,
    byday: tuple[str, ...] | None,
    bymonthday: tuple[int, ...] | None,
    anchor: date,
    anchor_weekday: str,
    start: date,
) -> int:
    """The number of generated occurrences in [anchor, start) — COUNT
    bookkeeping (the ``countGeneratedBefore`` port)."""
    start_iso = start.isoformat()
    anchor_iso = anchor.isoformat()
    if rule.freq == "daily":
        diff = (start - anchor).days
        return -(-diff // rule.interval) if diff > 0 else 0  # ceil(diff / interval)
    if rule.freq == "weekly":
        week_days = byday if byday is not None else (anchor_weekday,)
        diff = (start - anchor).days
        if diff <= 0:
            return 0
        last_week = (diff - 1) // 7
        week_count = last_week // rule.interval + 1
        anchor_pos = RECURRENCE_WEEKDAYS.index(anchor_weekday)

        # Days of ``days`` in matching week m (n = m·interval) land inside
        # the 7-day block that starts at anchor + 7·m·interval — indexed
        # exactly like occurs_on: a BYDAY weekday preceding the anchor's
        # sits AFTER the anchor in block 0, never before it.
        def count_in_week(m: int) -> int:
            count = 0
            for weekday in week_days:
                offset = 7 * m * rule.interval + ((RECURRENCE_WEEKDAYS.index(weekday) - anchor_pos + 7) % 7)
                iso = (anchor + timedelta(days=offset)).isoformat()
                if anchor_iso <= iso < start_iso:
                    count += 1
            return count

        if week_count == 1:
            return count_in_week(0)
        return count_in_week(0) + (week_count - 2) * len(week_days) + count_in_week(week_count - 1)
    if rule.freq == "monthly":
        month_days = bymonthday if bymonthday is not None else (anchor.day,)
        count = 0
        j = 0
        while True:
            zero_based = anchor.year * 12 + (anchor.month - 1) + j
            year = zero_based // 12
            month = zero_based % 12 + 1
            dim = _days_in_month(year, month)
            last_iso = date(year, month, dim).isoformat()
            floor = anchor.day if j == 0 else 1  # month 0: days before the anchor are not generated
            if last_iso < start_iso:
                count += sum(1 for x in month_days if floor <= x <= dim)
            else:
                count += sum(1 for x in month_days if floor <= x < start.day and x <= dim)
                break
            j += rule.interval
        return count
    # yearly — a Feb 29 anchor generates nothing in a non-leap year:
    # invalid years consume no index and never stop the walk.
    count = 0
    year = anchor.year
    while True:
        if anchor.day <= _days_in_month(year, anchor.month):
            iso = date(year, anchor.month, anchor.day).isoformat()
            if iso >= start_iso:
                break
            count += 1
        year += rule.interval
    return count


def occurs_on_day(rule: RecurrenceRule, anchor_iso: str, iso: str) -> bool:
    """True when ``iso`` is an occurrence day of the series (the web
    ``occursOnDay`` port — a one-day expansion window)."""
    return len(occurrence_isos(RecurrenceSeries(rule=rule, anchor_iso=anchor_iso), iso, iso, 1)) == 1
