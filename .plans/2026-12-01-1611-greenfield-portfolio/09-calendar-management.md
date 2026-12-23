# 9. Calendar management and integration

[Portfolio](plan.md) · **Status:** SHIPPED (one-way); outbound feeds
retired; follow-ups parked · **Priority:**
one-way completion first; two-way and RR5 expansion remain owner-gated

**Reconciliation 2026-12-23:** One-way iCal subscriptions, the vanished-UID
policy, and the RFC 5545 interop corpus shipped; published ICS feeds shipped
and were then retired with the zero-knowledge transition (plaintext feed
routes removed) — the proposal's own E2EE rule. Two-way sync and RR5
expansion are parked in `.agents/parked-decisions.md`.

## Goal and current-state evidence

Complete one-way calendar interop with secure ICS export and an explicit
vanished-UID policy while keeping the calendar a read model over ordinary nodes.

Port corpus: `apps/web/src/features/calendar/`, the event/date/Repeat domain
contracts, `apps/server/src/calendar-subscriptions.ts`, and `external_ref`.
Slice 0 revalidates RR5 coverage and workspace timezone behavior.

## Preserved model laws

- Events are classed nodes; dates are day-chain refs; occurrences are computed,
  never stored. Calendar writes use ordinary object/class/property ops.
- External subscriptions are coordination state. The feed is authoritative for
  mapped fields on refresh, but vanished UIDs never delete local nodes.
- E2EE workspaces cannot use server-polled plaintext subscriptions. The same
  limitation applies to server-rendered plaintext ICS export.

## ICS capability and E2EE decision

v1 ICS subscription feeds are available only for non-E2EE workspaces and are
explicit public-read capabilities. The settings UI names the exposed workspace,
date range, and fields before minting. Internal share id and raw feed token are
independent; only a token digest is stored. Tokens are random, revocable,
rotatable, optionally expiring, rate-limited, read-only, and excluded from logs
and audit content. Revocation takes effect on the next request; responses use
privacy-sane cache headers and no directory listing.

v1 exports the selected event collection's titles, date/time/range, recurrence,
and supported exception data. Private notes, backlinks, properties, and unrelated
descendants are excluded. Authenticated client-side `.ics` download may support
E2EE later because the client can decrypt; that is a separate slice from public
server feeds. No fake server-side E2EE feed is offered.

## Serialization contract

- RR5 emits only mappings proven lossless to VEVENT/RRULE. Unsupported rules
  fail per event with an explicit feed diagnostic rather than a changed rule.
- Timed events use the workspace timezone with the required VTIMEZONE data;
  DST gaps, folds, and zone changes have golden tests. UTC output is allowed
  only when it preserves the same instants.
- All-day ranges use exclusive `DTEND`; date/time precision is preserved.
  Detached exceptions map to `RECURRENCE-ID`; exclusions map to `EXDATE`;
  `UNTIL` and completion metadata are not conflated.
- Lines are folded and text escaped per RFC 5545. UIDs are stable, `DTSTAMP`
  is valid, and sequence/last-modified behavior is specified.

## Vanished-UID decision

Default policy is **keep forever and surface disappearance**. A UID counts as
missing only after two consecutive successfully fetched and fully parsed feeds
from the same subscription both omit it. Network errors, HTTP failures,
truncated bodies, parse failures, and authentication failures never advance
this counter. A valid empty feed may advance it; a failed feed may not.

The subscription status lists missing counts and affected events without
trashing or editing them. Restoring the UID clears the marker. Removing a
subscription keeps imported events. Automatic archive/trash is out of v1 and
would need a separate owner decision.

## Non-goals

- No two-way CalDAV/Google write-back, hidden occurrence objects, server-side
  E2EE plaintext access, or automatic deletion.
- No BYSETPOS/per-occurrence-time/multi-series expansion outside an owner-gated
  protocol batch with fixtures and client lockstep.

## Slices and acceptance gates

### 0. Golden interop corpus

Cover all-day/timed/ranged events, RR5 rules, detached exceptions, exdates,
until, DST gap/fold, timezone changes, escaping/folding, stable UIDs, empty
feeds, and unsupported rules. Parse output with an independent ICS parser and
compare the supported semantic projection.

### 1. ICS capability and export

- Mint reveals the raw URL once, stores only its digest, and audits lifecycle
  events without token/content leakage.
- Revoke/rotate/expiry/404/cache/rate-limit behavior passes route tests.
- E2EE public-feed requests fail with an explicit unsupported-state response;
  no plaintext endpoint exists for them.
- The feed round-trips every supported golden event and honestly reports every
  unsupported one. Settings explains exactly what the URL exposes.

### 2. Vanished-UID status

One success missing a UID does not mark it; two consecutive successes do.
Intervening failures reset neither last-seen nor event data and do not advance
the counter. UID reappearance heals status. Valid empty feeds and parse failures
are distinct fixtures.

### 3. Owner-gated later programs

Two-way sync and RR5 expansion each receive their own proposal after one-way
slices ship and real usage justifies them.

## Verification and rollback

Run calendar/recurrence, subscription, route/capability, independent-parser,
timezone, and visual tests plus the full gate. Feed revocation requires no data
migration and immediately restores denial. Update calendar and sharing docs,
OpenAPI threat models, and the changelog per slice.
