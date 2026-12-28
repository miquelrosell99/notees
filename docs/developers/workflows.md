# Workflow rules

Workflow rules react to operations applied to a workspace: *when X happens to
nodes that match Y criteria, do Z*. Definitions and run audit are coordination
state; effects are ordinary operation envelopes written by evaluation clients.
The sync relay stores sealed envelopes and coordination rows but evaluates no
content.

## Coordination state and effects

Rule definitions live in `relay.db` (`workflow_rule`), outside the operation
log. Rule CRUD authors no envelopes. The append-only audit lives in
`workflow_run`, also outside the log.

Effects use the existing wire operations: `property.set`, or `object.create`
carrying `classIds` for the semantic `class.assign` action. They carry the
`rules-engine` client claim and pass through the client's normal sealed write
path. Every derived store converges on them; there is no rule-specific op type,
wire change, or fixture family.

Caps: 100 rules per workspace, 10 actions per rule. The audit has no retention
sweep.

## X / Y / Z

- **Trigger:** `object.create`, `property.set`, or `class.assign`. The semantic
  class trigger matches an `object.create` carrier with a non-empty `classIds`;
  there is no separate `class.assign` wire op.
- **Criteria:** QueryAST v2 compiled against the evaluation client's derived
  SQLite projection. Criteria are node filters, never grouped reports;
  aggregation is rejected at creation. `{today}`-style placeholders resolve
  against the evaluation clock. Each tripped envelope contributes its valid
  `affectedNodeIds` plus payload `objectId`/`classId` as probe candidates.
- **Actions:** `property.set` with `propertySchemaId`, fixed `value`, and slot
  `idx`, or `class.assign` with `classId`. Creation validates the translated
  payload against the existing operation schema.

## Evaluation point

Web and Flutter evaluate after freshly decrypted remote envelopes have been
applied to the local projection, so criteria reads include the triggering
batch. Idempotent replays, historical wipe/rebuild replay, and envelopes
ignored by the applier are excluded, so duplicate delivery cannot re-fire a
rule. Flutter additionally keeps a session-scoped rule/trigger-envelope/node
identity set to prevent repeat execution when a checkpoint restore re-presents
the same match. Flutter also treats initial cursor-zero cold replay
(`cursorAtGenerationStart == 0`) and any generation that restored a snapshot
(including its catch-up tail, tracked via the separate `suppressWorkflows`
flag — never the `verifiedSeq`-promotion `replaying` flag) as replay and skips
scheduling workflow evaluation for them; reconnect pulls on an established
cursor > 0 evaluate newly arriving matching envelopes once. Each enabled rule
is compiled once per batch, and candidate node ids per `(envelope, rule)` pair
are matched with batched `WHERE q.uuid IN (...)` SQL probes (chunked at 400
placeholders, `workflow.match_queries` counter) instead of one SQL probe per
candidate — per-candidate `_fire` order, loop/depth guards, and run-audit
outcomes stay unchanged. A criteria non-match writes nothing and records no run.

Evaluation is per device: multiple devices may author equivalent actions for
the same trigger. Property writes converge by the normal LWW rules and class
adds by OR-Set add-wins. Each device records its own audit row.

Web enqueues and pushes actions, then lists only relay-acknowledged ids in the
run. Flutter enqueues into the durable outbox, applies the local echo, flushes,
and applies the same acknowledged-id rule. Flutter serializes evaluation
batches and awaits queued evaluations before switching workspace custody.
Rule-definition reads use a 30-second cache; serverless mode performs no rule
API requests.

## Loop and depth policy

Ordinary client envelopes are depth 0. Envelopes stamped `rules-engine` are
depth 1. A map from authored action-envelope ids to their causal rule chains
carries loop information into the later sync echo.

- A rule matched again in its own causal chain records `skipped_loop` and
  writes nothing.
- A different rule matched at depth 1 records `skipped_depth_cap` and writes
  nothing.
- The batch-level chain prevents repeated firings within one evaluation.
  Termination is structural: depth-1 matches never author another hop.

Both outcomes appear in the audit, making loop prevention observable.

## Failure policy

An unreadable rule list, invalid stored criteria, or failed criteria probe
skips evaluation without failing sync. An action write failure records
`actions_failed` with the error detail and does not roll back the triggering
envelope. Successful submissions record `actions_written`, including an empty
`actionsWritten` list when the relay acknowledged none of the authored ids.

Run upload is best-effort. Web and Flutter keep a bounded in-memory session
buffer and post rows to the coordination API; an unavailable audit endpoint
does not block evaluation.

## API and authorization

Read (`GET /api/workflows`, `GET /api/workflows/:id/runs`) accepts any
authenticated principal. Create, patch, and delete require the operator key,
an administrator, or the default workspace owner. Run upload accepts any
authenticated principal and validates a strict body of one to 100 rows.

`GET /api/workflows/:id/runs` returns the newest 200 rows first: trigger id,
matched node, acknowledged action ids, outcome, detail, and timestamp.

## Native surfaces

Web and Flutter **Settings → Automation** create and edit rules, validate
QueryAST and actions locally, pause/resume, show the newest run, refresh the
audit, and confirm deletion. Flutter also evaluates rules on-device through
`lib/domain/services/workflow_evaluator.dart` and the remote-apply hook in
`sync_v2_service.dart`.

## Verification

- `apps/web/test/workflow-evaluator.test.ts` covers matching, non-matches,
  partial acknowledgements, class carriers, loop/depth skips, disabled rules,
  and failed actions.
- `clients/flutter/test/workflow_evaluator_test.dart` ports those scenarios
  over the real Flutter SQLite projection.
- `clients/flutter/test/workflow_sync_test.dart` proves a sealed remote trigger
  produces a sealed `rules-engine` action, a relay acknowledgement, a strict
  run upload, and the local property effect.
- The real Flutter automation walk creates a rule, executes it against a
  synced node, verifies its effect and run audit, captures the native surface,
  and deletes the rule.
