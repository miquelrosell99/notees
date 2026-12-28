# Workflows

A **workflow rule** watches operations applied to a workspace and reacts: *when X happens to a node that matches Y, do Z*. Rules are automation for the graph, not plugins. Web and Flutter **Settings → Automation** manage the shared definitions and run audit; each evaluation client writes actions as ordinary envelopes, so every device converges on them. The API is documented in [api.md](../api.md), with loop and audit details in the [developer runbook](../developers/workflows.md).

- **X — the trigger.** A node was created (`object.create`), a property was set (`property.set`), or a class was assigned (`class.assign`, the semantic name for an `object.create` carrier carrying class ids).
- **Y — the criteria.** The QueryAST v2 language used by saved views and query blocks ([queries.md](queries.md)). Criteria are node filters, never grouped reports, so aggregations are rejected at creation and editing.
- **Z — the action.** Set a property (`property.set` with a fixed value and optional slot index) or assign a class (`class.assign`). Evaluation clients write these through the normal operation path with `rules-engine` provenance.

A rule's effects are evaluated once more, but a match there is recorded as `skipped_depth_cap` rather than executed, so one batch fires at most one hop. A rule's own actions never re-trigger that rule; a causal loop is recorded as `skipped_loop`. Triggers cover creates and property/class writes, not moves, deletes, or restores. Every firing attempt lands in an append-only run audit (`GET /api/workflows/:id/runs`); a failed action is audited and does not block the triggering write. Rules live in the server's coordination database, not the operation log. Any signed-in principal can read rules and runs, while only the owner/admin or operator key can create, change, or delete them.

The native Flutter surface creates and edits rules with strict local QueryAST and action validation, pauses/resumes them, shows the newest run outcome, refreshes the audit, and confirms deletion. Flutter evaluates freshly applied remote envelopes on-device, writes actions through its durable outbox with `rules-engine` provenance, enforces the same loop/depth policy, and uploads acknowledged-action run rows.

On Flutter, only **live** post-bootstrap envelopes are eligible for rule evaluation: a fresh device's initial from-zero history pull and a checkpoint restore plus its catch-up tail are treated as replay and fire **zero** historical rule actions. After bootstrap finishes, a later incremental pull (for example after reconnecting offline) evaluates genuinely new matching remote envelopes once, while duplicate deliveries and rebuild replays stay suppressed.

Example — flag every new Paper for review:

```bash
curl -s -X POST localhost:8377/api/workflows \
  -H "X-API-Key: $NOTEES_API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "name": "Flag new papers",
    "trigger": {"opType": "object.create"},
    "criteria": {"version": 2, "scope": {"type": "entire_workspace"},
      "root": {"type": "group", "logic": "and", "children": []}},
    "actions": [{"type": "property.set",
      "propertySchemaId": "<review-schema-uuid>", "value": "needs review", "idx": 0}]
  }'
```

`GET/PATCH/DELETE /api/workflows[/:id]` complete the CRUD, and `GET /api/workflows/:id/runs` returns the newest audit rows first.
