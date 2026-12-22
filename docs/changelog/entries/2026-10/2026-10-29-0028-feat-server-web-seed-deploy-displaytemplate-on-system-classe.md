- **feat(server,web): seed + deploy displayTemplate on system classes.** The
  server seed (`buildSeedEnvelopes`) emits the manifest on the class.create
  envelopes — `""` IS a real entry, so the undefined check (not truthiness)
  gates the spread, absent on every other class. The web deploy path
  (`systemClassDeploy`) emits it on creation AND converges an existing system
  class whose `display_template` is NULL (a non-NULL column — a user-set
  template or a user-set `""` opt-out — is NEVER overwritten), the worker/
  client read plumbing (`getClassDisplayTemplate` /
  `resolveEffectiveDisplayTemplate` through the cached structure read)
  landing in the same slice. Verified: `apps/server/test/seed.test.ts` (the
  envelopes carry the manifest, `""` included) + `apps/web/test/system-class-
  display-template.test.ts` (deploy emission, the NULL-only converge, the
  user-value never-overwrite); server + web suites green.
