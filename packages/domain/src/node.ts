/**
 * Node model helpers — the Revision-12 embedding model (is_class /
 * is_embedded), name derivation, plaintext excerpts. Domain-pure: no
 * IO, no storage.
 *
 * Render cascade (SCHEMA.md): is_class → ClassView; parentless → document
 * chrome UNLESS a member class effectively carries parentlessRole "block"
 * (the class-level render contract, resolved by the
 * caller's extends-aware resolver); a parented node renders with document
 * chrome ONLY when is_embedded = 0 (the standalone claim) AND its parent
 * also renders with document chrome — classes are not pages (ClassView), so
 * a standalone claim under a class or an embedded block parent is inert.
 * The flag is read ONLY in the parentless branch (the is_embedded symmetry:
 * the embedding flag is read only in the parented branch). The store
 * enforces the invariant write-time (a standalone claim under a non-page
 * parent is never stored — the guard's page predicate is flag-aware); render
 * assumes it.
 */

import type { ContentAst, ContentToken } from "@notees/protocol";

import { dateNodeDisplayLabel, parseDateNodeId } from "./dates.js";
import { flattenMarkdownLinks } from "./markdownLinks.js";

export interface NodeLike {
  id: string;
  /** Class identity bit — the ONLY identity marker (classes are always
   * roots). Accepts the store row shape (0/1) too. */
  isClass?: boolean | number;
  /** Embedding flag for parented non-class nodes (Revision 12): false/absent
   * = a standalone structural element — the parent's main-children zone
   * (the Page role); true = embedded in the parent's body (the Block role,
   * the default). Unread for parentless nodes and classes. */
  isEmbedded?: boolean | number;
  /** Tree placement; null/absent = workspace root. */
  parentId?: string | null;
  /** @deprecated The node `name` column is being retired (title-is-content):
   * a node's title is its content. Remaining readers are transition-only. */
  name?: string | null;
  contentAst?: ContentAst | null;
  /** System classes (day/month/year drive date display formatting). */
  classIds?: string[];
}

export const DISPLAY_NAME_MAX = 80;

/**
 * The node's FULL title — the same derivation as deriveDisplayName
 * (title-is-content excerpt + the date-node formatting branch) WITHOUT the
 * display budget slice. Dense chrome (breadcrumbs, pickers, sidebar rows)
 * reads the capped deriveDisplayName; node links and mention chips render
 * the complete name (a link must read as the page's whole
 * title, never a truncation), so they read this.
 *
 * Date formatting applies ONLY to date nodes: a
 * deterministic date id (the year/month/day chain) formats from the id, and
 * a compact YYYYMMDD-style excerpt formats only when the node carries a
 * date class — an 8-digit title on an ordinary page stays literal.
 * `resolveClassName` / `resolveMentionName` include class chips' / mentions'
 * resolved labels in the excerpt (optional — the pure default drops bare
 * chips and label-less mentions, see plainTextExcerpt).
 */
export function fullTitleOf(
  node: NodeLike,
  resolveClassName?: (classId: string) => string | null,
  resolveMentionName?: (targetNodeId: string) => string | null,
): string {
  const fromId = parseDateNodeId(node.id);
  if (fromId !== null) return dateNodeDisplayLabel(fromId, fromId.precision);
  // The display-name flatten reduces markdown link/image spans in the
  // excerpt to their visible text (owner papercut — a web source titled
  // `[label](url)` read as raw bracket syntax in the hub's Title column).
  // Plain text passes through untouched (the conservative link grammar).
  const excerpt = flattenMarkdownLinks(plainTextExcerpt(node.contentAst, resolveClassName, resolveMentionName)).trim();
  if (!excerpt) return "";
  const dateFormatted = formatDateNodeName(excerpt, node.classIds);
  return dateFormatted ?? excerpt;
}

/**
 * Plaintext excerpt of a content token stream (display-name and fallback
 * purposes; the search package owns the full FTS extraction spec).
 * Includes: text runs, typed-link text, a mention's label (its one-off
 * `customLabel`, else the target's CURRENT display name when a resolver is
 * passed), a class chip's label, math expressions; recurses quotes and
 * headings. Skips: asset_ref/embed_ref/query/whiteboard (structural tokens
 * carry no prose).
 *
 * A mention's visible label and a class chip's label are live graph state —
 * names this pure helper cannot resolve on its own. Callers with client
 * access pass `resolveMentionName` / `resolveClassName`; a token carrying its
 * own one-off label (`customLabel` / `displayText`) wins over the resolved
 * name. Without resolvers a bare mention excerpts to "" (the caller falls
 * back to the resolved target display name or its own placeholder).
 */
export function plainTextExcerpt(
  ast: ContentAst | null | undefined,
  resolveClassName?: (classId: string) => string | null,
  resolveMentionName?: (targetNodeId: string) => string | null,
): string {
  if (!ast) return "";
  const parts: string[] = [];
  const walk = (tokens: readonly ContentToken[]) => {
    for (const token of tokens) {
      if ((token as { type: string }).type === "typed_link") {
        const legacyText = (token as unknown as { text?: unknown }).text;
        if (typeof legacyText === "string") parts.push(legacyText);
        continue;
      }
      switch (token.type) {
        case "text":
          parts.push(token.text);
          break;
        case "mention": {
          const label =
            token.customLabel ?? resolveMentionName?.(token.targetNodeId) ?? null;
          if (label !== null && label !== "") parts.push(label);
          break;
        }
        case "class_link": {
          const label = token.displayText ?? (resolveClassName?.(token.classId) ?? null);
          if (label !== null) parts.push(label);
          break;
        }
        case "math":
          parts.push(token.expression);
          break;
        case "quote":
        case "heading":
          walk(token.children);
          break;
        case "hard_break":
          parts.push(" ");
          break;
        default:
          break;
      }
    }
  };
  walk(ast);
  return parts
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Display-name derivation (SCHEMA.md,"title-is-content"): a
 * node's title IS its own text content — there is no separate name field
 * for any node (pages, blocks AND classes); the display name is the content
 * excerpt; renames never propagate (mentions render the target's current
 * name). Callers fall back to a human "Untitled" label when this returns "".
 *
 * Date nodes (year/month/day system classes) carry the raw YYYYMMDD-style
 * label as their CONTENT (and a content-addressed id); display formats it
 * per the workspace setting shape (default YYYY/MM/DD, zero-padded segments
 * dropped): 20290000 → 2029, 20290600 → 2029/06, 20290627 → 2029/06/27.
 * Date formatting applies ONLY to date-classed nodes — see fullTitleOf.
 *
 * The result is capped at DISPLAY_NAME_MAX — the dense-chrome budget.
 * Node links/mention chips read fullTitleOf instead (the complete title).
 * Pass `resolveClassName` / `resolveMentionName` to include class chips' /
 * mentions' resolved labels in the excerpt (flattened chrome: tab title,
 * table cells); without them a bare chip and a label-less mention contribute
 * nothing.
 */
export function deriveDisplayName(
  node: NodeLike,
  resolveClassName?: (classId: string) => string | null,
  resolveMentionName?: (targetNodeId: string) => string | null,
): string {
  return fullTitleOf(node, resolveClassName, resolveMentionName).slice(0, DISPLAY_NAME_MAX);
}

/**
 * Flatten any token stream to text-only content (pages and classes carry
 * text-only content — SCHEMA.md "title-is-content"). Used when a block is
 * promoted to a page/class and by the applier's text-only constraint.
 * Inline rich tokens (mentions, chips, links, marks) fold into their plain
 * text; block-scale structural widgets (whiteboard, query, code_block)
 * survive as tokens — they are displays/source, not prose, and
 * a whiteboard/code page is a real surface (the flatten would otherwise
 * destroy it). `hr` is deliberately NOT a survivor: it carries
 * no prose. `resolveMentionName` / `resolveClassName` let store-side callers
 * fold a mention's / chip's CURRENT label into the flattened title (the
 * no-stored-link-text ruling — the wire carries no captured text to fold).
 */
export function stringifyContentAst(
  ast: ContentAst | null | undefined,
  resolveClassName?: (classId: string) => string | null,
  resolveMentionName?: (targetNodeId: string) => string | null,
): ContentAst {
  if (!ast) return [];
  const proseTokens: ContentToken[] = [];
  const survivors: ContentToken[] = [];
  for (const token of ast) {
    if (token.type === "whiteboard" || token.type === "query" || token.type === "code_block") {
      survivors.push(token);
      continue;
    }
    if (token.type === "text") {
      const semanticMarks = (token.marks ?? []).filter((m) => typeof m !== "string");
      if (semanticMarks.length > 0 && token.text.trim() !== "") {
        proseTokens.push({ type: "text", text: token.text, marks: semanticMarks });
      } else {
        proseTokens.push({ type: "text", text: token.text });
      }
      continue;
    }
    const text = plainTextExcerpt([token], resolveClassName, resolveMentionName);
    if (text !== "") proseTokens.push({ type: "text", text: `${text} ` });
  }
  const out: ContentAst = [];
  let plain = "";
  const flushPlain = () => {
    const trimmed = plain.replace(/\s+/g, " ").trim();
    plain = "";
    if (trimmed !== "") out.push({ type: "text", text: trimmed });
  };
  for (const token of proseTokens) {
    if (token.type === "text" && token.marks === undefined) {
      plain += (plain !== "" && !plain.endsWith(" ") ? " " : "") + token.text;
    } else if (token.type === "text") {
      flushPlain();
      out.push(token);
    }
  }
  flushPlain();
  return [...out, ...survivors];
}

/** True when every token is plain text or a structural widget (pages/classes only). */
export function isTextOnlyContent(ast: unknown): boolean {
  if (!Array.isArray(ast)) return false;
  return ast.every((token) => {
    if (typeof token !== "object" || token === null) return false;
    const type = (token as { type?: unknown }).type;
    if (type === "whiteboard" || type === "query" || type === "code_block") return true;
    return type === "text" && typeof (token as { text?: unknown }).text === "string";
  });
}

/**
 * Display-time horizontal-rule derivation: true ONLY when
 * the content AST is exactly one plain text run equal to "---" — no inline
 * marks, no other tokens, no whitespace tolerance (an exact match). The rule
 * is purely render state: the node is an ordinary text block on the wire and
 * in the store (zero protocol footprint), and renderers (the web block row,
 * the HTML export) derive the rule from the content. Typing anything else
 * turns the block back into an ordinary block by construction.
 */
export function isRuleContent(ast: unknown): boolean {
  if (!Array.isArray(ast) || ast.length !== 1) return false;
  const token = ast[0];
  if (typeof token !== "object" || token === null) return false;
  const candidate = token as { type?: unknown; text?: unknown; marks?: unknown };
  if (candidate.type !== "text" || candidate.text !== "---") return false;
  // No inline marks: the key absent, or the wire grammar's empty "no marks".
  return (
    candidate.marks === undefined ||
    (Array.isArray(candidate.marks) && candidate.marks.length === 0)
  );
}

const DATE_CLASS_IDS = new Set(["00000000-0000-0000-0001-000000000003", "00000000-0000-0000-0001-000000000004", "00000000-0000-0000-0001-000000000005"]);

/**
 * Format a raw date-node name; null when the name is not the YYYYMMDD shape
 * OR the node does not carry a date class (year/month/day). The class check
 * is date formatting applies only to
 * date-classed nodes — an ordinary page whose title happens to be 8 digits
 * keeps its literal title everywhere. Nodes with a deterministic date id
 * never reach this branch (fullTitleOf formats from the id first).
 */
export function formatDateNodeName(name: string, classIds?: readonly string[]): string | null {
  if (classIds?.some((id) => DATE_CLASS_IDS.has(id)) !== true) return null;
  const digits = name.replace(/\D/g, "");
  if (!/^\d{8}$/.test(digits)) return null;
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  if (month === "00") return year;
  if (day === "00") return `${year}/${month}`;
  return `${year}/${month}/${day}`;
}

/** Class identity bit (Revision 11): true for class nodes — the only
 * identity marker; placement alone never makes a node a class. */
export function isClassNode(node: Pick<NodeLike, "isClass">): boolean {
  return !!node.isClass;
}

/**
 * Document-chrome predicate (the Page role): ClassView rows excluded (first
 * cascade branch), and a parented row renders with document chrome exactly
 * when is_embedded = 0 (the standalone claim) AND its parent also renders with
 * document chrome (the parent-page condition; a
 * class or embedded-block parent makes the claim inert).
 *
 * The parentless branch is class-aware: a parentless non-class row renders with
 * document chrome UNLESS one of its classes is effectively flagged
 * `parentlessRole: "block"` — the class config demotes its standalone members
 * to the Block role. The flag is read ONLY here (the is_embedded symmetry:
 * the embedding flag is read only for parented rows); "effective" is
 * extends-aware (own flag OR any extends-ancestor's — one-way demote,
 * resolved by the caller's `isParentlessBlockClass`). An omitted resolver or
 * classIds means "no class context at hand" and the row renders as a
 * document — the pre-flag behavior, so parentless callers without class
 * access are unchanged.
 *
 * `parent` is the parent row's render facts, when the caller has them. The
 * store enforces the invariant write-time (a standalone claim under a
 * non-page parent is never stored), so an omitted/absent parent means "not
 * at hand" and the flag is trusted — deeper ancestry than one level rides
 * the same invariant.
 */
export function rendersWithDocumentChrome(
  node: Pick<NodeLike, "isClass" | "parentId" | "isEmbedded" | "classIds">,
  parent?: Pick<NodeLike, "isClass" | "parentId" | "isEmbedded"> | null,
  isParentlessBlockClass?: (classId: string) => boolean,
): boolean {
  if (node.isClass) return false;
  if (node.parentId == null) {
    if (isParentlessBlockClass === undefined || node.classIds === undefined) return true;
    return !node.classIds.some(isParentlessBlockClass);
  }
  if (node.isEmbedded !== false && node.isEmbedded !== 0) return false;
  if (parent == null) return true;
  return rendersWithDocumentChrome(parent, null, undefined);
}

/**
 * Inline-block predicate (the Block role): a parented non-class node that
 * does NOT render with document chrome — embedded in the parent's body, or
 * a standalone claim inert under a non-page parent — OR a parentless node
 * whose classes effectively carry `parentlessRole: "block"`.
 */
export function rendersAsInlineBlock(
  node: Pick<NodeLike, "isClass" | "parentId" | "isEmbedded" | "classIds">,
  parent?: Pick<NodeLike, "isClass" | "parentId" | "isEmbedded"> | null,
  isParentlessBlockClass?: (classId: string) => boolean,
): boolean {
  return !node.isClass && !rendersWithDocumentChrome(node, parent, isParentlessBlockClass);
}
