"""Pure task write-envelope builders: the shared close/reopen command and
the one-tap postpone.

Headless-testable by design: no GTK imports here (the ``card_ops.py``
precedent keeps pure op builders under ``ui/`` importable without the
``ui`` extra). Ports, from the Notees monorepo (SCHEMA.md "Task
management"):

- :func:`task_status_envelopes` — the ONE shared close/reopen command every
  gesture funnels through (the checkbox AND a direct Status selection,
  ``task-closed-sync.ts`` + the ``client.ts`` taskStatus write seam): the
  status ``property.set`` plus the ``Closed`` stamp/clear in ONE batch (the
  web's single undo entry; the GTK batch is one enqueue + one optimistic
  apply + one sync). Entering the closed set (Done/Cancelled) stamps the
  transition's local day + wall-clock time; a rewrite of the SAME closed
  option keeps the original stamp (never a bump); leaving the closed set
  clears it. Honest no-op guards: the Closed schema absent, or the target
  not a stored option id (no label, no closedness to derive).
- :func:`postpone_task_envelopes` — ``calendarRows.ts``
  ``postponeTaskToTomorrow``: the date-chain ensure for tomorrow plus the
  Scheduled POINT rewrite preserving the clock time, at the row's existing
  idx. Eligibility is the caller's read (``core.tasks.postpone_target_of``)
  — the builder trusts it and fails loud on a range/anchorless write.

The window enqueues each batch in order with the optimistic mirror apply
(the ``_enqueue_tag_write`` pattern).
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from datetime import datetime, timedelta
from typing import TYPE_CHECKING

from notees_gtk.core.protocol.clock import Clock
from notees_gtk.core.protocol.dates import day_node_id, parse_iso_date
from notees_gtk.core.protocol.features import task_property_uuid
from notees_gtk.core.protocol.models import RelayEnvelope, new_envelope
from notees_gtk.core.tasks import CLOSED_STATUSES, PostponeTarget
from notees_gtk.ui.card_ops import date_chain_envelopes

if TYPE_CHECKING:
    from notees_gtk.data.store import EffectiveProperty, NodeRow

__all__ = [
    "checkbox_target_option",
    "postpone_task_envelopes",
    "task_status_envelopes",
]

#: One store read the pure builders take (the ``card_ops.py`` shape): the
#: node row by id with TRASHED / ARCHIVED rows visible.
type StoreReads = Callable[[str], NodeRow | None]


def _idx_of(props: Sequence[EffectiveProperty], schema_id: str) -> int:
    """The row's EXISTING idx for ``schema_id`` (the taskCycle precedent) —
    default 0 when the effective read carries no such row."""
    for prop in props:
        if prop.property_schema_id == schema_id:
            return prop.idx
    return 0


def _value_of(props: Sequence[EffectiveProperty], schema_id: str) -> object:
    for prop in props:
        if prop.property_schema_id == schema_id:
            return prop.value
    return None


def checkbox_target_option(done: bool, status_options: Mapping[str, str]) -> str | None:
    """The checkbox gesture's target option id: closing writes **Done**,
    reopening authors **Pending** (a derived default cannot shadow an
    authored Done row — the reopen MUST author). Resolved by LABEL against
    the live schema's stored options; None when the workspace renamed the
    option away (an honest decline — never a designed-UUID write)."""
    label = "Done" if done else "Pending"
    for option_id, option_label in status_options.items():
        if option_label == label:
            return option_id
    return None


def task_status_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    task_id: str,
    target_option_id: str,
    props: Sequence[EffectiveProperty],
    status_options: Mapping[str, str],
    closed_schema_present: bool,
    clock: Clock,
    at: datetime,
) -> list[RelayEnvelope]:
    """The shared close/reopen command: the status write + the ``Closed``
    stamp/clear as ONE batch.

    ``props`` is the task's effective read BEFORE the write (the prior
    status value is the only honest transition test); ``status_options``
    maps the live schema's option ids to labels; ``at`` is the transition's
    local wall-clock (injected for the specs). The batch is the status
    ``property.set`` first, the compensating Closed write second — one
    enqueue, one optimistic apply, one sync.
    """
    status_schema_id = task_property_uuid("taskStatus")
    closed_schema_id = task_property_uuid("taskClosedDate")

    envelopes = [
        new_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            op_type="property.set",
            payload={
                "objectId": task_id,
                "propertySchemaId": status_schema_id,
                "value": target_option_id,
                "idx": _idx_of(props, status_schema_id),
            },
            clock=clock,
            affected_node_ids=(task_id,),
        )
    ]

    if not closed_schema_present:
        return envelopes  # nothing to stamp against — the status write stands alone
    label = status_options.get(target_option_id)
    if label is None:
        return envelopes  # not a stored option — no closedness to derive

    prior_status = _value_of(props, status_schema_id)
    closed_value = _value_of(props, closed_schema_id)

    if label in CLOSED_STATUSES:
        # A rewrite of the SAME closed option is not a transition — keep the
        # original stamp. (A drifted row — closed status, missing Closed —
        # stamps now: the heal arm.)
        if prior_status == target_option_id and closed_value is not None:
            return envelopes
        envelopes.append(
            new_envelope(
                workspace_id=workspace_id,
                actor_id=actor_id,
                device_id=device_id,
                op_type="property.set",
                payload={
                    "objectId": task_id,
                    "propertySchemaId": closed_schema_id,
                    "value": {
                        "nodeId": day_node_id(at.date().isoformat()),
                        "time": f"{at.hour:02d}:{at.minute:02d}",
                    },
                    "idx": _idx_of(props, closed_schema_id),
                },
                clock=clock,
                affected_node_ids=(task_id,),
            )
        )
        return envelopes

    if closed_value is None:
        return envelopes
    envelopes.append(
        new_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            op_type="property.unset",
            payload={
                "objectId": task_id,
                "propertySchemaId": closed_schema_id,
                "idx": _idx_of(props, closed_schema_id),
            },
            clock=clock,
            affected_node_ids=(task_id,),
        )
    )
    return envelopes


def postpone_task_envelopes(
    *,
    workspace_id: str,
    actor_id: str,
    device_id: str,
    task_id: str,
    target: PostponeTarget,
    props: Sequence[EffectiveProperty],
    store_reads: StoreReads,
    clock: Clock,
    today_iso: str,
) -> list[RelayEnvelope]:
    """The postpone write: Scheduled → tomorrow (local), the clock time and
    the slot address preserved — the date-chain ensure for tomorrow first,
    the Scheduled ``property.set`` second. One batch = one sync. The
    caller's ``postpone_target_of`` read already refused recurring tasks,
    ranges, and deadline-only rows; the Scheduled day must resolve here
    (fail loud — a write against nothing is a bug, never a silent no-op)."""
    scheduled_schema_id = task_property_uuid("taskScheduled")
    if _value_of(props, scheduled_schema_id) is None:
        raise ValueError("postpone write needs an authored Scheduled value, got none")
    tomorrow_iso = (parse_iso_date(today_iso) + timedelta(days=1)).isoformat()
    envelopes = date_chain_envelopes(
        workspace_id=workspace_id,
        actor_id=actor_id,
        device_id=device_id,
        iso_day=tomorrow_iso,
        store_reads=store_reads,
        clock=clock,
    )
    value: dict[str, object] = {"nodeId": day_node_id(tomorrow_iso)}
    if target.time is not None:
        value["time"] = target.time
    envelopes.append(
        new_envelope(
            workspace_id=workspace_id,
            actor_id=actor_id,
            device_id=device_id,
            op_type="property.set",
            payload={
                "objectId": task_id,
                "propertySchemaId": scheduled_schema_id,
                "value": value,
                "idx": _idx_of(props, scheduled_schema_id),
            },
            clock=clock,
            affected_node_ids=(task_id,),
        )
    )
    return envelopes
