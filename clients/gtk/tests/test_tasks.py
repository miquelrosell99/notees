"""Tests for the pure task reads (``notees_gtk.core.tasks``).

Headless like the module under test: synthetic ``TaskFacts`` /
``EffectiveProperty`` / ``NodeRow`` fixtures, no store and no GTK. The
shared golden vectors (``test_task_vectors.py``) pin the same semantics
against the cross-client fixture set; this suite covers the arms the
vectors don't enumerate (adapter guards, fail-loud corruption, the
root-page walk, section edge overlaps).
"""

from __future__ import annotations

from uuid import NAMESPACE_URL, uuid5

import pytest

from notees_gtk.core.protocol.dates import day_node_id
from notees_gtk.core.protocol.features import system_class_uuid, task_property_uuid
from notees_gtk.core.protocol.recurrence import RecurrenceRule
from notees_gtk.core.tasks import (
    PROJECT_NONE_ID,
    TaskDateValue,
    TaskFacts,
    hub_model,
    in_review,
    is_valid_time_of_day,
    postpone_target_of,
    root_page_of,
    task_date_value_of,
    task_facts_of,
    task_members,
    task_project_contexts,
    task_reminder_moment_of,
    task_sections_of,
)
from notees_gtk.data.store import EffectiveProperty, NodeRow

WS = "ws-tasks"
TODAY = "2026-03-11"  # a Wednesday

TASK_CLASS = system_class_uuid("task")
YEAR_CLASS = system_class_uuid("year")
STATUS = task_property_uuid("taskStatus")
SCHEDULED = task_property_uuid("taskScheduled")
DEADLINE = task_property_uuid("taskDeadline")
CLOSED = task_property_uuid("taskClosedDate")
REPEAT = task_property_uuid("repeat")
PROJECT = task_property_uuid("project")

STATUS_OPTIONS = {
    "opt-backlog": "Backlog",
    "opt-pending": "Pending",
    "opt-doing": "Doing",
    "opt-done": "Done",
    "opt-cancelled": "Cancelled",
}


def facts(**overrides: object) -> TaskFacts:
    base: dict[str, object] = {
        "id": "task-1",
        "closed": False,
        "status_label": "Pending",
        "scheduled": None,
        "deadline": None,
        "repeat": None,
    }
    base.update(overrides)
    return TaskFacts(**base)  # type: ignore[arg-type]


def point(day: str, time: str | None = None) -> TaskDateValue:
    return TaskDateValue(day=day, time=time, is_range=False)


class TestSections:
    def test_closed_tasks_reach_only_the_unfiltered_scope(self) -> None:
        closed = facts(closed=True, status_label="Done", scheduled=point("2026-03-01"))
        assert task_sections_of(closed, TODAY) == ("all",)

    def test_driving_day_is_the_earliest_of_the_two_dates(self) -> None:
        # The deadline is past while the scheduled day is future → Overdue.
        both = facts(scheduled=point("2026-03-20"), deadline=point("2026-03-08"))
        assert task_sections_of(both, TODAY) == ("all", "overdue")

    def test_today_requires_no_past_date(self) -> None:
        mixed = facts(scheduled=point("2026-03-01"), deadline=point(TODAY))
        assert task_sections_of(mixed, TODAY) == ("all", "overdue")

    def test_upcoming_needs_a_future_date_and_no_past_or_today(self) -> None:
        assert task_sections_of(facts(scheduled=point("2026-03-20")), TODAY) == ("all", "upcoming")
        assert task_sections_of(facts(deadline=point("2026-03-12")), TODAY) == ("all", "upcoming")

    def test_unscheduled_is_the_no_dates_sweep(self) -> None:
        assert task_sections_of(facts(), TODAY) == ("all", "unscheduled")

    def test_a_valueless_datetime_row_is_not_a_date(self) -> None:
        unresolvable = facts(scheduled=TaskDateValue(day=None, time=None, is_range=False))
        assert task_sections_of(unresolvable, TODAY) == ("all", "unscheduled")


class TestReview:
    def test_review_is_overdue_minus_recurring(self) -> None:
        overdue = facts(scheduled=point("2026-03-01"))
        assert in_review(overdue, TODAY) is True
        recurring = facts(scheduled=point("2026-03-01"), repeat=RecurrenceRule(freq="weekly", interval=1))
        assert in_review(recurring, TODAY) is False
        closed = facts(closed=True, status_label="Done", scheduled=point("2026-03-01"))
        assert in_review(closed, TODAY) is False
        assert in_review(facts(scheduled=point(TODAY)), TODAY) is False
        assert in_review(facts(), TODAY) is False

    def test_a_rule_without_an_anchor_reads_as_plain(self) -> None:
        # repeatFactsOfNode's null arm: the series occurs nowhere.
        unanchored = facts(repeat=RecurrenceRule(freq="daily", interval=1))
        assert unanchored.recurring is False
        assert in_review(facts(deadline=point("2026-03-01"), repeat=RecurrenceRule(freq="daily", interval=1)), TODAY) is False
        # …but a deadline DOES anchor the series (the web driving-date fallback).
        anchored = facts(deadline=point("2026-03-01"), repeat=RecurrenceRule(freq="daily", interval=1))
        assert anchored.recurring is True


class TestReminders:
    def test_timed_scheduled_fires_at_its_clock_time(self) -> None:
        moment = task_reminder_moment_of(facts(scheduled=point(TODAY, "14:30")), TODAY, "09:00")
        assert moment is not None
        assert (moment.kind, moment.day_iso, moment.time, moment.all_day) == ("scheduled", TODAY, "14:30", False)

    def test_all_day_fires_at_the_default_with_fallback(self) -> None:
        moment = task_reminder_moment_of(facts(scheduled=point(TODAY)), TODAY, "not-a-time")
        assert moment is not None
        assert (moment.time, moment.all_day) == ("09:00", True)

    def test_scheduled_wins_over_an_earlier_deadline(self) -> None:
        both = facts(scheduled=point("2026-03-13", "10:00"), deadline=point("2026-03-10"))
        moment = task_reminder_moment_of(both, TODAY, "09:00")
        assert moment is not None
        assert (moment.kind, moment.day_iso) == ("scheduled", "2026-03-13")

    def test_deadline_drives_when_no_scheduled(self) -> None:
        moment = task_reminder_moment_of(facts(deadline=point("2026-03-15", "18:00")), TODAY, "09:00")
        assert moment is not None
        assert (moment.kind, moment.time) == ("deadline", "18:00")

    def test_closed_and_past_days_never_remind(self) -> None:
        assert task_reminder_moment_of(facts(closed=True, status_label="Done", scheduled=point(TODAY)), TODAY, "09:00") is None
        assert task_reminder_moment_of(facts(scheduled=point("2026-03-01")), TODAY, "09:00") is None
        assert task_reminder_moment_of(facts(), TODAY, "09:00") is None

    def test_recurring_reminds_on_todays_open_occurrence_only(self) -> None:
        weekly = RecurrenceRule(freq="weekly", interval=1)
        occurs = facts(scheduled=point("2026-03-04", "07:45"), repeat=weekly)
        moment = task_reminder_moment_of(occurs, TODAY, "09:00")
        assert moment is not None
        assert (moment.day_iso, moment.time) == (TODAY, "07:45")
        completed = facts(
            scheduled=point("2026-03-04", "07:45"), repeat=weekly, completed_occurrences=(TODAY,)
        )
        assert task_reminder_moment_of(completed, TODAY, "09:00") is None
        not_today = facts(scheduled=point("2026-03-05"), repeat=weekly)
        assert task_reminder_moment_of(not_today, TODAY, "09:00") is None
        # A series anchors on Scheduled — a deadline-only recurring task never reminds.
        deadline_only = facts(deadline=point("2026-03-15"), repeat=weekly)
        assert task_reminder_moment_of(deadline_only, TODAY, "09:00") is None


class TestPostpone:
    def test_eligibility(self) -> None:
        target = postpone_target_of(facts(scheduled=point("2026-03-09", "14:30")))
        assert target is not None and target.time == "14:30"
        assert postpone_target_of(facts(scheduled=point("2026-03-09"))) is not None
        assert postpone_target_of(facts(deadline=point("2026-03-09"))) is None  # deadline-only
        assert postpone_target_of(facts()) is None
        ranged = facts(scheduled=TaskDateValue(day="2026-03-09", time=None, is_range=True))
        assert postpone_target_of(ranged) is None
        recurring = facts(scheduled=point("2026-03-09"), repeat=RecurrenceRule(freq="daily", interval=1))
        assert postpone_target_of(recurring) is None

    def test_the_read_is_status_blind(self) -> None:
        # The affordance renders on OPEN rows only (the surface's gate); the
        # eligibility read itself ignores the status.
        closed = facts(closed=True, status_label="Done", scheduled=point("2026-03-09"))
        assert postpone_target_of(closed) is not None


class TestProjects:
    def test_grouping(self) -> None:
        tasks = [
            facts(id="t-explicit", project_ids=("proj-a",)),
            facts(id="t-multi", project_ids=("proj-a", "proj-b")),
            facts(id="t-root", root_page_id="page-1"),
            facts(id="t-none"),
            facts(id="t-closed", closed=True, status_label="Done", project_ids=("proj-a",)),
        ]
        by_project = task_project_contexts(tasks)
        assert by_project["proj-a"] == ["t-explicit", "t-multi"]
        assert by_project["proj-b"] == ["t-multi"]
        assert by_project["page-1"] == ["t-root"]
        assert by_project[PROJECT_NONE_ID] == ["t-none"]
        assert "t-closed" not in {task for ids in by_project.values() for task in ids}


class TestDateValueGrammar:
    def test_point_and_range_resolution(self) -> None:
        day = day_node_id("2026-03-09")
        assert task_date_value_of({"nodeId": day}) == TaskDateValue(day="2026-03-09", time=None, is_range=False)
        assert task_date_value_of({"nodeId": day, "time": "14:30"}) == TaskDateValue(
            day="2026-03-09", time="14:30", is_range=False
        )
        ranged = task_date_value_of({"start": {"nodeId": day, "time": "09:00"}, "end": {"nodeId": day_node_id("2026-03-12")}})
        assert ranged == TaskDateValue(day="2026-03-09", time="09:00", is_range=True)
        open_start = task_date_value_of({"start": None, "end": {"nodeId": day}})
        assert open_start is not None and open_start.day == "2026-03-09" and open_start.is_range is True
        assert task_date_value_of(None) is None
        assert task_date_value_of({"nodeId": "not-a-date"}) == TaskDateValue(day=None, time=None, is_range=False)

    def test_time_validation(self) -> None:
        assert is_valid_time_of_day("09:00") is True
        assert is_valid_time_of_day("23:59") is True
        assert is_valid_time_of_day("24:00") is False
        assert is_valid_time_of_day("9:00") is False


# --- the store adapters ----------------------------------------------------------


def node_row(
    node_id: str,
    *,
    parent_id: str | None = None,
    class_ids: tuple[str, ...] = (),
) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id=WS,
        parent_id=parent_id,
        is_class=False,
        is_embedded=parent_id is not None,
        name=None,
        class_ids=class_ids,
        tag_ids=(),
        icon=None,
        color=None,
        cover_asset_id=None,
        banner_asset_id=None,
        aliased_node_id=None,
        description=None,
        list_style=None,
        parentless_role=None,
        is_active=True,
        content=None,
        content_plain="",
    )


def effective_prop(
    schema_id: str,
    value: object,
    *,
    idx: int = 0,
    source: str = "authored",
    metadata: dict[str, object] | None = None,
) -> EffectiveProperty:
    return EffectiveProperty(
        property_schema_id=schema_id,
        idx=idx,
        element_id=f"elem-{schema_id}-{idx}",
        schema=None,
        value=value,
        metadata=metadata,
        source=source,
        bound_by=None,
        hide_when_empty=None,
    )


class TestRootPage:
    def test_a_project_classed_root_is_the_fallback(self) -> None:
        rows = {
            "task": node_row("task", parent_id="block"),
            "block": node_row("block", parent_id="page"),
            "page": node_row("page", class_ids=(system_class_uuid("project"),)),
        }
        assert root_page_of("task", rows) == "page"

    def test_a_plain_page_root_names_no_project(self) -> None:
        rows = {
            "task": node_row("task", parent_id="page"),
            "page": node_row("page"),
        }
        assert root_page_of("task", rows) is None

    def test_own_root_and_date_chain_roots_name_no_project(self) -> None:
        assert root_page_of("task", {"task": node_row("task")}) is None
        day_rows = {
            "task": node_row("task", parent_id="day"),
            "day": node_row("day", parent_id="month", class_ids=(system_class_uuid("day"),)),
            "month": node_row("month", parent_id="year", class_ids=(system_class_uuid("month"),)),
            "year": node_row("year", class_ids=(YEAR_CLASS,)),
        }
        assert root_page_of("task", day_rows) is None

    def test_a_cycle_is_cut_off(self) -> None:
        rows = {
            "task": node_row("task", parent_id="a"),
            "a": node_row("a", parent_id="b"),
            "b": node_row("b", parent_id="a"),
        }
        assert root_page_of("task", rows) in (None, "a", "b")


class TestHubModel:
    def _fixture(self) -> list[TaskFacts]:
        return [
            facts(id="t-overdue", scheduled=point("2026-03-09", "14:30")),
            facts(id="t-today", scheduled=point(TODAY)),
            facts(id="t-upcoming", scheduled=point("2026-03-20")),
            facts(id="t-unscheduled"),
            facts(id="t-review", deadline=point("2026-03-01")),
            facts(id="t-done", closed=True, status_label="Done", scheduled=point("2026-03-02")),
            facts(id="t-project", project_ids=("proj-a",)),
        ]

    def test_section_counts_and_review(self) -> None:
        model = hub_model(self._fixture(), selected="all", today_iso=TODAY)
        counts = dict(model.section_counts)
        assert counts == {
            "all": 7,
            "overdue": 2,  # t-overdue + t-review (recurring-free, driving past)
            "today": 1,
            "upcoming": 1,
            "unscheduled": 2,
            "review": 2,  # the same two — no recurring fixture here
        }

    def test_scope_rows_and_ordering(self) -> None:
        model = hub_model(self._fixture(), selected="overdue", today_iso=TODAY)
        assert [row.id for row in model.rows] == ["t-review", "t-overdue"]  # driving day ascending
        all_model = hub_model(self._fixture(), selected="all", today_iso=TODAY)
        assert [row.id for row in all_model.rows][-2:] == ["t-project", "t-unscheduled"]  # undated last, id tiebreak
        project_model = hub_model(self._fixture(), selected="project:proj-a", today_iso=TODAY)
        assert [row.id for row in project_model.rows] == ["t-project"]

    def test_stale_selection_falls_back_to_today(self) -> None:
        assert hub_model(self._fixture(), selected="bogus", today_iso=TODAY).selected == "today"
        assert hub_model(self._fixture(), selected="project:ghost", today_iso=TODAY).selected == "today"

    def test_empty_states(self) -> None:
        model = hub_model([], selected="today", today_iso=TODAY)
        assert model.rows == ()
        assert dict(model.section_counts)["today"] == 0
        assert model.project_buckets == ()

    def test_row_postpone_gate(self) -> None:
        model = hub_model(self._fixture(), selected="all", today_iso=TODAY)
        gates = {row.id: row.postpone for row in model.rows}
        assert gates["t-overdue"] is True
        assert gates["t-done"] is False  # closed rows never carry the gesture
        assert gates["t-review"] is False  # deadline-driven
        assert gates["t-unscheduled"] is False

    def test_task_members_extends_aware(self) -> None:
        subclass = str(uuid5(NAMESPACE_URL, "notees-gtk/tasks/subclass"))
        rows = [
            node_row("plain"),
            node_row("task", class_ids=(TASK_CLASS,)),
            node_row("sub", class_ids=(subclass,)),
        ]
        members = task_members(rows, {subclass: (TASK_CLASS,)})
        assert [row.id for row in members] == ["task", "sub"]


class TestFactsAdapter:
    def test_full_read(self) -> None:
        props = [
            effective_prop(STATUS, "opt-doing", source="authored"),
            effective_prop(SCHEDULED, {"nodeId": day_node_id("2026-03-09"), "time": "14:30"}),
            effective_prop(DEADLINE, {"nodeId": day_node_id("2026-03-20")}),
            effective_prop(REPEAT, "RRULE:FREQ=WEEKLY", metadata={"completedOccurrences": ["2026-03-11"]}),
            effective_prop(PROJECT, {"nodeId": "proj-a"}),
        ]
        rows = {
            "task": node_row("task", parent_id="page"),
            "page": node_row("page", class_ids=(system_class_uuid("project"),)),
        }
        built = task_facts_of("task", props, status_options=STATUS_OPTIONS, rows_by_id=rows)
        assert built.closed is False
        assert built.status_label == "Doing"
        assert built.scheduled == TaskDateValue(day="2026-03-09", time="14:30", is_range=False)
        assert built.deadline is not None and built.deadline.day == "2026-03-20"
        assert built.repeat == RecurrenceRule(freq="weekly", interval=1)
        assert built.completed_occurrences == ("2026-03-11",)
        assert built.project_ids == ("proj-a",)
        assert built.root_page_id == "page"
        assert built.recurring is True

    def test_derived_pending_is_open(self) -> None:
        props = [effective_prop(STATUS, "opt-pending", source="default")]
        built = task_facts_of("task", props, status_options=STATUS_OPTIONS)
        assert built.closed is False
        assert built.status_label == "Pending"

    def test_closed_labels(self) -> None:
        for label, option in (("Done", "opt-done"), ("Cancelled", "opt-cancelled")):
            built = task_facts_of("task", [effective_prop(STATUS, option)], status_options=STATUS_OPTIONS)
            assert built.closed is True, label
        unknown = task_facts_of("task", [effective_prop(STATUS, "opt-foreign")], status_options=STATUS_OPTIONS)
        assert unknown.closed is False
        assert unknown.status_label is None

    def test_unresolvable_project_refs_drop(self) -> None:
        props = [effective_prop(PROJECT, {"nodeId": "ghost"})]
        built = task_facts_of("task", props, status_options=STATUS_OPTIONS, live_node_ids=frozenset({"proj-a"}))
        assert built.project_ids == ()

    def test_non_project_refs_drop_when_rows_are_at_hand(self) -> None:
        # The read-time half of the web's filter: an explicit Project ref
        # resolving to a node WITHOUT the project class names no project.
        props = [effective_prop(PROJECT, {"nodeId": "note-a"})]
        plain_rows = {"note-a": node_row("note-a")}
        built = task_facts_of("task", props, status_options=STATUS_OPTIONS, rows_by_id=plain_rows)
        assert built.project_ids == ()
        classed_rows = {"note-a": node_row("note-a", class_ids=(system_class_uuid("project"),))}
        built = task_facts_of("task", props, status_options=STATUS_OPTIONS, rows_by_id=classed_rows)
        assert built.project_ids == ("note-a",)

    def test_corrupt_repeat_throws(self) -> None:
        with pytest.raises(ValueError):
            task_facts_of("task", [effective_prop(REPEAT, "daily")], status_options=STATUS_OPTIONS)
        with pytest.raises(ValueError):
            task_facts_of(
                "task",
                [effective_prop(REPEAT, "RRULE:FREQ=DAILY", metadata={"completedOccurrences": "yes"})],
                status_options=STATUS_OPTIONS,
            )
        with pytest.raises(ValueError):
            task_facts_of(
                "task",
                [effective_prop(REPEAT, {"nodeId": str(uuid5(NAMESPACE_URL, "carrier"))})],
                status_options=STATUS_OPTIONS,
            )
