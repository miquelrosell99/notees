"""Pure task reads: the hub section classification, the driving date, the
reminder moment, the postpone target, and the Projects grouping — the GTK
twin of the web reference (SCHEMA.md "Task management"; the golden vectors
at ``packages/domain/vectors/task-semantics.json`` pin both suites to the
same semantics).

Everything here is store-shaped but GTK-free: inputs are plain row
dataclasses (``EffectiveProperty`` / ``NodeRow`` from
:mod:`notees_gtk.data.store`, imported typing-only) and pure records, so the
headless test suite exercises the exact semantics the chrome renders.
Reference (all in the Notees monorepo):

- Sections: ``apps/web/src/features/classview/taskSections.ts`` (the
  driving-day rule — Overdue/Today/Upcoming/Unscheduled filter the closed
  set OUT; "all" is the unfiltered scope)
- Review queue: open ∧ non-recurring ∧ driving day past (Overdue minus
  recurring — a missed occurrence rolls forward, nothing to review)
- Reminders: ``apps/web/src/features/calendar/taskReminders.ts``
  (``taskReminderMomentOf`` — Scheduled wins over Deadline, closed never
  reminds, recurring reminds on today's open occurrence only, past days
  never fire)
- Postpone: ``apps/web/src/features/calendar/calendarRows.ts``
  (``taskPostponeTargetOf`` — Scheduled-only, point-only, non-recurring)
- Projects: ``apps/web/src/features/classview/taskProjects.ts`` (explicit
  Project values resolving to project-classed nodes → the root page when it
  is itself project-classed → "No project"; open tasks only; a plain page
  root or a date-chain root names no project)
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from notees_gtk.core.protocol.dates import parse_date_node_id
from notees_gtk.core.protocol.features import system_class_uuid, task_property_uuid
from notees_gtk.core.protocol.recurrence import (
    RecurrenceRule,
    completed_occurrences_of,
    occurs_on_day,
    parse_recurrence_rule,
)

if TYPE_CHECKING:
    from notees_gtk.data.store import EffectiveProperty, NodeRow

__all__ = [
    "CLOSED_STATUSES",
    "DEFAULT_ALL_DAY_REMINDER_TIME",
    "DEFAULT_STATUS",
    "PROJECT_NONE_ID",
    "TASK_SECTION_IDS",
    "TASK_SECTION_LABELS",
    "PostponeTarget",
    "TaskDateValue",
    "TaskFacts",
    "TaskReminderMoment",
    "TaskRowRecord",
    "TasksHubModel",
    "driving_date_of",
    "hub_model",
    "in_review",
    "is_valid_time_of_day",
    "postpone_target_of",
    "root_page_of",
    "task_date_value_of",
    "task_facts_of",
    "task_members",
    "task_project_contexts",
    "task_reminder_moment_of",
    "task_sections_of",
]

#: The closed set (SCHEMA.md "Task management"): a task is closed exactly
#: when its Status rides one of these options.
CLOSED_STATUSES: frozenset[str] = frozenset({"Done", "Cancelled"})

#: The derived default status (never materialized — the class supplies it).
DEFAULT_STATUS = "Pending"

#: The all-day reminder default when the device setting is absent/malformed.
DEFAULT_ALL_DAY_REMINDER_TIME = "09:00"

#: The "No project" bucket's project id.
PROJECT_NONE_ID = "__none__"

#: The hub's section ids in panel order ("all" first — the unfiltered
#: scope, the only listing closed tasks reach).
TASK_SECTION_IDS: tuple[str, ...] = ("all", "overdue", "today", "upcoming", "unscheduled", "review")

#: The panel labels for the section ids (the chrome renders these verbatim).
TASK_SECTION_LABELS: dict[str, str] = {
    "all": "All tasks",
    "overdue": "Overdue",
    "today": "Today",
    "upcoming": "Upcoming",
    "unscheduled": "Unscheduled",
    "review": "Review",
}


# --- the hub model (the chrome's pure data) ----------------------------------------


@dataclass(frozen=True)
class TaskRowRecord:
    """One hub row's render facts — everything the chrome draws, nothing it
    must recompute. ``postpone`` is the surface gate: eligible AND open (the
    eligibility read itself is status-blind)."""

    id: str
    closed: bool
    status_label: str | None
    scheduled_day: str | None
    scheduled_time: str | None
    deadline_day: str | None
    deadline_time: str | None
    postpone: bool
    repeat: RecurrenceRule | None = None
    project_ids: tuple[str, ...] = ()
    root_page_id: str | None = None


@dataclass(frozen=True)
class TasksHubModel:
    """One hub refresh, fully derived: the section counts in panel order,
    the project buckets (label-sorted by the chrome, the "No project"
    bucket trailing), and the selected scope's rows."""

    #: (section id, count) in :data:`TASK_SECTION_IDS` order.
    section_counts: tuple[tuple[str, int], ...]
    #: (project id or PROJECT_NONE_ID, count); the none bucket trails.
    project_buckets: tuple[tuple[str, int], ...]
    #: The effective scope selection after sanitizing (a stale persisted
    #: key reads as "today" — the fresh-device default).
    selected: str
    #: The selected scope's rows, driving-date first (undated last), id
    #: tiebreak — deterministic like the cards hub's ordering.
    rows: tuple[TaskRowRecord, ...]


def _row_record(facts: TaskFacts) -> TaskRowRecord:
    return TaskRowRecord(
        id=facts.id,
        closed=facts.closed,
        status_label=facts.status_label,
        scheduled_day=facts.scheduled.day if facts.scheduled is not None else None,
        scheduled_time=facts.scheduled.time if facts.scheduled is not None else None,
        deadline_day=facts.deadline.day if facts.deadline is not None else None,
        deadline_time=facts.deadline.time if facts.deadline is not None else None,
        postpone=not facts.closed and postpone_target_of(facts) is not None,
        repeat=facts.repeat,
        project_ids=facts.project_ids,
        root_page_id=facts.root_page_id,
    )


def hub_model(facts: Sequence[TaskFacts], *, selected: str, today_iso: str) -> TasksHubModel:
    """Assemble one hub refresh from the member facts.

    ``selected`` is a section id (:data:`TASK_SECTION_IDS`) or
    ``"project:<id>"`` (``project:__none__`` for the no-project bucket); an
    unknown key reads as "today" (the fresh-device default — a stale
    persisted selection never strands the panel)."""
    section_sets: dict[str, list[TaskFacts]] = {section: [] for section in TASK_SECTION_IDS}
    for task in facts:
        for section in task_sections_of(task, today_iso):
            section_sets[section].append(task)
        if in_review(task, today_iso):
            section_sets["review"].append(task)

    by_project = task_project_contexts(facts)
    named = sorted(
        ((project, ids) for project, ids in by_project.items() if project != PROJECT_NONE_ID),
        key=lambda entry: entry[0],
    )
    buckets: list[tuple[str, list[str]]] = list(named)
    if PROJECT_NONE_ID in by_project:
        buckets.append((PROJECT_NONE_ID, by_project[PROJECT_NONE_ID]))

    # The effective selection: a stale section key or a dangling project id
    # reads as Today — a persisted selection never strands the panel.
    if selected.startswith("project:"):
        wanted = selected[len("project:"):]
        if wanted not in by_project:
            selected = "today"
    elif selected not in section_sets:
        selected = "today"

    if selected.startswith("project:"):
        scope_ids = set(by_project[selected[len("project:"):]])
        scope = [task for task in facts if task.id in scope_ids]
    else:
        scope = section_sets[selected]

    def order(task: TaskFacts) -> tuple[int, str, str]:
        driving = task.driving_date
        return (1 if driving is None else 0, driving or "", task.id)

    return TasksHubModel(
        section_counts=tuple((section, len(section_sets[section])) for section in TASK_SECTION_IDS),
        project_buckets=tuple((project, len(ids)) for project, ids in buckets),
        selected=selected,
        rows=tuple(_row_record(task) for task in sorted(scope, key=order)),
    )


def task_members(
    rows: Sequence[NodeRow],
    extends: Mapping[str, Sequence[str]],
    task_class_uuid: str = system_class_uuid("task"),
) -> list[NodeRow]:
    """The task members of ``rows`` — extends-aware (the ``card_members``
    precedent): a node whose class set contains the ``task`` system class OR
    any class extending it (transitively) is a task. Input order preserved."""
    children: dict[str, list[str]] = {}
    for child, parents in extends.items():
        for parent in parents:
            children.setdefault(parent, []).append(child)
    descendants = {task_class_uuid}
    queue = [task_class_uuid]
    while queue:
        current = queue.pop()
        for child in children.get(current, ()):
            if child not in descendants:
                descendants.add(child)
                queue.append(child)
    return [row for row in rows if any(class_id in descendants for class_id in row.class_ids)]

_TIME_OF_DAY = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")

#: Only nodes carrying the project class ever appear as project contexts
#: (SCHEMA.md "Task management" — the Projects group lists project-classed
#: nodes only). A root riding the journal's date chain never carries it, so
#: the date-chain exclusion rides along.
_PROJECT_CLASS: str = system_class_uuid("project")


def is_valid_time_of_day(value: str) -> bool:
    """``"HH:MM"`` 24h, 00:00–23:59."""
    return bool(_TIME_OF_DAY.match(value))


# --- datetime value resolution (the scheduledIsoOf / timeOfValue / rangeSlotsOf port) ----


def _slot_day(slot: Any) -> str | None:
    """One datetime slot's day: a ``{"nodeId": …}`` (optionally ``time``)
    mapping whose node id parses at DAY precision → ``YYYY-MM-DD``."""
    if not isinstance(slot, Mapping):
        return None
    node_id = slot.get("nodeId")
    if not isinstance(node_id, str):
        return None
    parsed = parse_date_node_id(node_id)
    if parsed is None or parsed["precision"] != "day":
        return None
    return f"{parsed['year']:04d}-{parsed['month']:02d}-{parsed['day']:02d}"


def _slot_time(slot: Any) -> str | None:
    if not isinstance(slot, Mapping):
        return None
    time = slot.get("time")
    return time if isinstance(time, str) else None


@dataclass(frozen=True)
class TaskDateValue:
    """One resolved datetime property value: the day the value anchors (a
    point's own day, a range's START day — the ``scheduledIsoOf`` grammar),
    the clock time (a range reads its start slot's time — ``timeOfValue``),
    and whether the value is a RANGE (the postpone gesture refuses ranges)."""

    day: str | None
    time: str | None
    is_range: bool


def task_date_value_of(value: Any) -> TaskDateValue | None:
    """Resolve a raw datetime property value through the slot grammar; None
    when no value is present at all."""
    if value is None:
        return None
    if isinstance(value, Mapping) and ("start" in value or "end" in value):
        start = value.get("start")
        day = _slot_day(start)
        if day is None:
            day = _slot_day(value.get("end"))
        return TaskDateValue(day=day, time=_slot_time(start), is_range=True)
    return TaskDateValue(day=_slot_day(value), time=_slot_time(value), is_range=False)


# --- task facts -------------------------------------------------------------------


@dataclass(frozen=True)
class TaskFacts:
    """One task's hub facts — the pure record every derivation consumes.

    ``repeat`` is the parsed RR5 rule when the task carries an authored
    Repeat value; the series ANCHOR is the Scheduled day (falling back to
    the Deadline day — the web's driving-date preference for task-family
    nodes), and a rule without a resolvable anchor reads as NOT recurring
    (the series occurs nowhere — the web ``repeatFactsOfNode`` null arm).
    ``project_ids`` are the explicit Project refs that resolve to live
    nodes; ``root_page_id`` is the structural fallback (the top-level
    ancestor), None when the task is its own root or the root rides the
    journal's date chain.
    """

    id: str
    closed: bool
    status_label: str | None
    scheduled: TaskDateValue | None
    deadline: TaskDateValue | None
    repeat: RecurrenceRule | None
    completed_occurrences: tuple[str, ...] = ()
    project_ids: tuple[str, ...] = ()
    root_page_id: str | None = None

    @property
    def anchor_iso(self) -> str | None:
        """The recurrence anchor: the Scheduled day, else the Deadline day."""
        if self.scheduled is not None and self.scheduled.day is not None:
            return self.scheduled.day
        if self.deadline is not None and self.deadline.day is not None:
            return self.deadline.day
        return None

    @property
    def recurring(self) -> bool:
        """A rule WITH a resolvable anchor — the web ``repeatFactsOfNode``
        non-null read (a rule without an anchor occurs nowhere and reads as
        a plain task)."""
        return self.repeat is not None and self.anchor_iso is not None

    @property
    def driving_date(self) -> str | None:
        """The EARLIEST of the Scheduled/Deadline days (the section rule)."""
        return driving_date_of(self)


def driving_date_of(facts: TaskFacts) -> str | None:
    """The driving day: the earliest of the two date days, None when the
    task carries neither."""
    days = [
        value.day
        for value in (facts.scheduled, facts.deadline)
        if value is not None and value.day is not None
    ]
    return min(days) if days else None


def task_sections_of(facts: TaskFacts, today_iso: str) -> tuple[str, ...]:
    """The hub sections ``facts`` belongs to (the taskSections.ts AST
    semantics): "all" always; the date sweeps filter the closed set OUT —
    Overdue (driving < today), Today (driving = today, none past), Upcoming
    (a date exists, none past-or-today), Unscheduled (no dates). "review" is
    NOT computed here — it is the derived slipped-work queue
    (:func:`in_review`), listed beside the sweeps in the panel."""
    sections = ["all"]
    if facts.closed:
        return tuple(sections)
    scheduled_day = facts.scheduled.day if facts.scheduled is not None else None
    deadline_day = facts.deadline.day if facts.deadline is not None else None
    past = (scheduled_day is not None and scheduled_day < today_iso) or (
        deadline_day is not None and deadline_day < today_iso
    )
    on_today = scheduled_day == today_iso or deadline_day == today_iso
    if past:
        sections.append("overdue")
    elif on_today:
        sections.append("today")
    elif scheduled_day is not None or deadline_day is not None:
        sections.append("upcoming")
    if scheduled_day is None and deadline_day is None:
        sections.append("unscheduled")
    return tuple(sections)


def in_review(facts: TaskFacts, today_iso: str) -> bool:
    """The Review queue membership: open ∧ non-recurring ∧ driving day past
    (Overdue minus recurring — a missed occurrence rolls forward, nothing
    to review). Fully derived; nothing stores a "reviewed" bit."""
    if facts.closed or facts.recurring:
        return False
    driving = facts.driving_date
    return driving is not None and driving < today_iso


# --- reminders (the taskReminderMomentOf port) --------------------------------------


@dataclass(frozen=True)
class TaskReminderMoment:
    """One task's computed reminder moment (local day + wall-clock time)."""

    task_id: str
    kind: str  # "scheduled" | "deadline"
    day_iso: str
    time: str
    all_day: bool


def task_reminder_moment_of(facts: TaskFacts, today_iso: str, all_day_time: str) -> TaskReminderMoment | None:
    """One task's reminder moment, or None when it never reminds: closed,
    no scheduled/deadline day at all, a recurring task whose today is not an
    open occurrence, or a past-day moment (the same-day catch-up window is
    the caller's ``today_iso`` — moments derive for today or the future
    only). Scheduled drives when set, else Deadline."""
    if facts.closed:
        return None
    fallback = all_day_time if is_valid_time_of_day(all_day_time) else DEFAULT_ALL_DAY_REMINDER_TIME
    if facts.scheduled is not None and facts.scheduled.day is not None:
        kind = "scheduled"
        driving = facts.scheduled
    elif facts.deadline is not None and facts.deadline.day is not None:
        kind = "deadline"
        driving = facts.deadline
    else:
        return None

    if facts.repeat is not None:
        # Recurring: remind on TODAY's occurrence only — a completed
        # occurrence stays silent, a missed one rolls forward with the
        # series. A series anchors on Scheduled.
        if facts.scheduled is None or facts.scheduled.day is None:
            return None
        if not occurs_on_day(facts.repeat, facts.scheduled.day, today_iso):
            return None
        if today_iso in facts.completed_occurrences:
            return None
        day_iso = today_iso
    else:
        assert driving.day is not None
        if driving.day < today_iso:
            return None  # past days never fire (the Review queue owns them)
        day_iso = driving.day

    time = driving.time
    timed = time is not None and is_valid_time_of_day(time)
    resolved = time if timed and time is not None else fallback
    return TaskReminderMoment(
        task_id=facts.id,
        kind=kind,
        day_iso=day_iso,
        time=resolved,
        all_day=not timed,
    )


# --- postpone (the taskPostponeTargetOf port) ----------------------------------------


@dataclass(frozen=True)
class PostponeTarget:
    """The one-tap postpone target: the clock time to preserve (None =
    all-day)."""

    time: str | None


def postpone_target_of(facts: TaskFacts) -> PostponeTarget | None:
    """The postpone eligibility read: Scheduled-only (a deadline is never
    one-tap postponed), non-recurring (the series rolls forward), point
    values only (a range stays with the date editor). None when the gesture
    doesn't apply — callers HIDE the affordance, never dead-end it. The read
    is status-blind; surfaces offer the gesture on OPEN rows only."""
    if facts.recurring:
        return None
    if facts.scheduled is None or facts.scheduled.day is None:
        return None
    if facts.scheduled.is_range:
        return None
    return PostponeTarget(time=facts.scheduled.time)


# --- projects grouping (the taskProjectContexts port) ---------------------------------


def task_project_contexts(facts: Sequence[TaskFacts]) -> dict[str, list[str]]:
    """The Projects-group derivation: project id (or :data:`PROJECT_NONE_ID`)
    → the OPEN task ids riding it, in input order. Explicit Project values
    win (multi — one task may ride several projects); the structural
    fallback is the task's root page when that root carries the project
    class (``root_page_of`` already enforces it); neither → the "No project"
    bucket. Closed tasks are excluded from the derivation entirely."""
    by_project: dict[str, list[str]] = {}
    for task in facts:
        if task.closed:
            continue
        projects = list(task.project_ids)
        if not projects and task.root_page_id is not None:
            projects = [task.root_page_id]
        if not projects:
            projects = [PROJECT_NONE_ID]
        for project in projects:
            by_project.setdefault(project, []).append(task.id)
    return by_project


# --- store adapters (plain-row builders for the chrome) -------------------------------


def _row_value(props: Sequence[EffectiveProperty], schema_id: str) -> Any:
    for prop in props:
        if prop.property_schema_id == schema_id:
            return prop.value
    return None


def root_page_of(node_id: str, rows_by_id: Mapping[str, NodeRow]) -> str | None:
    """The task's structural project fallback: the top-level ancestor (the
    breadcrumb root) WHEN it carries the project class, else None — a task
    that IS its own root, a plain (non-project) page root, or a root riding
    the journal's date chain all name no project (scaffolding or outline
    placement, not membership). The walk is cycle-guarded like the web's."""
    seen: set[str] = set()
    current = rows_by_id.get(node_id)
    root: str | None = None
    while current is not None and current.id not in seen:
        seen.add(current.id)
        root = current.id
        if current.parent_id is None:
            break
        current = rows_by_id.get(current.parent_id)
    if root is None or root == node_id:
        return None
    root_row = rows_by_id.get(root)
    if root_row is None:
        return None
    if _PROJECT_CLASS not in root_row.class_ids:
        return None
    return root


def task_facts_of(
    node_id: str,
    props: Sequence[EffectiveProperty],
    *,
    status_options: Mapping[str, str],
    live_node_ids: frozenset[str] | None = None,
    rows_by_id: Mapping[str, NodeRow] | None = None,
) -> TaskFacts:
    """Build one task's facts from its effective property rows.

    ``status_options`` maps the live status schema's option ids to labels
    (the closedness read — an unknown option id reads as no label, never as
    closed). ``live_node_ids`` filters the explicit Project refs to nodes
    that resolve (the web's ``getNode(ref) !== undefined`` guard); None
    accepts every ref. When ``rows_by_id`` is at hand, refs must also carry
    the project class — the read-time half of the web's explicit-ref filter.
    ``rows_by_id`` feeds the root-page fallback walk; None reads no
    structural fallback.

    Fail loud (the web idiom): a present-but-corrupt Repeat value or
    metadata throws — corrupt never reads as "plain".
    """
    status_value = _row_value(props, task_property_uuid("taskStatus"))
    status_label = status_options.get(status_value) if isinstance(status_value, str) else None

    repeat: RecurrenceRule | None = None
    completed: tuple[str, ...] = ()
    for prop in props:
        if prop.property_schema_id != task_property_uuid("repeat") or prop.source != "authored":
            continue
        value = prop.value
        if not isinstance(value, str):
            # A {nodeId} text carrier must be resolved by the caller before
            # parsing (the recurrenceRuleOf contract) — the hub reads plain
            # RRULE strings; a carrier here is corrupt for this surface.
            raise ValueError(
                f"invalid recurrence value: expected an RRULE string (carrier values must be "
                f"resolved by the caller), got {value!r}"
            )
        repeat = parse_recurrence_rule(value)
        completed = tuple(completed_occurrences_of(prop.metadata))
        break

    projects: list[str] = []
    for prop in props:
        if prop.property_schema_id != task_property_uuid("project") or prop.value is None:
            continue
        ref = prop.value.get("nodeId") if isinstance(prop.value, Mapping) else prop.value
        if not isinstance(ref, str):
            continue
        if live_node_ids is not None and ref not in live_node_ids:
            continue
        # The web's read-time guard: only project-classed targets count
        # (write-time targetClassFilter guarantees it for new values; the
        # read filters legacy/defensive rows when the node rows are at hand).
        if rows_by_id is not None:
            ref_row = rows_by_id.get(ref)
            if ref_row is not None and _PROJECT_CLASS not in ref_row.class_ids:
                continue
        if ref not in projects:
            projects.append(ref)

    return TaskFacts(
        id=node_id,
        closed=status_label is not None and status_label in CLOSED_STATUSES,
        status_label=status_label,
        scheduled=task_date_value_of(_row_value(props, task_property_uuid("taskScheduled"))),
        deadline=task_date_value_of(_row_value(props, task_property_uuid("taskDeadline"))),
        repeat=repeat,
        completed_occurrences=completed,
        project_ids=tuple(projects),
        root_page_id=root_page_of(node_id, rows_by_id) if rows_by_id is not None else None,
    )
