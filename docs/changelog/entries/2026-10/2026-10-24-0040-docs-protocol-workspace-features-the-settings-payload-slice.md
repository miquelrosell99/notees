- **docs(protocol): workspace features — the settings payload (slice-2 docs
  pass).** SCHEMA.md "Workspace features" states the honest whole-row LWW
  consequence the mechanics alone imply: a winning old-shape `workspace.
  feature.set` write (a plain toggle from an old client) stores NULL and
  CLEARS a newer payload's settings — inherent to the row being one LWW
  unit, not a compatibility defect. The v30 derived column (NULL vs the
  real `{}`) and the additive-optional wire key stay as landed in the
  settings-payload slice; no behavior change.
