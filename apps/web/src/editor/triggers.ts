/**
 * triggers.ts — the capture-trigger registry (slice 2 of the editor kernel
 * extraction): `@`, `#`, `+`, and `/` are REGISTRY ENTRIES with one
 * conflict/order contract, replacing the per-char if-chain the editor grew.
 *
 * The contract:
 *
 * 1. ONE CHAR, ONE TRIGGER. The registry is a char-keyed map built at
 *    module load; a duplicate char fails loud at build time (a registry
 *    bug, never a runtime ambiguity). Lookup order is therefore irrelevant
 *    — there is never a second candidate to break a tie with.
 * 2. ONE BOUNDARY RULE for every trigger: a sigil opens its capture when
 *    typed at the start of the text or right after any non-word character
 *    (`isTriggerBoundary` — the email `a@b` case stays silent).
 * 3. AN OPEN CAPTURE OWNS THE KEYBOARD: while a capture is live, new
 *    trigger chars never open a second capture — reconciliation only
 *    closes the open one (trigger backspaced over / caret left the query)
 *    or tracks its query. The node-picker kinds (@ # +) own their search
 *    input; the slash kind tracks the inline query.
 * 4. AVAILABILITY is a pure predicate over the edit context (e.g. the `+`
 *    class capture never opens on a date-chain node — the class set is
 *    platform-fixed, SCHEMA.md "Datetime"). An unavailable trigger types
 *    as plain text.
 *
 * The `@`-over-a-selection and Ctrl/Cmd+L gestures are NOT registry
 * entries — they ride an existing selection rather than a typed sigil
 * (BlockTextEditor.openMentionFromSelection).
 */

import { parseDateNodeId } from "@notees/domain";

import type { CaptureKind } from "@/features/block-editor/captureModel.js";
import { isTriggerBoundary, TRIGGER_CHAR } from "@/features/block-editor/captureModel.js";

/** Facts the availability predicates read (kept minimal on purpose). */
export interface TriggerContext {
  /** The edited block's id (the date-chain lock keys off it). */
  blockId: string;
}

export interface TriggerSpec {
  /** The sigil character (one char — the registry key). */
  char: string;
  /** The capture kind the sigil opens. */
  kind: CaptureKind;
  /** Pure availability gate (rule 4). */
  available(context: TriggerContext): boolean;
}

/** The registry, in declaration order (order is documentation only — rule 1
 *  makes lookup order-free). */
export const TRIGGER_REGISTRY: readonly TriggerSpec[] = [
  { char: "@", kind: "mention", available: () => true },
  { char: "#", kind: "tag", available: () => true },
  {
    char: "+",
    kind: "class",
    // Date-chain class lock (SCHEMA.md "Datetime"): the class set is fixed —
    // the "+" capture never opens on a date node.
    available: ({ blockId }) => parseDateNodeId(blockId) === null,
  },
  { char: "/", kind: "slash", available: () => true },
];

const BY_CHAR = new Map<string, TriggerSpec>();
for (const spec of TRIGGER_REGISTRY) {
  if (spec.char.length !== 1) {
    throw new Error(`trigger "${spec.char}" is not a single character`);
  }
  if (TRIGGER_CHAR[spec.kind] !== spec.char) {
    throw new Error(`trigger "${spec.char}" disagrees with TRIGGER_CHAR for kind "${spec.kind}"`);
  }
  if (BY_CHAR.has(spec.char)) {
    throw new Error(`duplicate trigger char "${spec.char}" — one char, one trigger`);
  }
  BY_CHAR.set(spec.char, spec);
}

/** The trigger a typed character claims (null = plain text). */
export function triggerForChar(char: string): TriggerSpec | null {
  return BY_CHAR.get(char) ?? null;
}

/**
 * Resolve a typed sigil to the capture it should open: the char must be a
 * registered trigger, typed at a boundary (rule 2), and available in the
 * context (rule 4). `prevChar` is the character before the sigil, or
 * undefined at the start of the text.
 */
export function resolveTrigger(
  char: string,
  prevChar: string | undefined,
  context: TriggerContext,
): TriggerSpec | null {
  const spec = triggerForChar(char);
  if (spec === null) return null;
  if (!isTriggerBoundary(prevChar)) return null;
  if (!spec.available(context)) return null;
  return spec;
}