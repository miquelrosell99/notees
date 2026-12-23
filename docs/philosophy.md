# Notees philosophy

The ideas under Notees, stated plainly. Every claim here traces to the normative model ([packages/protocol/SCHEMA.md](../packages/protocol/SCHEMA.md)) — this document is the readable version, not a new authority.

## The operation log is the only authority

Notees is event-sourced. Every mutation — create a page, move a block, set a property, delete a node — is an op: an append-only envelope with actor, HLC timestamp, and provenance. The op log is the truth. Everything else — the SQLite store behind every view, the edge index, the search index, the node stats — is a **derived projection** that the applier maintains and that can be wiped and rebuilt by replaying the log. Wipe, replay, identical. That property is a hard requirement, not an aspiration.

Two consequences matter for you:

**Export is a projection, not a round-trip.** Markdown (or BibTeX, or CSL-JSON) is a rendering of the graph, as faithful as we can make it — and it will never be the storage. We state this in the header of the document rather than let you discover it: Logseq's community split over exactly this surprise, and their own docs admit the Markdown export "cannot capture all data." In Notees there is no such discovery to make. The log is the truth; export is how the truth leaves the building.

**Honesty about storage truth is a rule, not a vibe.** Anyone building on us — a plugin, an agent, a future you with `sqlite3` and a Sunday afternoon — should never have to reverse-engineer what is canonical. Semantic state lives only in the log; anything a client keeps locally that is not semantic (see *Semantic state vs device state* below) is explicitly client-local and never synced.

## Why SQLite

The derived store — the projection every view reads — is SQLite on every client: the browser worker, the desktop shell, the Flutter client, and the CLI. The sync server deliberately has **no derived workspace store**: end-to-end encryption keeps every read on a keyed client, so the server only stores sealed envelopes, sealed snapshots, sealed assets, and coordination metadata. That is a deliberate bet, and the reasoning is worth stating because the alternative guesses are always the same three.

**The query model is relational, and it is load-bearing.** The read surface is not "fetch a document by key": it is full-text search with ranking, recursive graph traversal (ancestor closures, reference propagation), extends-aware property resolution, and a query compiler that targets SQL. That surface is the product's data semantics, not an implementation detail. An engine that cannot execute it natively forces a second implementation of the same semantics in another language — and two implementations of one semantics is a drift machine, whatever the tests say.

**One semantics, four client runtimes.** SQLite is the only query engine that runs with identical behavior in a browser WASM worker, on the desktop, on mobile, and in the CLI. The convergence guarantee — every client replays the same log and derives byte-comparable state — rests on that. There is no second candidate with the same property; there is not a close second.

**End-to-end encryption keeps every read on the device.** The server cannot read a keyed workspace, so search and every other query must run client-side, offline included. That rules out the server-side-read architecture most sync products reach for, and it makes the client-side engine the *only* engine — there is no fallback query path to lean on.

**The projection is disposable, so the engine stays swappable.** The log is the authority; the store is a rebuildable read model behind a backend seam (three backends today, plus the web client's read replica). If SQLite ever stops being the right answer, the architecture replaces the part, not the product. The bet is strong *because* it is reversible.

The honest costs, stated so nobody discovers them later: SQLite is single-writer, which is why the web client serves reads from a separate worker holding its own replica of the projection rather than sharing one database file; the browser's file-system layer for WASM SQLite is young and moves fast (we track it — the read replica exists because the platform lacks WAL-on-OPFS today); and the relational projection needs real maintenance engineering (search reindexing, stats rebuilds) that a key-value store would not. These are operational costs with a trajectory — the local-first industry is investing in exactly that layer — not structural objections.

And the alternatives, briefly: Postgres-in-WASM solves a server-parity problem this architecture does not have, at an order of magnitude more weight; analytical engines (DuckDB) answer a different workload; a hand-rolled key-value store re-implements search and graph traversal forever; CRDT-native stores fuse the data model with the sync protocol and replace conflict semantics four clients are built on. Each is the right answer to a different product. This one is a relational, offline-first, end-to-end-encrypted knowledge environment — and for that shape, the field's center of gravity spent the last three years moving to the same bet.

## The design law: predictions become defaults, never prohibitions

> **Encode usage predictions as defaults, linter rules, and generated views — never as schema prohibitions.**

A prediction encoded as a default, when wrong, costs an empty list. The same prediction hardened into a prohibition, when wrong, costs a parallel mechanism, a migration, or an identity break. Defaults are cheap to be wrong about; prohibitions are expensive. So Notees ships almost no "you may not."

### The worked example: the seeded vocabulary that wasn't

The model has a natural home for epistemic wiring — typed-link verbs like `supports`, `contradicts`, `refines` (see [features/links.md](features/links.md) for how typed links work). Early in the design, the proposal was to seed these as protocol-level vocabulary: predefined verb types shipped in the picker.

The proposal was caught before it shipped, and the reasoning is the law in miniature. Seeding `supports`/`contradicts`/`refines` is a usage prediction — "these are the discourse moves our users will make" — hardened into the protocol layer. If the prediction is right, a seed saves the user a one-time gesture. If it is wrong — and our own history says it will be, eventually — a protocol seed costs a deprecation cycle at best and a fork of the vocabulary at worst. The cost asymmetry is the whole argument: an unseeded vocabulary that users create as needed costs nothing when the prediction fails; a seeded one costs real structure.

So the epistemic vocabulary is **documented convention, not protocol seeds**: starter property schemas users may create, listed in the model doc, absent from the picker by decree. Same model power, zero hardening.

The project's own history supplied the cautionary versions: a `CHECK` constraint enforcing the page/block doctrine, set-only classes, content-less classes — each a reasonable forecast frozen into schema, each expired and paid for. The seeded-vocabulary proposal was the same pattern about to repeat one layer up. The design law exists so the pattern gets caught every time, not just the times someone is paying attention.

The same law, stated as a meta-layer test: **if uniformizing X requires a parallel attribute system for it, X is configuration, not an entity.** Classes pass (their lifecycle happens in your mind); property schemas fail (`isbn` is vocabulary for forms and the query compiler — addressable and user-definable, but not a graph citizen).

## Single-sourcing, and schemas that make drift unrepresentable

Drift between two representations of the same fact is a design smell Notees refuses by construction. Four mechanisms enforce it:

**Two booleans for structure.** Identity and structural role are one bit each — `is_class` marks a node as a class, `is_embedded` says a parented node's content belongs to its parent's body (rendering inline with block chrome) rather than standing alone as a structural element under that parent (the Pages zone, with document chrome when zoomed). The flag defaults to embedded: creating a node under a parent puts its content in the parent's body unless you say otherwise. The three concerns stay independent — classification (`is_class`) × parent relationship (`parent_id`) × embedding (`is_embedded`) — so a classified entity (a meeting, a quote) can be embedded in a page or standalone under it; the role is not the type. "Page" and "block" are the user-facing names of the two structural roles of one kind of node, not stored kinds, and the flag never writes on a move, so no flag can disagree with placement: moving a child between parents updates one parent edge — no cascades, no second record of where anything lives. Illegal states are unrepresentable, not guarded.

**Links can stand for blocks — when you say so.** A link carries its own embedding flag, and it defaults to off: an ordinary link is just a link, even when it is the whole content of its block. Mark the link embedded and the block whose entire content is that single link presents the target in its place — the referenced node's content renders inline in the block's seat. Embedding is a manual per-link choice, not an inference from block shape; a link mixed with other content stays an ordinary mention either way.

**No shadow registries.** The list of classes is a derived read model keyed on `is_class = 1` — computed from the node table, never a stored registry that could diverge from it. One mechanism, and the authority is the node.

**One mechanism, two uses.** Which children render in a page's body is a single derived rule with two outcomes: carriers of the page's node-typed properties render in the properties panel; child pages render in a dedicated child-pages section. Everything else — classed children included — renders in the body. Both are the applier recomputing the same classification — never stored flags that could drift from the tree.

**One write pipeline.** Content is a flat token stream — text, mentions, link marks, queries, whiteboards, assets, embeds — and structural mutations ride `object.create`/`object.update`/`object.move` (with concurrent inline text merging through the RGA op `object.text.merge`, and typed property/asset/collection ops for their own projections). Every one of those rides the same sealed envelope and sync pipeline. Adding a content token kind never forks a second sync protocol, which means the sync machinery — the most expensive thing in the system to get wrong — stays one system.

## Classes are nodes

A class is a node: addressable, linkable, annotatable, with provenance, in the same table as the things it classifies. It is also *for* configuration — property bindings, inheritance, templates — and nothing about being configuration requires a separate table. An earlier design had the split and reverted it.

What this buys you:

- **Inheritance is data.** `extends` is an m2m node-typed property between class nodes; multiple inheritance from the start, diamonds natural, cycles rejected fail-loud. The transitive closure is derived. A `project` that extends `task` appears in both class lists and inherits `task`'s property bindings — effective membership is own classes ∪ ancestors, with a deterministic binding-resolution order (own binding → shortest extends-path → earliest-authored).
- **Classes live in the graph you already navigate.** You can mention a class, write prose about it, link to it — because it is a node. The "Meetings" pattern is the canonical shape: a topic page carries prose and embeds a query over nodes classed `meeting`, while the class page itself shows configuration plus its members.
- **Deletion is honest.** Delete a class and its instances keep their `class_ids` entry, rendered raw. Nothing cascades into your content.
- **Declaration is cheap.** Declare a class by creating the node with the class identity (`class.create`): the node becomes a root with Class View and configuration. Classes are created, configured, and used later — or never. (Projection defaults exclude class nodes from content views like recents and the tree; that is a view choice, not a schema rule.)

## What-it-is lives in class; data lives in tokens

The whiteboard is the worked example. A whiteboard is not a new node kind, a flag, or a special table. A whiteboard is **a node classed `whiteboard`** — the what-it-is axis — with its layout geometry carried in a `whiteboard` content token: shapes, strokes, connectors, and per-card `x, y, w, h` keyed by node id. Spatial layout is also a **view mode** (**Freeform**) in any node's view switcher: viewing an ordinary node in Freeform is device-local presentation state, not an identity change, and the geometry token is only authored once geometry actually changes.

The cards on a whiteboard are its **child blocks**. Full content grammar, backlinks, search indexing, focused view, classing — everything a block gets, a card gets, because it *is* a block. The tree holds content; the token holds geometry. Dragging a card updates the layout token (debounced, coalesced — no per-mousemove op spam); the content never moves.

The design rule that falls out, stated once and general: **semantic text lives in cards, not shape labels.** A shape label is chrome; text that matters to the graph gets a card. And the enforcement is — per the design law — a lint suggestion, never a prohibition.

The same shape shows up everywhere: what something *is* is always class; the specialized data that kind carries lives in content tokens or assertion rows. Class↔token divergence (a node carrying whiteboard geometry without the whiteboard class, or a `whiteboard`-classed node before its first geometry write) is a lint suggestion or a transient normal state, never an error.

## Identity is UUID; names are projections

UUIDv7 is the only identity in the system. Titles, citekeys, filenames, paths are attributes — useful, indexed, exportable, and renamable without touching a single incoming link.

Names are resolved, not stored, at every point of use:

- A **mention** stores the target's id and nothing else — except an optional one-off **custom label** ("the Republic"). The visible text is computed: the custom label when set, otherwise the target's *current* name. Rename the target and every mention updates — because mentions never held the name, so no stored text can drift.
- A **class chip** references the class node and renders its current name; rename the class once and every chip follows. (Inserting a chip does not assign the class — chips are render-only; a lint may suggest the assignment.)
- **Blocks derive their display name** from their content (first text runs, one line, truncated), with an optional stored-name override.
- Renames never propagate as writes. There is no rename cascade because there is nothing to cascade to — a name is a projection of the node, recomputed wherever it appears.

Deletion follows the same identity discipline: a tombstone, plus retention (deleted nodes go to trash, with the subtree). The node is gone from every view; its id remains occupied so a stray reference renders as a broken target (the raw id) rather than silently retargeting. Convergence is boring on purpose: LWW by HLC for scalars, OR-Set add-wins for class membership and m2m values, and an RGA sequence CRDT for concurrent inline text.

## Semantic state vs device state

Some state is not knowledge, and Notees keeps it out of the log so the log stays meaningful:

- **Semantic state** — anything whose meaning is shared across devices — lives only in the op log. If losing it would lose knowledge, it is semantic.
- **Device state** — whether a PDF is pinned for offline reading, cached, or evicted to save space — is client-local policy, kept in local-only caches and device settings. It is **never an op and never synced**: your phone's storage pressure is not a fact about your knowledge, and no other device should replay it. Cross-device preferences ride user settings, a separate channel.

The test is one question: *would a second device, given the log, be wrong without this?* Yes → it is semantic → it is an op. No → it is device state → it stays home.

## What we took — and the wounds that became our rules

Notees sits at the intersection of four mature paradigms, with one layer none of them claims:

- **From Obsidian**: permissiveness as architecture — the design law, validated as a moat. Properties-optional discipline: the app is fully usable with zero properties; structure is an upgrade path, not a toll gate. And **export = dignity**: first-class, always-current projections, because a community audits them.
- **From Logseq**: the outliner feel — bullets, zoom, collapse; block identity; the linked-references filtering idea we generalized into tree-recursive `refset` propagation. And the two wounds we treat as law: rewrites are existential (so this greenfield adds columns, tokens, and an editor — no new sync primitive), and storage-truth honesty is cheaper said early than walked back late.
- **From Tana**: schema-at-capture — the tag arrives with the fields, and create-and-bind when the schema doesn't exist yet; reference fields (our node-typed properties); the bar of "working inside a system that maintains itself."
- **From Capacities**: the object-first mental model — recents, favorites, link dropdown ranking objects first; daily-note capture; the Meetings pattern as a default view; gentle, progressive onboarding into typing.

Their wounds, our rules:

| Their wound | Our rule |
|---|---|
| Logseq's 2-year rewrite split its community | Greenfield once, deliberately; the sync core is ported, proven machinery |
| Logseq users felt betrayed by DB-as-truth | State the storage truth in the header of every doc: log is truth, export is projection |
| Logseq sync arrived late and alpha | The ported fixture/convergence corpus is a blocking exit gate, not a nice-to-have |
| Tana community: "vendor lock-in with my second brain" | Local-first op log, E2EE (every workspace keyed), first-class export |
| Obsidian's plugin tax | Core flows never depend on plugins; plugins are capability-brokered |
| Obsidian Bases can't reach block granularity | Block identity from day one |
| Capacities' curated catalog as team bottleneck | User-defined classes and property schemas as runtime registry data |

Where they still beat us, honestly: day-one polish, ecosystem gravity, built-in AI features, mobile, and proven scale. Their advantages are day-one; ours — semantic fidelity of typed discourse, durability and privacy, the agent surface, and migration-free evolution through registry data instead of schema migrations — compound over years. The bet only pays if we survive the day-one gap, which is why the alpha is deliberately narrow.

## Where to next

- [getting-started.md](getting-started.md) — install, run, and boot the app
- [features/pages.md](features/pages.md) — how the ideas feel in the interface (one page per feature)
- [README.md](../README.md) — the front door
