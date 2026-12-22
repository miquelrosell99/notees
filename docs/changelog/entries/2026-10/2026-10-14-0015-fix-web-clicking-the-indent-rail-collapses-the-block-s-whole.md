- **fix(web): clicking the indent rail collapses the block's WHOLE children
  group at once ("it collapses the child block
  located at the vertical level where the cursor is — it should collapse ALL
  children at the same time").** The same-day per-height targeting (each
  segment beside a child collapsed that child's children) was a misread of
  the earlier ask; the owner rule is one gesture, one subtree: a click
  anywhere on the line — whatever segment it lands on — collapses the
  owner's entire children group. The per-height plumbing is removed
  (`collapseFromRailClick` toggles the owner again); the line extension
  (reaches the bullet across the metadata) is untouched. **Verification:**
  the rail probe's interaction cases rewritten — a click beside a child and
  a click in the metadata gap each hide ALL the direct children together
  while the owner stays; collapse specs + typecheck green.
