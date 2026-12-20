# Contacts

The Contacts hub and the contact model: people and organizations as ordinary pages, the contact-channel properties, and the work/personal qualifiers. Contacts are not a separate database — a contact IS an agent-family node, so meetings, sources, and anything else link to it through the ordinary backlink machinery ([links.md](links.md)), and every property contract in [properties.md](properties.md) applies.

## The contact model

Three built-in classes form the family: **Agent** (the base), **Person**, and **Organization** — a person and an organization both extend agent, so everything below applies to both. The contact channels are ordinary properties bound to the agent base and inherited by both:

- **Email**, **Phone**, **Address** — multi-value text (a contact carries as many as it has).
- **Website** — single-value text.

On **Person** additionally: **Given name** / **Family name** (optional structured metadata — a display title is always enough, no name split is ever required), **Job title**, and **Works at** — the employment relation: a multi-value link filtered to organizations (an organization's employees derive from backlinks; nothing is stored on the organization side).

**Email** and **Phone** are pinned in the properties panel and preview in the node's row, so a contact's channels read at a glance everywhere rows render; the rest of the roster stays panel-only.

A channel value can carry a **label** — the work/personal qualifier. The value's metadata holds a `kind` string; the hub's editor offers Work / Home / Mobile / Fax / Pager, and custom kinds (from a vCard import, say) survive verbatim and render as-is.

## The Contacts hub

The **Contacts** sidebar entry opens `/contacts` (the URL and the tab title are the surface's own). The hub lists every agent-family member — persons and organizations together, alphabetical — with a kind badge and the email/phone previews inline. The top bar rides the same **filter toolbar** as every other collection view: the collapsible **quick search** narrows by name or by channel text, case-insensitively, and the **structured filters** toggle opens the query builder — condition rows over classes, properties, content, and dates (filter to organizations with a "Class is Organization" row, to people missing an email with a property condition, and so on). An active filter reads "N of M" on the toolbar badge.

**Creating contacts** rides the generic flows — there is no hub-specific quick-add: use **Quick add note** (Ctrl/⌘+Shift+N) or any page and give the node the **Person** or **Organization** class, or bring a whole address book in through the vCard import. A person's given/family name split and every other field wait on the contact's page, optional forever.

A row's **Edit** action expands the inline channel editor: add an email or phone, edit the address in place (commits on Enter or click-away), set or clear its label from the dropdown, or remove it. Every change is one ordinary property write — one undo step each ([undo.md](undo.md)) — and a failed write surfaces as a notification and leaves the stored value untouched. The title opens the contact's page.

States, honestly: an empty workspace gets the empty state; a search with no hits says so; when the contact properties can't be authored in the current workspace the hub says channels are read-only instead of failing per keystroke; and the hub works fully offline — contacts are local-first like everything else, so adds and edits queue and sync when the server is back ([offline-and-sync.md](offline-and-sync.md)).

Flutter's `/contacts` surface lists the same agent-family nodes with kind badges and channel previews. Native create sheets make people, organizations, or bare agents; channel editors add, relabel, and remove email/phone values while preserving custom metadata. Name/channel search and kind filters narrow the list, and Export writes the filtered list as one vCard 4.0 `contacts.vcf` with UTF-8-safe folding, organization relations, qualifiers, and stable UIDs, ready for native sharing or offline use. Import reads vCard 3.x/4.0 into a dry-run preview of creates, fills, conflicts, possible duplicates, vanished entries, malformed cards, and reported losses. Notees-wins/fills-empty is the default; the source-wins toggle recomputes the preview before the exact displayed plan applies in one undo batch. UID and fingerprint mappings make a second identical import a no-op and native `urn:uuid` exports reconcile onto their original nodes.

## Import and export

### Importing vCards

The hub's **Import** action (the top bar's ⋮ More actions menu) reads a `.vcf` file (vCard **3.x and 4.0**) and shows a **dry-run preview before anything is written**: new contacts, filled fields, conflicts, possible duplicates, entries that vanished from the file, malformed cards, and everything the file carries that Notees does not import. **Import** applies exactly the displayed plan as ONE undo step; **Cancel** writes nothing.

The mapping (losses are always reported, never silently dropped):

| vCard | Notees |
|---|---|
| `FN` | the display title (missing `FN` derives from `N`, else the first email — reported) |
| `N` | Given name / Family name (the additional/prefix/suffix components report as losses) |
| `ORG` | **Works at** — the organization found by exact name or created (the department component reports) |
| `TITLE` | Job title |
| `EMAIL` / `TEL` | the Email / Phone channels; `TYPE` maps to the label: work/home ride verbatim, `cell` → Mobile, fax/pager ride verbatim, custom types survive verbatim; the transport types (`internet`, `x400`, `voice`, `pref`) are documented non-losses |
| `ADR` | Address (the structured components flatten to one line; `TYPE` as above) |
| `URL` | Website — single value: the first URL maps, further URLs report |
| `UID` | the import identity (below) — never a property |
| `REV` | conflict-report context only — never stored, never an authority to overwrite |
| `KIND` | `org` → an Organization; `individual`/absent → a Person; anything else imports as a bare Agent with a loss note |
| everything else (`PHOTO`, `NOTE`, `BDAY`, `X-…`, …) | reported losses — photos/assets are out of scope for now |

**Identity.** A contact's node id stays a Notees UUID; the import maps the card's `UID` to the node through the workspace's external-id mappings, so re-importing the same file **updates instead of duplicating** — an identical second import writes nothing at all. A card with no `UID` keys on a documented stable fingerprint of its normalized name, organization, emails, and phones; if those fields change enough to change the fingerprint, the import creates a **new candidate** and reports the possible duplicate — it never silently merges two contacts.

**Conflicts.** The default is **Notees-wins, fills-empty**: only empty fields take the file's values; a field that differs on both sides is listed as a conflict and keeps your value. The preview's **source wins** checkbox is the explicit per-import override — the preview re-renders so you see exactly what will be replaced before you apply. A card's `REV` timestamp never authorizes an overwrite by itself.

**Vanished cards never delete.** A contact whose card left the file is listed as vanished and kept. Multiple sources feeding one contact are never auto-merged — duplicate review is always yours.

### Exporting vCards

The hub's **Export** action (the top bar's ⋮ More actions menu) downloads every listed contact as one **vCard 4.0** file (`contacts.vcf`, strict RFC 6350 — CRLF, folded lines, verified in the test suite against an independent parser). The mapping is the import table's inverse: the title becomes `FN`, the split becomes `N`, each **Works at** target an `ORG` line, Job title `TITLE`, the channels `EMAIL`/`TEL`/`ADR` with their labels riding `TYPE` (Mobile exports as the registered `cell`, custom labels verbatim — qualifiers round-trip), Website `URL`, and organizations carry `KIND:org`. `REV` stamps the export time.

**Identity survives the round-trip.** A contact that was imported keeps its original `UID`; a Notees-native contact exports `UID:urn:uuid:<its node id>`. Re-importing an export therefore **updates instead of duplicating** — the importer reconciles a `urn:uuid` UID onto the node with that exact id, and a fingerprint-keyed contact exports its fingerprint as the `UID`, so the same external mapping matches again. Anything the format cannot represent is reported in a notification (a contact with no title is skipped and named; an empty channel value is dropped and named) — never silently lost. The export is one bounded pass over the contact list — linear in the number of contacts, no server round-trip; it works offline.
