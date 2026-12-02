"""Pure task-capture target selection: explicit candidates, the
confirmation preview, and the create batch.

Headless-testable by design: no GTK imports (the ``task_ops.py`` precedent).
Implements the capture contract of SCHEMA.md "Task management":

- **Explicit targets only.** Candidates come from the user's own search
  text over the workspace's pages and projects — an empty query yields NO
  candidates (capture never browses, never scores, never infers; the
  shared typed-link resolver's record-and-confirm design stays
  owner-deferred, and no task surface implements its own scoring rule).
- **Ambiguity requires a choice.** Several matches are listed for the user
  to pick from; nothing auto-selects the first hit.
- **Honest fallback.** Zero matches or a stale (trashed/deleted) pick
  creates the task at the default destination — a standalone task — and
  the preview says so.
- **Ordinary ops.** A project target writes the Project property (the
  membership relation); a page target writes the parent (outline
  placement); the two stay independent. The confirmation preview names
  which before anything writes.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.features import system_class_uuid, task_property_uuid
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.ui.tag_ops import renders_with_document_chrome

if TYPE_CHECKING:
    from notees_gtk.data.store import NodeRow

__all__ = [
    "CaptureTarget",
    "capture_candidates",
    "capture_preview",
    "resolve_capture_target",
    "task_capture_envelopes",
]

#: One store read (the ``card_ops.py`` shape): the node row by id with
#: TRASHED / ARCHIVED rows visible.
type StoreReads = Callable[[str], "NodeRow | None"]


@dataclass(frozen=True)
class CaptureTarget:
    """One explicitly picked capture destination: a project (the task
    carries the Project property) or a page (the task nests under it)."""

    id: str
    label: str
    kind: str  # "project" | "page"


def capture_candidates(
    rows: Sequence[NodeRow],
    extends: Mapping[str, Sequence[str]],
    query: str,
    *,
    limit: int = 50,
) -> list[CaptureTarget]:
    """The candidate list for one explicit search query.

    Pages (document-chrome nodes) and project-classed nodes (extends-aware)
    whose display label contains ``query`` (casefold), label-sorted. An
    empty/blank query yields NO candidates — capture never browses the
    workspace and never infers a target; the default destination is the
    honest answer until the user names one. Several matches are all listed
    (the user chooses — nothing auto-picks)."""
    needle = query.strip().casefold()
    if needle == "":
        return []
    by_id = {row.id: row for row in rows}
    project_descendants = _extends_descendants(system_class_uuid("project"), extends)
    out: list[CaptureTarget] = []
    for row in rows:
        if not row.is_active:
            continue
        label = (row.content_plain or "").strip() or "Untitled"
        if needle not in label.casefold():
            continue
        is_project = any(class_id in project_descendants for class_id in row.class_ids)
        if not is_project and not renders_with_document_chrome(row, by_id, extends):
            continue
        out.append(CaptureTarget(id=row.id, label=label, kind="project" if is_project else "page"))
    out.sort(key=lambda target: (target.label.casefold(), target.id))
    return out[:limit]


def _extends_descendants(class_id: str, extends: Mapping[str, Sequence[str]]) -> set[str]:
    """The class id plus every class extending it, transitively (the
    ``card_members`` closure shape)."""
    children: dict[str, list[str]] = {}
    for child, parents in extends.items():
        for parent in parents:
            children.setdefault(parent, []).append(child)
    seen = {class_id}
    queue = [class_id]
    while queue:
        current = queue.pop()
        for child in children.get(current, ()):
            if child not in seen:
                seen.add(child)
                queue.append(child)
    return seen


def resolve_capture_target(target: CaptureTarget | None, store_reads: StoreReads) -> tuple[CaptureTarget | None, bool]:
    """Revalidate the picked target at confirm time: a pick whose node has
    since vanished or been trashed is STALE — the capture falls back
    honestly to the default destination. Returns ``(effective, stale)``."""
    if target is None:
        return None, False
    row = store_reads(target.id)
    if row is None or not row.is_active:
        return None, True
    return target, False


def capture_preview(title: str, target: CaptureTarget | None, *, stale: bool = False, no_match: bool = False) -> str:
    """The confirmation preview line — the honest statement of what the
    create will do, shown BEFORE anything writes."""
    name = title.strip() or "Untitled"
    if target is not None:
        if target.kind == "project":
            return f"Create task \u201c{name}\u201d with Project \u201c{target.label}\u201d"
        return f"Create task \u201c{name}\u201d under page \u201c{target.label}\u201d"
    if stale:
        return f"The chosen target is gone — create task \u201c{name}\u201d as a standalone task"
    if no_match:
        return f"No matching page or project — create task \u201c{name}\u201d as a standalone task"
    return f"Create task \u201c{name}\u201d as a standalone task"


def task_capture_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    task_id: str,
    title: str,
    target: CaptureTarget | None,
    clock: Clock,
) -> list[RelayEnvelope]:
    """The create batch for one confirmed capture: the ``object.create``
    (the task class always; a page target parents the task as an embedded
    block — outline placement) plus, for a project target, the Project
    ``property.set`` (the membership relation). Ordinary ops only — no
    capture-specific op exists."""
    payload: dict[str, object] = {
        "objectId": task_id,
        "isEmbedded": target is not None and target.kind == "page",
        "classIds": [system_class_uuid("task")],
        "contentAst": [{"type": "text", "text": title.strip()}],
    }
    if target is not None and target.kind == "page":
        payload["parentId"] = target.id
    envelopes = [
        new_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            op_type="object.create",
            payload=payload,
            clock=clock,
            affected_node_ids=(task_id,),
        )
    ]
    if target is not None and target.kind == "project":
        envelopes.append(
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type="property.set",
                payload={
                    "objectId": task_id,
                    "propertySchemaId": task_property_uuid("project"),
                    "value": {"nodeId": target.id},
                    "idx": 0,
                },
                clock=clock,
                affected_node_ids=(task_id,),
            )
        )
    return envelopes
