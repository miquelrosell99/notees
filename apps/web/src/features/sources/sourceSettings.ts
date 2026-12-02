/**
 * The sources feature-settings read — ONE snapshot every consumer keys off
 * (moved out of quickCreate so the derived-citekey engine and the create
 * flow share it without an import cycle; quickCreate re-exports it for the
 * historical import path).
 *
 * Defaults (an absent row or absent key is the server default): the
 * pattern undefined (the default pattern renders instead), the resolver ON
 * (the egress gate — only an explicit false disables), generation governed
 * by the FEATURE toggle alone (enabled:false — the family off — is the
 * only off switch; the retired autoCitekey key is never read: rows carrying
 * it converge by idempotence, one whole-row settings write at a time), and
 * the citekey authority LEGACY (the derived-on-read cutover rides the
 * `citekeyAuthority: "derived"` settings key the migration script writes —
 * absent means the stored values keep their authority).
 */

/** The structural feature-rows read the snapshot composes from. */
export interface SourceSettingsClient {
  listFeatureRows?(): Array<{
    feature: string;
    enabled: boolean;
    settings?: Record<string, unknown> | undefined;
  }>;
}

/**
 * The citekey/resolver-surface snapshot of the sources feature settings.
 * Generation has NO toggle (the owner ruling 2026-10-29: citekeys always
 * generate while the Sources feature is on — the opt-out is pinning or a
 * hand-edit, never a default-off switch); the snapshot carries the feature
 * gate itself so every consumer keys off ONE read.
 */
export interface SourceSettingsSnapshot {
  citekeyPattern: string | undefined;
  /** The feature gate: an absent row or an explicit enabled:false disables
   *  every automatic citekey write (create-fill, backfill, auto-track). */
  sourcesEnabled: boolean;
  /**
   * The resolver gate read (the add-source dialog): an absent row or absent
   * key is the server default ON — only an explicit `false` disables.
   */
  resolverEnabled: boolean;
  /** The reading tracker (proposal 2026-11-26): off unless explicitly enabled. */
  readingTracker: boolean;
  /**
   * The citekey authority (SCHEMA.md "Citations — citekey authority"):
   * "legacy" (the default — stored values are authoritative and the
   * watcher mends them) or "derived" (unpinned citekeys compute on read;
   * the stored rows are legacy cache candidates and the watcher is
   * retired). The migration script owns the flip.
   */
  citekeyAuthority: "legacy" | "derived";
}

/** The sources feature row read (task-5 settings write the same row). */
export function readSourceSettings(client: SourceSettingsClient): SourceSettingsSnapshot {
  const rows = client.listFeatureRows?.() ?? [];
  const row = rows.find((entry) => entry.feature === "sources");
  const settings = row?.settings ?? {};
  return {
    citekeyPattern: typeof settings.citekeyPattern === "string" ? settings.citekeyPattern : undefined,
    sourcesEnabled: row === undefined || row.enabled !== false,
    resolverEnabled: settings.resolverEnabled !== false,
    readingTracker: settings.readingTracker === true,
    citekeyAuthority: settings.citekeyAuthority === "derived" ? "derived" : "legacy",
  };
}
