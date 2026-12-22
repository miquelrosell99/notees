- **fix(web): vertical alignment of the collapsed-block count pill.** The
  24px pill centered with `align-self: center` read ~3px low against the
  16px text baseline (the row rides `align-items: baseline`, so the text
  sits on the baseline, not the line center). It now takes the grip
  register's -2px optical lift after centering — measured live at 1px
  from the bullet dot's center, on the text's own visual center. The
  first pass's baseline-strut approach retired: a fixed-height box in a
  baseline row takes center + lift, no strut. Verified: live measurement
  probe (dot↔badge delta 1px), the hover-reveal probe still PROBE-PASS,
  css-token-drift + collapsed-count tests green.
