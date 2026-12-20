# Assets

Files in Notees: content-addressed blobs with an index row, uploaded once and referenced from nodes three different ways. An asset is not a page attachment buried in a page — it is a first-class `asset`-classed node in the graph (searchable, linkable, cover-worthy) whose bytes ride the workspace's content-addressed store, keyed by sha256: identical files store their bytes once, no matter how many nodes reference them. The index keeps each upload's mime type, size, original name, and time; the node's attachments are ordinary log state (`asset.attach`/`asset.detach`), so every replica derives the same file lists from the same log.

## The native Assets hub

Flutter's deep-linked **Assets** surface lists the same asset-classed nodes as the web gallery. It defaults to a responsive image gallery and offers a persisted list layout, filename/MIME search, image/audio/file filters, and edited/name/size sorting. **New asset** accepts one or more arbitrary files through the native picker: uploads use the same sealed CAS path online and the local asset store or pending queue offline. Cards open the asset's ordinary node editor; file actions share the decrypted local bytes through the native share sheet or move the node to Trash with Undo. Waiting/failed upload counts link to the existing Settings queue. Local metadata and cached nodes keep the hub readable offline, with an explicit warning when remote metadata cannot refresh.

## The three attachment surfaces

- **The `Attachments` property row** — an asset-typed property value points at an asset node (the type is the filter). A source's files are the canonical case ([sources.md](sources.md)): the row renders its files as a list (thumbnail, name, and a hover-only action pair — **Download** and **Remove**; clicking the name opens the file in a new tab) with **Upload** and **Link** buttons — Upload opens the upload modal (drag-drop or paste, a category chip, image/audio preview, explicit progress, honest server errors), Link opens the asset-scoped picker; a multi row keeps both buttons at the list's bottom, a single-value row asks for a clear first. **The file-drop gesture:** dragging files from your OS over a node attaches them without opening anything — the explicit targets highlight with the upload picker's dashed outline while you drag: the **page title** (attaches to the page), **any block row** — editing/focused rows included — (attaches to that block), **any asset-typed property row** (attaches through THAT property: a multi property appends, an empty single-value slot sets, and an occupied single-value slot asks first — a confirmation names the replace, and the old file stays in the workspace as an asset node, only the link swaps), anywhere else on a page attaches to the page, and a Sources-hub table row attaches to that source. The drop uploads each file, links it at the next free slot, and lands as one undo step (rejected types and oversized files report per file, the rest still attach). The property is **global**, so every node accepts the gesture — a source's row is just the canonical host. **Download naming:** the bytes are content-addressed on disk (the filename is never stored as a path), so the saved name is derived at download time — on a citation-family node's `Attachments` row the file saves as `<citekey>.<ext>` (the Zotero convention; extra files take `-2`, `-3`… ordinals in list order, and the citekey read follows the workspace's citekey authority, pins included), everywhere else the upload's original filename, and an empty original name falls back to `<title-slug>-<hash8>.<ext>`. The property machinery is [properties.md](properties.md)'s.
- **Cover and Banner** — wire node fields on any page (`coverAssetId` / `bannerAssetId`), not properties: the header card's right-side image and the page banner each reference one asset node, and the asset wears a derived badge while anything points at it ([pages.md](pages.md#page-chrome--what-sticks-and-where)).
- **Content tokens** — an `asset_ref` token inline in a block renders the file instead of naming it: image-like bytes show an inline preview (click opens the fullscreen lightbox, with download), anything else a filename-and-size chip (click downloads); a block whose entire content is one asset renders it full-bleed. A reference whose asset no longer exists shows a dashed placeholder with the raw id — never a silent hole ([outliner.md](outliner.md)).

## Voice recording

An open page's top bar carries a **mic button** (web: the page's top bar; mobile: the editor's app bar) that records straight onto the page. The recorder follows the Voice Memos baseline: elapsed time in tabular figures, a live level meter, and **pause / stop & save / cancel** — stopping saves, canceling discards. **Closing the recorder's window does not stop the take**: the recording runs app-level, and the mic button becomes the status surface — a live elapsed chip that reopens the recorder from anywhere (on mobile the floating capture bubble turns into the recorder's face while a take is live, even when the bubble is disabled in settings).

The saved take uploads through the ordinary asset pipeline (always E2EE-sealed, queued when offline) and lands as an **embedded `asset_ref` block** on the page — one undo step restores the whole gesture — named "Recording — <date> <time>". Playback rides the asset surfaces above: audio blocks render an in-app player (play/pause, a seek slider, tabular times, and a 0.5×–2× speed cycle), not the browser/system player. The quick-capture audio gesture ([calendar.md](calendar.md#quick-capture)) is the inbox-bound sibling of this page-bound one.

**Bookmarks**: the recorder's **Mark** button drops a flag at the elapsed time; the saved markers land as the recording's own embedded blocks in the strict `⚑ m:ss [label]` convention — plain editable content, so a marker can be retitled or deleted in the outline, and the players render the markers as jump chips (tap seeks to the moment). Markers ride the synchronous upload arms; a take that queued for the offline drain saves without markers.

## Upload acceptance

Every upload is sealed on the keyed client before it reaches CAS. The multipart declaration carries `encrypted=1`, the original mime type, a random 12-byte IV, and the current workspace `keyEpoch`; the relay stores opaque ciphertext by its sha256 and never sniffs plaintext. Undeclared plaintext is refused, and each upload is capped per declared category (document vs media). Downloads carry the IV and epoch so the client opens historical files with the key that sealed them.

## The CLI surface

Everything above is scriptable ([cli.md](../cli.md)):

```console
$ notees asset add ./paper.pdf --object 01a0dd78-…     # upload + attach in one call
$ notees asset add ./scans/                             # a directory: every regular file, recursively
$ notees asset add a.pdf b.pdf ./more/ --jobs 4         # mixed batch, 4-way concurrency
$ notees asset attach 01a1… --object 01a0dd78-…         # link an EXISTING asset (idempotent)
$ notees asset list [--object 01a0dd78-…] [--limit 100] # the workspace index, newest first
$ notees asset get 01a1… --output ./copy.pdf            # download the bytes
```

`asset add` takes one or more files **and/or directories** (a directory adds every regular file in it, recursively) — per-file failures are collected and reported with the counts (exit 1 when anything failed, `--stop-on-error` aborts the rest), and `--object` attaches every uploaded asset to that node. `asset attach` links an asset that already exists: it pre-validates both ids, then submits the same `asset.attach` op the app uses — re-attaching upserts the same derived row, a state no-op. `asset list` combines CAS metadata with attached-object ids from the local projection (`--object` filters to one node's files). In the scripting shell the same rides as `upload(filePath)` / `addAssets(paths, objectId?)` helpers.

## Known edge: attach to a dangling node id

Stated plainly, because it bites scripts first: **attaching to a node id that does not exist can leave uploaded bytes attached to nothing.** Upload and `asset.attach` are separate keyed-client writes, and the applier upserts its derived row without validating the node — so a dangling id answers success with the file orphaned. Both CLI commands pre-validate the node id before anything is written; other keyed callers should do the same.

## Assets in and out

Exports can bundle the bytes: markdown zips carry an `assets/` folder, the PDF renderer inlines them as data URLs, and the JSON archive records every asset reference in its edges ([exporting.md](exporting.md)). Imports are the honest limit: a Notees dump's bundled asset bytes are **not** restored through the snapshot path — they are counted in the import's statistics, never faked ([import.md](import.md)).
