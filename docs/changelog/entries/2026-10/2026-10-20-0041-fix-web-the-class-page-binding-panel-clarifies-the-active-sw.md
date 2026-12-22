- **fix(web): the class-page binding panel clarifies the active switch and
  hides non-removable removes.** The PC4 "Active on this
  class" toggle (was the unlabeled Disabled/Enabled pair) now carries its
  group label + a helper line — off keeps the binding's settings but stops
  applying them. "Remove from class" is HIDDEN for system property schemas
  (panel and the ⋯ overflow alike — non-removable means absent) and the
  "System properties stay on their class" caption is gone. Tests re-anchored
  (29 green in the three section suites; typecheck clean).
