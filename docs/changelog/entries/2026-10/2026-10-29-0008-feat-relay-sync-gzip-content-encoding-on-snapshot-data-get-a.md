- **feat(relay,sync): gzip Content-Encoding on `/snapshot/data` (GET and
  PUT)** — streamed-snapshot-restore proposal (restore-time memory cliff),
  option 1 shipped standalone. SQLite images compress ~4–5× and the endpoint
  now negotiates gzip as pure transfer encoding (no wire change, no protocol
  fixtures): the GET gzips the blob with `Content-Encoding: gzip` when the
  request's `Accept-Encoding` advertises it (identity otherwise), and a PUT
  carrying `Content-Encoding: gzip` is gunzipped before the sanity gates and
  `saveSnapshot` (node:zlib `gunzipSync`), so the stored bytes and every
  downstream check see the original image exactly as an identity upload —
  invalid gzip fails loud 400 `validation_failed` and stores nothing. The
  route's 512 MiB cap and the client's `SNAPSHOT_UPLOAD_BODY_LIMIT` are
  unchanged and now bound the COMPRESSED size (the intended effect). The sync
  `HttpTransport` gzips its uploads via the built-in `CompressionStream`
  (browsers + Node 18+), identity fallback where it is unavailable; the
  download direction needed no change — browser fetch advertises gzip and
  decompresses transparently (comment at `getSnapshotData`). GTK/Flutter
  check: those clients parse the response body themselves and do not
  advertise `Accept-Encoding: gzip`, so they keep receiving identity blobs;
  their snapshot PUTs are identity as today and land on the untouched
  identity path. Verified: new route tests in `relay-snapshot.test.ts` (GET
  gzip/identity, PUT gzip round-trip to the original bytes, corrupt gzip 400
  with stored state untouched) — 17/17; new `packages/sync`
  `snapshot-encoding.test.ts` (transport emits `Content-Encoding: gzip` with
  a gunzippable body when CompressionStream exists, identity fallback) —
  2/2; `pnpm typecheck && pnpm test` gate green.
