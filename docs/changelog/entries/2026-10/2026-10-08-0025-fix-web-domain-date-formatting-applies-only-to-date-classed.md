- **fix(web, domain): date formatting applies only to date-classed nodes, and
  date pages format everywhere they render.** Two halves of one ruling. (1)
  Until now ANY node whose title excerpt matched the 8-digit shape was
  formatted as a date — the sidebar Recents/Favorites rows render the raw
  content tokens (so date pages showed the compact `20261008`), while Table
  view and every `deriveDisplayName`/`fullTitleOf` reader reformatted
  ordinary pages with ISO-style titles. Now the domain derivation formats
  only date NODES: a deterministic year/month/day id formats from the id
  (`dateNodeDisplayLabel`, canonical `YYYY/MM/DD` shape — the web's
  `dateDisplay` funnel keeps applying the user's `dateFormat` setting), and
  the compact-label content branch (`formatDateNodeName`) requires a
  year/month/day class in `classIds`; everything else keeps its literal
  title. The web's `isDatePageNode` drops the name-shape fallback (the
  deterministic id covers migrated date pages), so an 8-digit-titled page no
  longer lands in the palette's Date Pages pool either. (2) Sidebar
  Favorites/Recents rows render date pages through the same setting-aware
  display name as every other surface instead of the raw content tokens.
  **Verification:** new domain cases (literal 8-digit title without a date
  class; id-only formatting) and web `date-display` cases (name shape alone
  is not a date page); measured against the live sidebar Recents and the
  Pokemon class page; full monorepo gate green.
