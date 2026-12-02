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

The **Contacts** sidebar entry opens `/contacts` (the URL and the tab title are the surface's own). The hub lists every agent-family member — persons and organizations together, alphabetical — with a kind badge and the email/phone previews inline. **Search** (the top-bar field) narrows by name or by channel text, case-insensitively.

The **quick-add bar** creates a contact from a display title alone: pick **Person** or **Organization**, type the name, Enter. The bar stays put for rapid entry; the given/family split and every other field wait on the contact's page, optional forever.

A row's **Edit** action expands the inline channel editor: add an email or phone, edit the address in place (commits on Enter or click-away), set or clear its label from the dropdown, or remove it. Every change is one ordinary property write — one undo step each ([undo.md](undo.md)) — and a failed write surfaces as a notification and leaves the stored value untouched. The title opens the contact's page.

States, honestly: an empty workspace gets the empty state plus the quick-add bar; a search with no hits says so; when the contact properties can't be authored in the current workspace the hub says channels are read-only instead of failing per keystroke; and the hub works fully offline — contacts are local-first like everything else, so adds and edits queue and sync when the server is back ([offline-and-sync.md](offline-and-sync.md)).

## Import and export

vCard import and export land with the next slices of the contacts program; this page gains their sections when they ship.
