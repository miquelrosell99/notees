"""RR5 recurrence formatting and editor-value validation."""

from __future__ import annotations

from typing import Any

from notees_gtk.core.protocol.recurrence import (
    RECURRENCE_WEEKDAYS,
    RecurrenceRule,
    exdates_of,
    parse_recurrence_rule,
    until_of,
)

__all__ = ["recurrence_metadata", "recurrence_summary", "recurrence_text"]


def recurrence_text(rule: RecurrenceRule) -> str:
    """Serialize one parsed rule in canonical RR5 key order."""
    segments = [f"FREQ={rule.freq.upper()}"]
    if rule.interval != 1:
        segments.append(f"INTERVAL={rule.interval}")
    if rule.byday:
        segments.append(f"BYDAY={','.join(sorted(rule.byday, key=RECURRENCE_WEEKDAYS.index))}")
    if rule.bymonthday:
        segments.append(f"BYMONTHDAY={','.join(str(day) for day in rule.bymonthday)}")
    if rule.count is not None:
        segments.append(f"COUNT={rule.count}")
    if rule.until is not None:
        segments.append(f"UNTIL={rule.until.replace('-', '')}")
    return "RRULE:" + ";".join(segments)


def recurrence_summary(rule: RecurrenceRule) -> str:
    """Readable series label for task rows."""
    interval = f" every {rule.interval}" if rule.interval != 1 else ""
    summary = f"{rule.freq.capitalize()}{interval}"
    if rule.byday:
        summary += f" on {','.join(rule.byday)}"
    if rule.bymonthday:
        summary += f" on day {','.join(str(day) for day in rule.bymonthday)}"
    if rule.count is not None:
        summary += f" · {rule.count} occurrences"
    if rule.until is not None:
        summary += f" · until {rule.until}"
    return summary


def recurrence_metadata(existing: Any, *, exdates: str, until: str) -> dict[str, Any]:
    """Validate editor fields while preserving occurrence completion state."""
    metadata = dict(existing) if isinstance(existing, dict) else {}
    days = exdates_of({"exdates": [day.strip() for day in exdates.split(",") if day.strip()]})
    bound = until_of({"until": until.strip() or None})
    if days:
        metadata["exdates"] = days
    else:
        metadata.pop("exdates", None)
    if bound is not None:
        metadata["until"] = bound
    else:
        metadata.pop("until", None)
    return metadata


def parse_rule_text(text: str) -> RecurrenceRule:
    """Validate one editor-produced rule before any envelope is built."""
    return parse_recurrence_rule(text)
