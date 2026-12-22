- **feat(server): the metadata resolver — Crossref/OpenLibrary/arXiv +
  PDF → DOI extraction (source-library slices 3–6 tasks 3–4).** The
  identifier backbone of the add-source flow. `GET /api/resolve` grows its
  second mode beside the existing `?name=` name→id lookup: `?doi=` / `?isbn=`
  / `?arxiv=` (exactly one, 400 otherwise) resolve the identifier to a
  unified source-metadata record — `{classKey, title, authors[] ("Family,
  Given"), editors[], fields{} (the class's own SYSTEM_SOURCE_CLASS_BINDINGS
  keys only), doi?, isbn?, url?, publisher?, year?}` — that the create flow
  consumes verbatim. The provider item type maps to a Zotero citable type,
  then the class via `ZOTERO_ITEM_TYPE_TO_CLASS` (no second hand-maintained
  mapping). This is the server's FIRST outbound egress, documented as the
  route module's honest privacy note: only the queried identifier leaves the
  server — no request body, no workspace content — and Crossref, OpenLibrary,
  and arXiv are the complete egress list. The workspace's `sources`
  feature-row settings gate it (`resolverEnabled: false` → 403
  `resolver_disabled`; absent row/key = default ON — the web settings UI
  owns the toggle); provider failure/timeout (AbortController,
  `NOTEES_RESOLVER_TIMEOUT_MS`, default 10 s) answers 502
  `resolver_unavailable`; an unknown identifier answers 404. Resolved
  records cache in a server-state `resolve_cache` table on relay.db (24 h
  TTL, normalized-identifier key — the prefs/shares/plugins coordination
  ruling, never log state). Three pinned error-taxonomy codes
  (`resolver_disabled` 403, `resolver_unavailable` 502,
  `no_identifier_found` 422); `search` scope covers the route, as before.
  `POST /api/resolve/pdf` — the owner's PDF flow: intake a PDF either as a
  multipart upload (the CAS asset route's intake idiom) or via `?url=` for a
  server-side fetch, scan the RAW BYTES (latin1 decode, no new dependency —
  no PDF parser) with the Crossref DOI pattern, and resolve the first stable
  hit through the ordinary DOI path (same pref gate, same 24 h cache, same
  Crossref contract). Normalization: trailing `. , ; ) ] }` trimmed,
  percent-entities decoded best-effort, `/pdf`-style suffixes kept; multiple
  DOIs → first hit wins (documented). No DOI → 422 `no_identifier_found`.
  `?url=` is SSRF-guarded — http(s) only, loopback/private/link-local
  literals (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 0.0.0.0,
  100.64/10, ::1, fe80::/10, fc00::/7, `localhost`) refused before any
  fetch, IPv4-mapped IPv6 literals unwrapped (fe80::/10 covered) — and BOTH
  paths carry a 25 MB cap (declared content-length pre-check plus
  actual-bytes check on the url path). The pref gate runs BEFORE the
  outbound PDF fetch: a hard-off resolver never touches the network. The
  response is the unified record plus — in `?url=` mode — `pdf: { url }`,
  the source URL the slice-6 web client's create flow uploads to CAS (the
  review round's RECORD AMENDMENT: `publisher?: string` joins the unified
  record — Crossref `publisher`, OpenLibrary `publishers[0]` — a top-level
  field, never a `fields` entry). Tests: a hand-built minimal real-PDF-bytes
  fixture (uncompressed text object, the latin1 scan finds the DOI),
  mocked-fetch url mode, multipart intake, no-DOI 422, SSRF refusals, both
  size caps, publisher population, gate-before-egress; the exact Crossref
  journal-article record shape, 404/500/timeout mapping, the pref gate,
  cache-hit single-fetch, OpenLibrary + arXiv happy paths. Docs: `docs/api.md`
  row + the OpenAPI route entry (the route-coverage gate).
