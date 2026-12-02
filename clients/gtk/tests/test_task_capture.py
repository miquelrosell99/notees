"""Tests for the pure task-capture target selection
(``notees_gtk.ui.task_capture``).

The contract (SCHEMA.md "Task management"): explicit targets only (an
empty query yields no candidates — never inference), ambiguity is listed
for an explicit choice, zero/stale candidates fall back honestly to the
standalone default, and the create batch is ordinary ops (the parent for a
page target, the Project property for a project target).
"""

from __future__ import annotations

from uuid import NAMESPACE_URL, uuid5

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.features import system_class_uuid, task_property_uuid
from notees_gtk.data.store import NodeRow
from notees_gtk.ui.task_capture import (
    CaptureTarget,
    capture_candidates,
    capture_preview,
    resolve_capture_target,
    task_capture_envelopes,
)

WS = "0192a000-0000-7000-8000-000000000bb1"
ACTOR = "0192a000-0000-7000-8000-000000000bb2"
DEVICE = "test-device"
TASK_ID = "0192a000-0000-7000-8000-000000000bb3"
PAGE_ID = "0192a000-0000-7000-8000-000000000bb4"
PROJ_ID = "0192a000-0000-7000-8000-000000000bb5"

PROJECT_CLASS = system_class_uuid("project")
TASK_CLASS = system_class_uuid("task")
SUBPROJECT = str(uuid5(NAMESPACE_URL, "notees-gtk/capture/subproject"))


def node_row(
    node_id: str,
    *,
    title: str = "",
    parent_id: str | None = None,
    is_class: bool = False,
    is_embedded: bool = False,
    class_ids: tuple[str, ...] = (),
    is_active: bool = True,
) -> NodeRow:
    return NodeRow(
        id=node_id,
        workspace_id=WS,
        parent_id=parent_id,
        is_class=is_class,
        is_embedded=is_embedded,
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
        is_active=is_active,
        content=None,
        content_plain=title,
    )


def workspace_rows() -> list[NodeRow]:
    return [
        node_row("page-alpha", title="Alpha project notes"),
        node_row("page-beta", title="Beta launch plan"),
        node_row("proj-alpha", title="Alpha", class_ids=(PROJECT_CLASS,)),
        node_row("proj-sub", title="Alpha subproject", class_ids=(SUBPROJECT,)),
        node_row("block-alpha", title="Alpha block", parent_id="page-alpha", is_embedded=True),
        node_row("page-old", title="Alpha archive", is_active=False),
        node_row("class-page", title="Alpha class", is_class=True),
    ]


EXTENDS = {SUBPROJECT: (PROJECT_CLASS,)}


class TestCandidates:
    def test_an_empty_query_yields_no_candidates(self) -> None:
        # Capture never browses and never infers — the standalone default is
        # the honest answer until the user names a target.
        assert capture_candidates(workspace_rows(), EXTENDS, "") == []
        assert capture_candidates(workspace_rows(), EXTENDS, "   ") == []

    def test_matches_pages_and_projects_with_kind_labels(self) -> None:
        found = capture_candidates(workspace_rows(), EXTENDS, "alpha")
        by_id = {target.id: target for target in found}
        assert by_id["page-alpha"].kind == "page"
        assert by_id["proj-alpha"].kind == "project"
        # The project subclass is extends-aware.
        assert by_id["proj-sub"].kind == "project"
        # Blocks, trashed nodes, and class nodes never candidate.
        assert "block-alpha" not in by_id
        assert "page-old" not in by_id
        assert "class-page" not in by_id

    def test_ambiguity_is_all_listed_label_sorted(self) -> None:
        found = capture_candidates(workspace_rows(), EXTENDS, "alpha")
        labels = [target.label for target in found]
        assert labels == sorted(labels, key=str.casefold)
        assert len(found) == 3  # nothing auto-picks — the user chooses

    def test_zero_matches_is_an_honest_empty_list(self) -> None:
        assert capture_candidates(workspace_rows(), EXTENDS, "zzz") == []


class TestPreview:
    def test_preview_names_the_destination(self) -> None:
        project = CaptureTarget(id="p", label="Alpha", kind="project")
        page = CaptureTarget(id="g", label="Notes", kind="page")
        assert capture_preview("Call ana", project) == "Create task \u201cCall ana\u201d with Project \u201cAlpha\u201d"
        assert capture_preview("Call ana", page) == "Create task \u201cCall ana\u201d under page \u201cNotes\u201d"
        assert capture_preview("Call ana", None) == "Create task \u201cCall ana\u201d as a standalone task"
        assert (
            capture_preview("Call ana", None, no_match=True)
            == "No matching page or project — create task \u201cCall ana\u201d as a standalone task"
        )
        assert (
            capture_preview("Call ana", None, stale=True)
            == "The chosen target is gone — create task \u201cCall ana\u201d as a standalone task"
        )


class TestResolve:
    def test_a_live_pick_resolves(self) -> None:
        target = CaptureTarget(id="p", label="Alpha", kind="project")
        effective, stale = resolve_capture_target(target, lambda _id: node_row("p", title="Alpha"))
        assert effective == target
        assert stale is False

    def test_a_vanished_or_trashed_pick_is_stale(self) -> None:
        target = CaptureTarget(id="p", label="Alpha", kind="project")
        assert resolve_capture_target(target, lambda _id: None) == (None, True)
        assert resolve_capture_target(target, lambda _id: node_row("p", is_active=False)) == (None, True)

    def test_no_pick_is_not_stale(self) -> None:
        assert resolve_capture_target(None, lambda _id: None) == (None, False)


class TestEnvelopes:
    def test_default_destination_is_a_standalone_task(self) -> None:
        envelopes = task_capture_envelopes(
            workspace_id=WS,
            actor_id=ACTOR,
            device_id=DEVICE,
            task_id=TASK_ID,
            title="Call ana",
            target=None,
            clock=Clock(DEVICE),
        )
        assert len(envelopes) == 1
        create = envelopes[0]
        assert create.op_type == "object.create"
        assert create.payload["isEmbedded"] is False
        assert "parentId" not in create.payload
        assert create.payload["classIds"] == [TASK_CLASS]
        assert create.payload["contentAst"] == [{"type": "text", "text": "Call ana"}]

    def test_a_page_target_parents_the_task(self) -> None:
        envelopes = task_capture_envelopes(
            workspace_id=WS,
            actor_id=ACTOR,
            device_id=DEVICE,
            task_id=TASK_ID,
            title="Call ana",
            target=CaptureTarget(id=PAGE_ID, label="Alpha project notes", kind="page"),
            clock=Clock(DEVICE),
        )
        assert len(envelopes) == 1
        create = envelopes[0]
        assert create.payload["parentId"] == PAGE_ID
        assert create.payload["isEmbedded"] is True

    def test_a_project_target_writes_the_property(self) -> None:
        envelopes = task_capture_envelopes(
            workspace_id=WS,
            actor_id=ACTOR,
            device_id=DEVICE,
            task_id=TASK_ID,
            title="Call ana",
            target=CaptureTarget(id=PROJ_ID, label="Alpha", kind="project"),
            clock=Clock(DEVICE),
        )
        assert [env.op_type for env in envelopes] == ["object.create", "property.set"]
        create, prop = envelopes
        assert "parentId" not in create.payload  # membership is the meaning — placement untouched
        assert prop.payload["propertySchemaId"] == task_property_uuid("project")
        assert prop.payload["value"] == {"nodeId": PROJ_ID}
