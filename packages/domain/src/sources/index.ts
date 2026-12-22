/**
 * sources/ — the source-library family (citekeys, class bindings, display
 * derivation, duplicate detection, fill planning, input classification).
 *
 * This subdirectory is the extraction seam: the family is grouped here as
 * an internal module boundary of @notees/domain. It is deliberately NOT a
 * separate package yet — the family is being extracted against the domain's
 * public surface, and a standalone package is the next step only once the
 * seam proves independent ownership (the round-1 review condition).
 */
export * from "./citekey.js";
export * from "./citekey-derive.js";
export * from "./citekey-migration.js";
export * from "./source-class-bindings.js";
export * from "./source-display.js";
export * from "./source-duplicates.js";
export * from "./source-fill.js";
export * from "./source-input.js";
