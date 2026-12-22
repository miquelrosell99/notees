- **feat(web): the thread circumvents in-path icons — an inward rounded
  corner drops the vertical into the gap left of an intermediate glyph.**
  ("any way we could circumvent in-path icons
  too? maybe an inward round corner"). The round-6 arm stopped BEFORE an
  icon, but an INTERMEDIATE glyph still had the next vertical passing
  under it — and hollow glyphs (the quote icon) let the line peek
  through their transparent strokes. Now the arm ends a radius early and
  an INWARD quarter-round drops the vertical into the 3px gap column
  left of the glyph: the line rides the gap to the next level and never
  crosses the icon at all. The path start moves too: a top-level glyph
  gets the line beginning just below its bottom edge instead of under
  its strokes. Dot links unchanged (the cusp hides under the opaque
  dot). Probe: the intermediate-glyph assertions now expect the turn +
  arm + inward-corner quartet and the gap-column descent (3 quadratic
  joins for an iconed chain). Docs: EditThread/BlockRow headers.
