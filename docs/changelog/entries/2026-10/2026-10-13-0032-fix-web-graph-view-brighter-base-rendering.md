- **fix(web): graph view brighter base rendering,
  Obsidian-style accent hover neighborhood, colors unify on query groups,
  blank-flash/jank fixes.** After the round-2 slice
  shipped, the owner's corrections, two rounds: (A) the dark theme's graph
  tokens brighten (`--graph-node-default` `#b8b8b8` → `#d0d0d0`,
  `--graph-edge-color` `#3a3a3a` → `#707070`; the light block untouched).
  (B) The hover neighborhood reworks to the Obsidian reference: the hovered
  node, its incident edges, and its linked nodes highlight in the app's
  current ACCENT color — `graphTheme()` gains `accent` (the `--color-accent`
  token, MutationObserver already re-resolving on `data-accent` flips) and
  `setHoverNeighborhood(nodeId, accent?)` carries it into new
  FRAGMENT-STAGE-ONLY uniforms `u_hoverColor`/`u_hoverMix` on the
  node/edge/arrow programs (the cross-stage declaration stays banned — it
  broke Firefox linking once already). Node highlight flags go THREE-level
  (0 outside · 1 direct neighbor · 2 the hovered node; edges/arrowheads
  stay binary) — the node shader full-alphas everything ≥0.5 and accents
  only ≥1.5, the edge/arrow shaders accent their incident instances.
  Everything outside the neighborhood stays VISIBLE but dimmed at 0.2 alpha
  (`HOVER_NEIGHBORHOOD_DIM` 0.15 → 0.2 — dim-not-hide, own colors kept);
  off = `u_hoverMix 0` + `u_hoverDim 1.0`, exactly the prior path. The
  hovered node's glare ring stays gone (rings are selection-only). The
  label overlay dims with the graph — the regular pass still runs (zoom
  threshold + cap respected) at a quarter alpha — while the hovered node's
  label ALWAYS renders at full alpha, even below the zoom threshold, nudged
  +3·dpr px below its normal offset as the identifier. (C) Node hover shows
  NO tooltip box at all (the round-1 name tooltip retired; the NodeHoverPreview
  card, import, cursor sentinel, notify plumbing, and sentinel CSS stay
  retired); the edge kind/weight/evidence tooltip is unchanged. (D) The
  loading branch renders the kit `LoadingScreen` inline ("Projecting the
  workspace topology…") instead of an EmptyState. (E) Colors unify: the
  rail's Colors section carries query groups ONLY — the class-colors block
  (list, add-class dropdown, reorder, handlers) is deleted; a one-time load
  migration converts each persisted `classColors` entry into a
  class-matching color group appended after the existing groups (label =
  the class's display name, `ast` = a group with a single
  `{type: "class", classId}` condition) and clears the retired list in the
  same write (the prefs field is retained so old stores round-trip); node
  color resolution is now group color → node's own color → renderer default
  (`classColorFor` and the `classColors` parameter retired from
  `nodeVisuals`), and the Colors chip's active state keys on the groups.
  (F) Blank-flash/jank fixes ("Obsidian is snappy, ours goes blank from
  time to time"): `reload` now bails on an unchanged topology — a signature
  over the node-id set + the edge list skips `setTopology`, so the store's
  600ms-debounced fan-in no longer tears the renderer down and reheats the
  physics for an identical graph (every reload used to rebuild the whole GL
  lifecycle); and the label pass's per-frame `new Map(nodeOrder.map(
  nameOf))` is cached in a ref, rebuilt only when the renderer's node-order
  identity changes or the 60-frame names-cache clear fires — no more steady
  per-frame allocation over ~7k nodes. Specs: the color-precedence unit
  tests, the renderer's hover contract (three-level flags, accent via the
  new param, `u_hoverDim` 0.2, `u_hoverMix`/`u_hoverColor` assertions), the
  label suite (dim-not-hide at 0.25 with cap, hovered label below the zoom
  threshold with the +3·dpr nudge), and the component suite (class-colors
  assertions removed; new specs for the classColors→groups migration
  persisting AST groups + clearing the list and the inline LoadingScreen).
  Docs: `docs/usage.md`'s graph hover + Colors paragraphs. Gate: `pnpm
  typecheck && pnpm test` green.
