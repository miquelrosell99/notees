- **fix(export): the Logseq DB decoder dedupes datoms repeated across index
  pages.** The kvs store keeps the same current datom in several index pages;
  the decoder collected raw rows, so cardinality-many property values arrived
  duplicated (2,177 phantom extra values on a real-export rehearsal —
  single-value schemas visibly double-written). Decode now dedupes per
  attribute by normalized value. TDD: fixture repeats a datom across two
  rows. Verified: package suite green (302).
