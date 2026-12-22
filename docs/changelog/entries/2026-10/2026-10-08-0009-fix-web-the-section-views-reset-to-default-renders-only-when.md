- **fix(web): the section views' Reset-to-default renders only when custom
  views exist.** The hosted-views chrome rendered the reset button always,
  disabled when there was nothing to reset — a permanently disabled control
  in the factory state. `SectionViewTabs` now renders it only when
  `views.length > 0` (the disabled styles go with it); the section-views
  suite's two reset assertions switch from the disabled property to
  presence/null. **Verification:** the section-views suite green; the full
  monorepo gate green on the shipping tree (132 files / 1359 web tests) —
  landed by the owner's order from a sibling session's verified in-flight
  slice.
