"""The shared task-semantics golden vectors, run against the GTK port.

``packages/domain/vectors/task-semantics.json`` (SCHEMA.md "Task
management") is the single language-independent source the TypeScript
reference suite (``apps/web/test/task-vectors.test.tsx``) and this suite
both consume: the hub section classification, the driving date, the
reminder moment, the postpone eligibility, the Projects grouping, and the
shared close/reopen command's status + Closed-stamp batch. A semantic
change lands in the vectors first; both suites stay green on the same
bytes.

The file is read from the monorepo checkout (the GTK client lives in-tree;
CI checks the whole repo out) — never vendored, so drift is impossible by
construction.
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.dates import day_node_id, parse_iso_date
from notees_gtk.core.protocol.features import TASK_STATUS_OPTION_UUIDS, task_property_uuid
from notees_gtk.core.protocol.recurrence import parse_recurrence_rule
from notees_gtk.core.tasks import (
    CLOSED_STATUSES,
    PROJECT_NONE_ID,
    TaskDateValue,
    TaskFacts,
    in_review,
    postpone_target_of,
    task_project_contexts,
    task_reminder_moment_of,
    task_sections_of,
)
from notees_gtk.data.store import EffectiveProperty
from notees_gtk.ui.task_ops import checkbox_target_option, task_status_envelopes

VECTORS_PATH = Path(__file__).resolve().parents[3] / "packages" / "domain" / "vectors" / "task-semantics.json"

WS = "0192a000-0000-7000-8000-000000000aa1"
ACTOR = "0192a000-0000-7000-8000-000000000aa2"
DEVICE = "test-device"
TASK = "0192a000-0000-7000-8000-000000000aa3"

VECTORS: dict[str, Any] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))

TODAY: str = VECTORS["clock"]["today"]
NOW: str = VECTORS["clock"]["now"]

#: The vector vocabulary speaks option LABELS; the designed option ids are
#: the workspace-independent stand-ins both suites resolve them through.
STATUS_OPTIONS: dict[str, str] = {option_id: label for label, option_id in (
    ("Backlog", TASK_STATUS_OPTION_UUIDS["backlog"]),
    ("Pending", TASK_STATUS_OPTION_UUIDS["pending"]),
    ("Doing", TASK_STATUS_OPTION_UUIDS["doing"]),
    ("Reviewing", TASK_STATUS_OPTION_UUIDS["reviewing"]),
    ("Done", TASK_STATUS_OPTION_UUIDS["done"]),
    ("Cancelled", TASK_STATUS_OPTION_UUIDS["cancelled"]),
)}
OPTION_ID_BY_LABEL = {label: option_id for option_id, label in STATUS_OPTIONS.items()}


def _date_value(raw: dict[str, Any] | None) -> TaskDateValue | None:
    if raw is None:
        return None
    if "start" in raw or "end" in raw:
        start = raw.get("start")
        end = raw.get("end")
        day = (start or end or {}).get("date")
        return TaskDateValue(day=day, time=(start or {}).get("time"), is_range=True)
    return TaskDateValue(day=raw["date"], time=raw.get("time"), is_range=False)


def _facts(task: dict[str, Any]) -> TaskFacts:
    status = task["status"]
    return TaskFacts(
        id=task["id"],
        closed=status in CLOSED_STATUSES,
        status_label=status if status is not None else "Pending",
        scheduled=_date_value(task["scheduled"]),
        deadline=_date_value(task["deadline"]),
        repeat=parse_recurrence_rule(task["repeat"]) if task["repeat"] is not None else None,
        completed_occurrences=tuple((task["repeatMetadata"] or {}).get("completedOccurrences", ())),
        project_ids=tuple(task["projects"]),
        # The vector's rootPage kinds resolve structurally: a "project-page"
        # root is a live fallback, a plain "page" root names no project (the
        # production read enforces the project class on the root), a
        # "date-chain" root is scaffolding (None), and a null rootPage is
        # the task's own root (None).
        root_page_id=f"root-of-{task['id']}" if task["rootPage"] == "project-page" else None,
    )


class TestTaskVectors:
    @pytest.mark.parametrize("task", VECTORS["tasks"], ids=[task["id"] for task in VECTORS["tasks"]])
    def test_fixture_task(self, task: dict[str, Any]) -> None:
        facts = _facts(task)
        expect = task["expect"]

        assert facts.closed is expect["closed"]
        assert facts.driving_date == expect["drivingDate"]
        assert sorted(task_sections_of(facts, TODAY)) == sorted(expect["sections"])
        assert in_review(facts, TODAY) is expect["review"]

        moment = task_reminder_moment_of(facts, TODAY, VECTORS["allDayReminderTime"])
        if expect["reminder"] is None:
            assert moment is None
        else:
            assert moment is not None
            assert moment.kind == expect["reminder"]["kind"]
            assert moment.day_iso == expect["reminder"]["dayIso"]
            assert moment.time == expect["reminder"]["time"]
            assert moment.all_day is expect["reminder"]["allDay"]

        target = postpone_target_of(facts)
        if not expect["postpone"]["eligible"]:
            assert target is None
        else:
            assert target is not None
            assert target.time == expect["postpone"]["time"]
            # The write's target day is always tomorrow (local) — the vector
            # pins the contract's arithmetic.
            from datetime import timedelta

            assert (parse_iso_date(TODAY) + timedelta(days=1)).isoformat() == expect["postpone"]["resultDate"]

    def test_projects_grouping(self) -> None:
        all_facts = [_facts(task) for task in VECTORS["tasks"]]
        by_project = task_project_contexts(all_facts)
        for task, facts in zip(VECTORS["tasks"], all_facts, strict=True):
            expect = task["expect"]["project"]
            buckets = [project for project, ids in by_project.items() if task["id"] in ids]
            if expect["kind"] == "excluded":
                assert buckets == [], task["id"]
            elif expect["kind"] == "explicit":
                assert buckets == [expect["id"]], task["id"]
            elif expect["kind"] == "rootPage":
                assert buckets == [facts.root_page_id], task["id"]
            else:
                assert buckets == [PROJECT_NONE_ID], task["id"]


def _effective_prop(schema_id: str, value: object, *, source: str = "authored") -> EffectiveProperty:
    return EffectiveProperty(
        property_schema_id=schema_id,
        idx=0,
        element_id=f"elem-{schema_id}-0",
        schema=None,
        value=value,
        metadata=None,
        source=source,
        bound_by=None,
        hide_when_empty=None,
    )


def _gesture_target_option(gesture: dict[str, Any]) -> str:
    if gesture["kind"] == "checkbox":
        option = checkbox_target_option(gesture["done"], STATUS_OPTIONS)
        assert option is not None, "the designed options always carry Done/Pending"
        return option
    return OPTION_ID_BY_LABEL[gesture["target"]]


class TestCloseReopenVectors:
    @pytest.mark.parametrize(
        "case", VECTORS["closeReopen"]["cases"], ids=[case["name"] for case in VECTORS["closeReopen"]["cases"]]
    )
    def test_gesture_batch(self, case: dict[str, Any]) -> None:
        clock_spec = VECTORS["closeReopen"]["stampClock"]
        prior_spec = VECTORS["closeReopen"]["priorStamp"]
        status_schema = task_property_uuid("taskStatus")
        closed_schema = task_property_uuid("taskClosedDate")

        # The prior state: the effective read BEFORE the write. A null
        # priorStatus is the derived Pending default (the read still carries
        # the row, source "default"); priorStamp plants the earlier
        # transition's stamp.
        props: list[EffectiveProperty] = []
        if case["priorStatus"] is not None:
            props.append(_effective_prop(status_schema, OPTION_ID_BY_LABEL[case["priorStatus"]]))
        else:
            props.append(_effective_prop(status_schema, OPTION_ID_BY_LABEL["Pending"], source="default"))
        if case["priorStamp"]:
            props.append(
                _effective_prop(
                    closed_schema, {"nodeId": day_node_id(prior_spec["date"]), "time": prior_spec["time"]}
                )
            )

        target = _gesture_target_option(case["gesture"])
        envelopes = task_status_envelopes(
            workspace_id=WS,
            actor_id=ACTOR,
            device_id=DEVICE,
            task_id=TASK,
            target_option_id=target,
            props=props,
            status_options=STATUS_OPTIONS,
            closed_schema_present=True,
            clock=Clock(DEVICE),
            at=datetime.fromisoformat(f"{clock_spec['date']}T{clock_spec['time']}:00"),
        )

        # The batch: the status write first, the compensating Closed write
        # second — one enqueue, one optimistic apply, one sync (the web's
        # ONE undo entry).
        status_env = envelopes[0]
        assert status_env.op_type == "property.set"
        assert status_env.payload["propertySchemaId"] == status_schema
        assert status_env.payload["value"] == target
        assert STATUS_OPTIONS[target] == case["expect"]["status"]

        stamp = case["expect"]["stamp"]
        if stamp == "stamped":
            assert len(envelopes) == 2
            closed_env = envelopes[1]
            assert closed_env.op_type == "property.set"
            assert closed_env.payload["propertySchemaId"] == closed_schema
            assert closed_env.payload["value"] == {
                "nodeId": day_node_id(clock_spec["date"]),
                "time": clock_spec["time"],
            }
        elif stamp == "cleared":
            assert len(envelopes) == 2
            closed_env = envelopes[1]
            assert closed_env.op_type == "property.unset"
            assert closed_env.payload["propertySchemaId"] == closed_schema
        else:  # "kept" (a same-option rewrite) / "absent" (never closed)
            assert len(envelopes) == 1

    def test_checkbox_and_direct_selection_produce_identical_batches(self) -> None:
        """The contract's core: for the same transition, the checkbox and a
        direct Status selection build the same (op_type, payload) sequence."""
        status_schema = task_property_uuid("taskStatus")
        prior = [_effective_prop(status_schema, OPTION_ID_BY_LABEL["Pending"], source="default")]
        at = datetime.fromisoformat(f"{NOW}:00")

        def batch(target: str) -> list[tuple[str, dict[str, Any]]]:
            return [
                (env.op_type, dict(env.payload))
                for env in task_status_envelopes(
                    workspace_id=WS,
                    actor_id=ACTOR,
                    device_id=DEVICE,
                    task_id=TASK,
                    target_option_id=target,
                    props=prior,
                    status_options=STATUS_OPTIONS,
                    closed_schema_present=True,
                    clock=Clock(DEVICE),
                    at=at,
                )
            ]

        checkbox = checkbox_target_option(True, STATUS_OPTIONS)
        assert checkbox is not None
        assert batch(checkbox) == batch(OPTION_ID_BY_LABEL["Done"])

    def test_guard_arms(self) -> None:
        at = datetime.fromisoformat(f"{NOW}:00")
        # The Closed schema absent: the status write stands alone.
        alone = task_status_envelopes(
            workspace_id=WS,
            actor_id=ACTOR,
            device_id=DEVICE,
            task_id=TASK,
            target_option_id=OPTION_ID_BY_LABEL["Done"],
            props=[],
            status_options=STATUS_OPTIONS,
            closed_schema_present=False,
            clock=Clock(DEVICE),
            at=at,
        )
        assert len(alone) == 1
        # A target that is no stored option: no closedness to derive.
        foreign = task_status_envelopes(
            workspace_id=WS,
            actor_id=ACTOR,
            device_id=DEVICE,
            task_id=TASK,
            target_option_id="opt-foreign",
            props=[],
            status_options=STATUS_OPTIONS,
            closed_schema_present=True,
            clock=Clock(DEVICE),
            at=at,
        )
        assert len(foreign) == 1
