/**
 * Citekey pattern language — RE-EXPORT SHIM. The contract lives in
 * `@notees/domain` (`packages/domain/src/citekey.ts` — the shared
 * grammar + generation every client replicates; parity vectors:
 * packages/domain/fixtures/sources/citekey-pattern.json +
 * citekey-generate.json). This module keeps the historical import path so
 * the web surfaces (the settings section, quick-create, the sources hub)
 * read the same functions; nothing here re-implements the grammar.
 */

export {
  CITEKEY_SAMPLE_ENTRY,
  DEFAULT_CITEKEY_PATTERN,
  citekeyCollisionSuffix,
  compileCitekeyPattern,
  generateCitekey,
  renderCitekeyPattern,
  type CitekeyEntry,
  type CompiledCitekeyPattern,
} from "@notees/domain";
