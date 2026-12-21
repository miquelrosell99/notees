/**
 * Content grammar — flat token stream (normative: SCHEMA.md "Content grammar").
 *
 * A block node's content is ONE flat, ordered token array. There are no
 * block-level "segments": paragraph spacing, quotes, queries, whiteboards,
 * assets, and embeds are all TOKENS in the same stream. Block-scale tokens
 * (query/whiteboard/asset_ref/embed_ref) render inline-scale or full-width
 * island as a display decision. The design law applies: nothing in the grammar
 * prohibits where a token may appear; rendering defines presentation.
 *
 * Storage: the array serializes to JSON inside the block's per-node Y.Text
 * CRDT (canonical wire carrier contentDeltaB64; contentAst is the
 * readable carrier). Plaintext for FTS is derived by the applier, never stored
 * as truth.
 */

import { z } from "zod";

import { queryAstSchema } from "./query-ast.js";

const uuid = z.string().uuid();

export const MARKS = ["bold", "italic", "strike", "highlight", "code"] as const;
export type Mark = (typeof MARKS)[number];

/** Free verb, or bound to a property schema (create-and-bind gesture). */
export const typedLinkVerbSchema = z.union([
  z.string().min(1).max(128),
  z.object({ propertySchemaId: uuid }).strict(),
]);

export const typedLinkMetadataSchema = z
  .object({
    /** e.g. PDF page/section, auto-filled from the current selection. */
    locator: z.string().max(1024).optional(),
    /** Ordered nearest-first candidate node ids — RECORD, DON'T RESOLVE. */
    candidateSpans: z.array(z.string().min(1)).max(64).optional(),
  })
  .strict();
export type TypedLinkMetadata = z.infer<typeof typedLinkMetadataSchema>;

export const linkMarkValueSchema = z
  .object({
    href: z.string().min(1).max(4096),
  })
  .strict();
export type LinkMarkValue = z.infer<typeof linkMarkValueSchema>;

export const verbMarkValueSchema = z
  .object({
    verb: typedLinkVerbSchema,
    metadata: typedLinkMetadataSchema.optional(),
  })
  .strict();
export type VerbMarkValue = z.infer<typeof verbMarkValueSchema>;

/** External URL as a parameterized mark on a text run. */
export const linkMarkSchema = linkMarkValueSchema
  .extend({ type: z.literal("link") })
  .strict();
export type LinkMark = z.infer<typeof linkMarkSchema>;

/** Typed relation verb as a parameterized mark on a text run. */
export const verbMarkSchema = verbMarkValueSchema
  .extend({ type: z.literal("verb") })
  .strict();
export type VerbMark = z.infer<typeof verbMarkSchema>;

export const textMarkSchema = z.union([z.enum(MARKS), linkMarkSchema, verbMarkSchema]);
export type TextMark = z.infer<typeof textMarkSchema>;

/**
 * Transitional atomic token form of a typed verb, superseded by the `verb`
 * text mark. Retained until all clients apply verb marks and the keyed
 * migration rewrites stored tokens; retired outright in the lockstep release.
 */
export const typedLinkMarkSchema = z
  .object({
    type: z.literal("typed_link"),
    verb: typedLinkVerbSchema,
    /** The marked word exactly as written. */
    text: z.string().min(1),
    metadata: typedLinkMetadataSchema.optional(),
  })
  .strict();

export const mentionTokenSchema = z
  .object({
    type: z.literal("mention"),
    targetNodeId: uuid,
    /**
     * One-off custom label ("the Republic"). THE ONLY text a mention stores
     *: the link's visible text is NEVER captured —
     * it is computed at render time (customLabel ?? the target's current
     * display name), so renames re-resolve and no stored text can drift.
     * Absent = render the target's current name. Auto-rename does not apply
     * to a custom label. Length is bounded by the op payload cap, not a
     * per-label character limit.
     */
    customLabel: z.string().min(1).optional(),
    /** Stable per-link instance id (node_link assertion key: origin, target,
     * created, click/access times — ed link analytics). */
    linkId: uuid.optional(),
    /**
     * Link embedding: true = this link is an
     * EMBEDDED link — where the link is the sole content of its block, the
     * block presents the target's content inline in place (transclusion).
     * Absent/false = an ordinary inline link (the block renders the chip
     * even when the link is its whole content). Embedding is a MANUAL
     * per-link choice — the default is FALSE, and every pre-existing link
     * reads as false. The flag is independent of the node's own
     * `is_embedded` structural role.
     */
    isEmbedded: z.boolean().optional(),
  })
  .strict();

/**
 * Class chip — RENDER-ONLY reference to a class node (owner decision,
 *): inserting or deleting a chip does NOT mutate the block's
 * class_ids. Assignment is a separate gesture; a lint may suggest it.
 */
export const classLinkTokenSchema = z
  .object({
    type: z.literal("class_link"),
    classId: uuid,
    /** Optional one-off wording; default renders the class's current name.
     *  Length is bounded by the op payload cap, not a per-label limit. */
    displayText: z.string().min(1).optional(),
  })
  .strict();

export const textTokenSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
    marks: z.array(textMarkSchema).optional(),
  })
  .strict();

export const mathTokenSchema = z
  .object({
    type: z.literal("math"),
    expression: z.string().min(1).max(4096),
  })
  .strict();

export const hardBreakTokenSchema = z
  .object({ type: z.literal("hard_break") })
  .strict();

export const assetRefTokenSchema = z
  .object({
    type: z.literal("asset_ref"),
    assetId: uuid,
  })
  .strict();

/**
 * Embed — RENDER THE LIVE SUBTREE, NEVER A CLONE: live updates and
 * editing-through-the-embed then ride the standard notification/op path.
 * Cycle guard (depth cap + visited set) is a renderer obligation.
 *
 *`view` (additive) selects the presentation between
 * the two-point mention↔embed spectrum: absent (or the default "embed") =
 * the full live transclusion; "small_card" / "wide_card" = the intermediate
 * card references (a bounded card with the target's identity; navigation
 * rides the standard open gesture — cards never transclude). Unknown values
 * are rejected outright by the strict schema.
 */
export const EMBED_VIEW_MODES = ["embed", "small_card", "wide_card"] as const;
export type EmbedViewMode = (typeof EMBED_VIEW_MODES)[number];
export const embedViewModeSchema = z.enum(EMBED_VIEW_MODES);

export const embedRefTokenSchema = z
  .object({
    type: z.literal("embed_ref"),
    nodeId: uuid,
    view: embedViewModeSchema.optional(),
  })
  .strict();

/**
 * Block-scale: live query view. queryAst is the versioned QueryAST model
 * (local ./query-ast.ts — the AST lives in protocol because the content
 * grammar embeds it; @notees/query re-exports it). The union keeps it
 * loose-optional for forward compatibility: ASTs this build knows parse as
 * the real model; newer or foreign AST versions still apply as plain
 * records (the AST evolves by version, the content grammar must not reject
 * them).
 */
export const queryTokenSchema = z
  .object({
    type: z.literal("query"),
    queryAst: z.union([z.lazy(() => queryAstSchema), z.record(z.unknown())]),
    view: z.record(z.unknown()).optional(),
  })
  .strict();

/** Block-scale: whiteboard layout (shapes/strokes/viewport). */
export const whiteboardTokenSchema = z
  .object({
    type: z.literal("whiteboard"),
    layout: z.record(z.unknown()),
  })
  .strict();

/**
 * Block-scale: a code block. `text` is the verbatim source (the
 * grammar stores it plain — no nested tokens inside a code block);
 * `language` is an OPTIONAL hint tag (free lowercase string — "python",
 * "typescript", "mermaid", …) for renderers; absent = plain text. A
 * PROMOTION SURVIVOR alongside whiteboard/query: block→page/class promotion
 * stringifies rich tokens to text-only content but keeps code_block tokens
 * (a code page is a real surface — flattening would destroy the source).
 * Inline marks ("code") remain the inline-scale escape hatch; this token is
 * the block-scale one (it carries the language metadata a class-`code`
 * rendering never could).
 */
export const codeBlockTokenSchema = z
  .object({
    type: z.literal("code_block"),
    language: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9+#-]+$/, "language hint: lowercase letters, digits, +, #, -")
      .optional(),
    text: z.string().max(65536),
  })
  .strict();

/**
 * Block-scale: a horizontal rule — the layout divider token.
 * Carries no payload. NOT a promotion survivor: an hr holds no prose, so
 * block→page promotion stringifies it away (a rule in a page title is
 * meaningless).
 */
export const hrTokenSchema = z.object({ type: z.literal("hr") }).strict();

export const inlineTokenSchema = z.discriminatedUnion("type", [
  textTokenSchema,
  mentionTokenSchema,
  classLinkTokenSchema,
  mathTokenSchema,
  hardBreakTokenSchema,
]);

/** The only nested token: a quote contains inline tokens (hard breaks allowed). */
export const quoteTokenSchema = z
  .object({
    type: z.literal("quote"),
    children: z.array(inlineTokenSchema),
  })
  .strict();

/**
 * Block-scale: a heading — the document-structure marker v1 carried as
 * "Convert to heading". Contains the same inline union
 * as a quote; renderers present it as a large/bold line and the page's
 * Table of content derives from heading blocks alone. Like a quote it is
 * NOT a promotion survivor (stringify flattens it to its prose) and not
 * text-only (pages/classes stay text-only).
 */
export const headingTokenSchema = z
  .object({
    type: z.literal("heading"),
    children: z.array(inlineTokenSchema),
  })
  .strict();

export const contentTokenSchema = z.discriminatedUnion("type", [
  textTokenSchema,
  mentionTokenSchema,
  classLinkTokenSchema,
  mathTokenSchema,
  hardBreakTokenSchema,
  assetRefTokenSchema,
  embedRefTokenSchema,
  queryTokenSchema,
  whiteboardTokenSchema,
  quoteTokenSchema,
  headingTokenSchema,
  codeBlockTokenSchema,
  hrTokenSchema,
]);
export type InlineToken = z.infer<typeof inlineTokenSchema>;
export type ContentToken = z.infer<typeof contentTokenSchema>;
export type ContentAst = ContentToken[];

export type TypedLinkMark = z.infer<typeof typedLinkMarkSchema>;

export const contentAstSchema = z.array(contentTokenSchema);

export function extractTypedLinkMarks(ast: ContentAst) {
  const marks: z.infer<typeof typedLinkMarkSchema>[] = [];
  const visit = (token: ContentToken): void => {
    if ((token as { type: string }).type === "typed_link") {
      const legacy = token as unknown as z.infer<typeof typedLinkMarkSchema>;
      marks.push(legacy);
    } else if (token.type === "text") {
      for (const mark of token.marks ?? []) {
        if (typeof mark === "object" && mark.type === "verb") {
          marks.push({
            type: "typed_link",
            verb: mark.verb,
            text: token.text,
            ...(mark.metadata !== undefined ? { metadata: mark.metadata } : {}),
          });
        }
      }
    } else if (token.type === "quote" || token.type === "heading") {
      for (const child of token.children) visit(child);
    }
  };
  for (const token of ast) visit(token);
  return marks;
}
