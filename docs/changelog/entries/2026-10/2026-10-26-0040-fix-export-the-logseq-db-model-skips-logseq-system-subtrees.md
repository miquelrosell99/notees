- **fix(export): the Logseq DB model skips logseq system SUBTREES, not just
  system roots.** Logseq's built-in help content lives in blocks parented
  under `:logseq.class/*`/`:logseq.property/*` system pages; the root-only
  skip left ~270 doc blocks importable as pages on a real-export rehearsal
  (now 347 system entities counted+skipped, 64 genuine root landings remain). TDD: fixture gains a doc block under the system class.
  Verified: package suite green (302).
