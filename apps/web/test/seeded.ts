/**
 * The seeded-world helpers for the E2EE-only suite: every test client rides
 * the sealed wire with the published test key (see test/setup.ts), so the
 * FIRST client to bootstrap a fresh test relay seeds the workspace — the
 * system classes, the property schemas, and the inbox page land in every
 * store. The keyless-era assertions use these helpers to see past the seeds.
 */

import { SYSTEM_PAGE_UUIDS } from "@notees/domain";

/** The one seeded page (the inbox) — the only non-class node the manifest authors. */
export const SEED_INBOX_ID = SYSTEM_PAGE_UUIDS.inbox;

/** Drop the seeded inbox page from a listPages()-style result. */
export function withoutSeedPages<T extends { id: string }>(pages: T[]): T[] {
  return pages.filter((page) => page.id !== SEED_INBOX_ID);
}
