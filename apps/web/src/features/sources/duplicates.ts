/**
 * duplicates — the DETECTION half of the Zotero-like source duplicates
 * feature. The grouping contract lives in `@notees/domain`
 * (`packages/domain/src/source-duplicates.ts` — the identifier + fuzzy
 * title keys, the union-find, the deterministic ordering; parity vectors:
 * packages/domain/fixtures/sources/source-duplicates.json). This module
 * keeps the historical hub-row signature so the view, the merge modal, and
 * their tests read the same non-generic shape; the merge rides the existing
 * merge machinery (`packages/store/src/merge.ts`).
 */

import {
  groupSourceDuplicates as groupSourceDuplicatesBase,
  type SourceDuplicateGroup as SourceDuplicateGroupBase,
} from "@notees/domain";

import type { SourceRow } from "./sourcesQuery.js";

export {
  normalizeSourceTitleText,
  type SourceDuplicateRow,
} from "@notees/domain";

/** The hub-row specialization of the shared group shape (the historical
 *  export name the view and the merge modal import). */
export type SourceDuplicateGroup = SourceDuplicateGroupBase<SourceRow>;

/** Group duplicate hub rows — the domain's deterministic union-find over
 *  the SourceRow projection. */
export function groupSourceDuplicates(
  rows: readonly SourceRow[],
): SourceDuplicateGroup[] {
  return groupSourceDuplicatesBase(rows);
}
