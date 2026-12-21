/**
 * Operation type registry v2.
 *
 * Model per SCHEMA.md — this registry is the op-level expression of the
 * model. Associations are node-typed
 * property values or typed-link word marks in contentAst — there are no
 * relation.* ops. contentAst rides object.create/update (structural writes)
 * and object.text.merge (concurrent RGA inline edits over code points +
 * atomic rich tokens) as the materialized projection.
 */

import { z } from "zod";

import { colorValueSchema } from "./colors.js";
import { contentTokenSchema, linkMarkValueSchema, MARKS, textMarkSchema, verbMarkValueSchema } from "./content-mark.js";

const uuid = z.string().uuid();

/**
 * Per-block list style (the icon/color precedent): replaces the bullet dot
 * with a derived marker. The NUMBER is never stored — clients derive it at
 * render time from the contiguous run of same-style siblings (any sibling
 * without the same style resets the count). Absent/null = the bullet default
 * (the column stores SQL NULL); present-null on object.update CLEARS back to
 * the bullet, exactly like `color`.
 */
export const LIST_STYLES = ["numbered", "alpha", "roman"] as const;
export type ListStyle = (typeof LIST_STYLES)[number];
export const listStyleSchema = z.enum(LIST_STYLES);

// --- objects -----------------------------------------------------------------

export const objectCreatePayload = z
  .object({
    objectId: uuid,
    /**
     * Embedding flag (Revision 12): whether the node's content belongs to
     * its parent's body. true = embedded in the parent's body (the Block
     * role — inline, block chrome); false = a standalone structural
     * element under that parent (the Page role — the parent's
     * main-children zone, document chrome when zoomed). Unread for
     * parentless nodes (those render with document chrome by the second
     * cascade branch — standalone by definition) and for classes
     * (ClassView). Defaults to true: the applier defaults it by context —
     * 0 when parentless, 1 otherwise. Content is flattened to text-only
     * when is_class or NOT isEmbedded (the promotion boundary). The
     * parent-page condition is preserved: a
     * standalone claim is only effective under a page parent — the
     * applier rejects isEmbedded: false when the parent is a class or an
     * inline block (MoveGuardError). Class declaration remains the
     * class.create op. Placement itself lives only in the tree
     * (parentId). Domain typing (whiteboard, meeting, …) is classIds.
     * The retired nodeType (Revision 10) and presentAsMain (Revision 11)
     * keys are rejected outright by this strict schema; old stored logs
     * are rewritten to the new model by the one-time migration scripts
     * (scripts/migrate-node-type.mts, migrate-is-embedded.mts). */
    isEmbedded: z.boolean().optional(),
    classIds: z.array(uuid).default([]),
    tagIds: z.array(uuid).default([]),
    /**
     * The node's initial text content — a node's title IS its content
     * (SCHEMA.md "title-is-content"): there is no name field for objects or
     * classes. (Class labels ride class.create's contentAst; property schema
     * names are registry metadata, not node names.)
     */
    contentAst: z.array(z.unknown()).optional(),
    parentId: uuid.nullable().optional(),
    /**
     * Initial sibling placement (fractional child order — see object.move):
     * `afterId`/`beforeId` anchor the node next to that current sibling;
     * omit both to append at the end. At most one is meaningful; when both
     * are present `afterId` wins (the TS reference never sends both).
     */
    afterId: uuid.optional(),
    beforeId: uuid.optional(),
    /** Initial list style; absent/null = bullet (the default). */
    listStyle: listStyleSchema.nullish(),
  })
  .strict();

/**
 * RGA sequence-CRDT element id `[lamport, replica, index]` (SCHEMA.md "Concurrent text editing").
 * `replica` is the authoring envelope's id (unique per edit batch); `index` is
 * the atom's 0-based position inside that batch's `insert.atoms`.
 */
export const textElementIdSchema = z.tuple([
  z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  z.string().min(1).max(64),
  z.number().int().nonnegative().max(1_000_000),
]);

/** One inline atom: a single Unicode code point (with optional marks) or one atomic rich token. */
export const textAtomSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("text"),
      char: z.string().min(1).refine((s) => [...s].length === 1, { message: "text atom char must be one Unicode code point" }),
      marks: z.array(textMarkSchema).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("token"), token: contentTokenSchema }).strict(),
]);

/**
 * Atom inside `object.update.textSplice`: mirrors `object.update.contentAst`'s
 * loose token tolerance (foreign/future tokens pass through verbatim), unlike
 * the strict `object.text.merge` atom grammar.
 */
export const textSpliceAtomSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("text"),
      char: z.string().min(1).refine((s) => [...s].length === 1, { message: "text atom char must be one Unicode code point" }),
      marks: z.array(textMarkSchema).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("token"), token: z.record(z.unknown()) }).strict(),
]);

/** Author-observed RGA splice carried atomically on `object.update` (SCHEMA.md "Concurrent text editing"). */
export const textSpliceSchema = z
  .object({
    prefixAnchors: z.array(textElementIdSchema).max(100_000),
    delete: z.array(textElementIdSchema).max(100_000),
    after: textElementIdSchema.nullable(),
    atoms: z.array(textSpliceAtomSchema).max(100_000),
    suffixAnchors: z.array(textElementIdSchema).max(100_000),
  })
  .strict();

export const objectUpdatePayload = z
  .object({
    objectId: uuid,
    /** Embedding-flag toggle (Revision 12): promotion/demotion flips are
     * isEmbedded false/true (identity preserved; promotion stringifies
     * the content when the bit flips true → false). Parent-page condition
     *: promotion (isEmbedded: false) fails loud
     * when the parent is a class or an inline block, and demoting a
     * parented page fails loud while it carries standalone (is_embedded =
     * 0) children (MoveGuardError). Class declaration remains the
     * class.create op. The retired nodeType (Revision 10) and
     * presentAsMain (Revision 11) keys are rejected outright by this
     * strict schema; old stored logs are rewritten to the new model by
     * the one-time migration script (scripts/migrate-is-embedded.mts). */
    isEmbedded: z.boolean().optional(),
    icon: z.string().max(64).optional(),
    /** Preset token (`sky`) or custom `#RRGGBB` hex (colors.ts grammar);
     * null CLEARS the node's color. */
    color: colorValueSchema.nullish(),
    /**
     * Archival state:
     * `false` ARCHIVES the node, `true` UNARCHIVES it — a reversible STATE,
     * distinct from the trash table (deletion: object.delete/object.restore).
     * Platform-fixed, cardinality-1 node fundamental (the icon/color
     * precedent; the class registry `active` is a projection of the class
     * node's bit). Presence writes — absent = no write. The applier
     * projects the bit to `node.is_active`; it hides the node from every
     * DEFAULT read (active = 1 AND no trash row — SCHEMA.md "Node
     * structure"), while archived nodes stay restorable. Archive-anything:
     * any node may carry the bit, classes included (the system-class
     * gallery disable gesture rides it for non-locked system classes). */
    active: z.boolean().optional(),
    /**
     * Wire node fields (the icon/color precedent): platform-fixed node
     * fundamentals that core chrome or navigation reads/writes — an asset
     * node for the page cover, an asset node for the page banner, and the
     * main page a node alias points at (many-to-one FROM the alias: a node
     * aliases at most one node). Set via object.update only (object.create
     * carries no appearance/fundamental fields); `null` CLEARS. Presence
     * writes, null clears — the applier distinguishes absence (no write)
     * from present-null (SQL NULL), exactly like `color`. Reference
     * integrity (asset existence, alias-chain cycle validation, the
     * universal redirect) is a client/read-layer concern — the applier
     * maps the fields, it does not validate them. See SCHEMA.md
     * "Node structure" and "Node aliases". */
    coverAssetId: uuid.nullish(),
    bannerAssetId: uuid.nullish(),
    aliasedNodeId: uuid.nullish(),
    /**
     * Page subtitle shown in the core page chrome (the Capacities header
     * precedent): platform-fixed, cardinality-1, plain text — never a
     * class-bound property. Presence writes, null clears; length is bounded
     * by the op payload cap, not a per-field character limit.
     */
    description: z.string().nullish(),
    /** List style; null CLEARS back to the bullet default (like `color`). */
    listStyle: listStyleSchema.nullish(),
    /** Retired pre-RGA delta carrier (rejected by keyed clients; use contentAst). */
    contentDeltaB64: z.string().optional(),
    /** Materialized token-array carrier for structural / whole-content writes. */
    contentAst: z.array(z.unknown()).optional(),
    /**
     * Concurrent-text splice (SCHEMA.md "Concurrent text editing"): the exact
     * RGA splice from the author's observed live text to `contentAst`. Sealed
     * inside `$e`; the applier tombstones `delete` (recording pending
     * tombstones for ids whose inserts arrive later) and inserts `atoms`
     * chained after `after` under the splice Lamport band, so a whole-content
     * `object.update` and a concurrent `object.text.merge` converge
     * identically in any delivery order. Absent = diff against the last LWW
     * `baseAst`/`baseAnchors`.
     */
    textSplice: textSpliceSchema.optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 1, { message: "object.update requires at least one field" })
  .refine((p) => !(p.contentDeltaB64 !== undefined && p.contentAst !== undefined), {
    message: "exactly one content carrier per update",
  });

export const markEditOpSchema = z.discriminatedUnion("key", [
  z.object({ key: z.enum(MARKS), value: z.boolean() }).strict(),
  z.object({ key: z.literal("link"), value: linkMarkValueSchema.nullable() }).strict(),
  z.object({ key: z.literal("verb"), value: verbMarkValueSchema.nullable() }).strict(),
]);
export type MarkEditOp = z.infer<typeof markEditOpSchema>;

export const textEditSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("insert"),
      /** RGA origin anchor (null = head). Atoms chain after one another inside the batch. */
      after: textElementIdSchema.nullable(),
      atoms: z.array(textAtomSchema).min(1).max(100_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("delete"),
      targets: z.array(textElementIdSchema).min(1).max(100_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("mark"),
      /** Existing RGA element ids whose per-key mark registers are updated. */
      targets: z.array(textElementIdSchema).min(1).max(100_000),
      /** Mark-family updates; `null` clears the link or verb slot on each target. */
      ops: z.array(markEditOpSchema).min(1).max(16),
    })
    .strict(),
]);

/**
 * Commutative, order-independent rich-text merge (RGA over code points +
 * atomic rich tokens). Concurrent edits merge deterministically instead of
 * overwriting via row LWW; mentions, class links, and embeds stay atomic.
 */
export const objectTextMergePayload = z
  .object({
    objectId: uuid,
    /** Client's observed Lamport clock for this batch, 1..1e12 (atom ids use `[lamport, envelope.id, index]`). */
    lamport: z.number().int().min(1).max(1_000_000_000_000),
    edits: z.array(textEditSchema).min(1).max(1_000),
  })
  .strict();

export const objectDeletePayload = z
  .object({
    objectId: uuid,
    permanent: z.boolean().default(false),
  })
  .strict();

/**
 * Restore from the trash (SCHEMA.md deletion/restore semantics). Whole-tree:
 * the subtree trashed WITH the node reactivates; a descendant carrying its
 * OWN trash row was trashed independently and stays trashed (its subtree
 * rides along with it, not with this restore). LWW against object.delete by
 * log order — the single global relay log makes the pair convergent.
 * Corner: parent row missing (permanently deleted, legacy dangling row) →
 * reparent to the workspace root; a present-but-inactive parent is left
 * alone (restoring the parent later heals the tree; an active child under
 * a trashed parent is transient, never data loss).
 */
export const objectRestorePayload = z
  .object({
    objectId: uuid,
  })
  .strict();

/**
 * Empty the trash (the web Trash hub's"Empty trash" bulk gesture).
 * Permanently deletes every node carrying a non-permanent trash row — the
 * whole subtree rides with each root, exactly as `object.delete
 * {permanent: true}` — evaluated at APPLY time against the trash table, not
 * against an author-time id list: the envelope stays small regardless of
 * trash size, and an `object.restore` that lands before this op keeps its
 * node alive (it no longer carries a trash row, so empty does not touch it)
 * while one landing after is plain log-order LWW against the delete
 * tombstones. The op carries no payload; `affectedNodeIds` is the empty set
 * at author time. Replay is idempotent: a second application finds no
 * non-permanent trash rows and no-ops.
 */
export const trashEmptyPayload = z.object({}).strict();

/**
 * Reparenting + sibling ordering (the outliner's indent/outdent/Enter
 * placement). `parentId` null means workspace root and is legal ONLY for
 * pages — the store's placement CHECKs reject a parentless block, and the
 * applier's cross-row move guard rejects any class parenting (fail loud).
 * `afterId` places the node immediately after that sibling in the parent's
 * child order (Enter placement); `beforeId` places it immediately before
 * (the Enter-at-start / first-child placement that afterId-only
 * fractional ordering cannot express — midpoints never drop below the
 * current minimum). Omit both to append at the end. At most one anchor is
 * meaningful; when both are present `afterId` wins. An anchor that is not a
 * current sibling falls back to append (defensive, mirrors afterId).
 * Parent-page condition: a standalone
 * (is_embedded = 0) node may only move under a parent that renders with
 * document chrome — the applier's guard rejects a class or inline-block
 * target (MoveGuardError).
 * Parent and position are LWW by envelope HLC, like the other node fields. Ordering
 * is a minimal deterministic fractional allocator (sibling midpoint /
 * midpoint-below-first / append) — TreeCrdt remains designed (docs/ux.md
 * "The outliner").
 */
export const objectMovePayload = z
  .object({
    objectId: uuid,
    parentId: uuid.nullable(),
    afterId: uuid.optional(),
    beforeId: uuid.optional(),
  })
  .strict();

// --- classes & properties ----------------------------------------------------

export const classCreatePayload = z
  .object({
    classId: uuid,
    /** The class's title text — classes are nodes; their name IS their
     * content (text-only, like pages). Client helpers may still accept a
     * plain `name` string and wrap it into a single text token. */
    contentAst: z.array(z.unknown()).optional(),
    icon: z.string().max(64).optional(),
    /** Preset token or `#RRGGBB` hex (colors.ts grammar); null = no color. */
    color: colorValueSchema.nullish(),
    description: z.string().max(4096).optional(),
    /**
     * The parentless render role of the class's standalone instances
     * (SCHEMA.md "Node structure"): `"block"` = a
     * parentless member renders in the Block role (block chrome, no document
     * chrome) instead of as a page; absent/null = `"page"`, the default.
     * Presence writes, present-null clears, exactly like `color`. Read by
     * render only — never a property, never write-enforced (the
     * render-contract law, PC1). Extends-aware: a class effectively carries
     * `"block"` when its own flag OR any extends-ancestor's is `"block"`
     * (one-way demote; there is no per-level unflag).
     */
    parentlessRole: z.enum(["page", "block"]).nullish(),
    /**
     * The class's DISPLAY TEMPLATE (SCHEMA.md — the class payload contracts):
     * an optional format string the render surfaces apply to the derived
     * titles of the class's members (e.g. `"@{{citekey}}"` for sources).
     * Tri-state, exactly like `color`: absent = inherit (no write — the
     * re-issued create's COALESCE preserves the stored value); a non-empty
     * string = the template; `""` = an EXPLICIT opt-out (round-trips as the
     * empty string and stops extends-inheritance for the class AND its
     * subclasses); present `null` = clear back to NULL/inherit. Read by
     * render only — never a property, never write-enforced (PC1). The
     * registry column is the only projection (store schema v36) — unlike
     * `parentless_role` the node row is NOT a carrier; display reads go
     * through the store helpers (`getClassDisplayTemplate` /
     * `resolveEffectiveDisplayTemplate`, the extends-aware walk:
     * nearest non-NULL ancestor wins, an ancestor `""` stops the walk).
     */
    displayTemplate: z.string().max(1024).nullish(),
  })
  .strict();

export const classUpdatePayload = z
  .object({
    classId: uuid,
    /** Title-text replacement (text-only content), same contract as
     * class.create. */
    contentAst: z.array(z.unknown()).optional(),
    icon: z.string().max(64).optional(),
    /** Preset token or `#RRGGBB` hex (colors.ts grammar); null clears —
     * the schema now accepts what the catalog always documented. */
    color: colorValueSchema.nullish(),
    description: z.string().max(4096).optional(),
    /** The parentless render role (class.create for the full contract):
     * "block" = standalone instances render in the Block role; absent/null
     * clears to the "page" default (presence writes, present-null clears,
     * the color contract). */
    parentlessRole: z.enum(["page", "block"]).nullish(),
    /** The display template (class.create for the full contract): non-empty
     * string = the template, "" = explicit opt-out (round-trips as '', stops
     * extends-inheritance), absent = no write / inherit, present null clears
     * back to NULL (presence writes, present-null clears, the color
     * contract). */
    displayTemplate: z.string().max(1024).nullish(),
  })
  .strict();

/**
 * Class membership removal (SCHEMA.md "Class properties"): the OR-Set remove
 * complement of the re-issued object.create add carrier. The applier
 * tombstones the `class_member_set` pair (present = 0, HLC-gated add-wins)
 * and recomputes `node.class_ids`; the effective-values read model drops the
 * class's derived defaults automatically and authored values survive.
 */
export const classUnassignPayload = z
  .object({ objectId: uuid, classId: uuid })
  .strict();

/**
 * Class ORDER (display-only): the membership OR-Set projects
 * class_ids sorted by id; user-defined order rides this dedicated op as an
 * LWW-by-arrival array. The effective class_ids = ordered members first,
 * then any unlisted members sorted by id (see recomputeClassIds).
 */
export const classReorderPayload = z
  .object({
    objectId: uuid,
    classIds: z.array(uuid),
  })
  .strict();

export const tagUnassignPayload = z
  .object({ objectId: uuid, tagId: uuid })
  .strict();

export const classSetExtendsPayload = z
  .object({
    classId: uuid,
    /** Designed m2m model: a class may have
     * MULTIPLE parents — diamonds are natural. Replace semantics: the array
     * IS the class's full parent set (an empty array detaches all parents).
     * The store applier keeps the transitive closure in sync and fails loud
     * on cycles, including self-parent and multi-hop cycles. Closure rows
     * carry no order: diamond resolution (own binding → shortest extends-path
     * → earliest-authored HLC) happens at read time in the bindings read
     * model, so the payload needs nothing extra. */
    parentClassIds: z.array(uuid),
  })
  .strict();

/**
 * Class → property-schema binding upsert (SCHEMA.md "Class properties"):
 * a configuration row on `class_property` (active only — the genuinely
 * PER-CLASS mechanic left: the class's soft-unbind). Row-level LWW
 * by envelope HLC; on update, omitted fields KEEP their existing values.
 *
 *:
 * `required` and `defaultValue` RETIRE from the binding. `required` is gone
 * outright (its only render effect — hiding the icon-button's "None" row —
 * was mild enforcement, contradicting the render-contract law: suggestion
 * only, never enforcement). `defaultValue` MOVED to the property schema
 * (propertySchema.create/update) — ONE global default per property, the
 * Logseq shape; a per-class default was configuration creep the class page
 * never needed. The strict schema rejects both keys like any retired key;
 * live logs rewrite in place via scripts/migrate-drop-binding-required.mts
 * (required strip + a defaultValue compensation per affected schema).
 * A binding answers "does THIS class list the property"; a
 * schema answers "what the property is, how it behaves, and what value it
 * starts with everywhere" (class-bound or not).
 *
 *: `sequence` RETIRES too — class properties
 * render as a PURE ALPHABETICAL list everywhere (by property name, at read
 * time), so panel order no longer exists to configure. The strict schema
 * rejects the key outright; live logs rewrite in place via
 * scripts/migrate-drop-binding-sequence.mts (a plain in-place strip — no
 * compensation, alphabetical order is pure derivation). `pinned` (additive
 *) joins WITHOUT reviving order: a binary tier classification
 * (pinned properties render first, alphabetical within each tier) — a
 * stored/configurable ORDER stays retired.
 *
 * `active` (PC4, LOCKSTEP-PENDING): the soft-unbind flag — an
 * inactive binding row stops contributing to the effective-properties read
 * while AUTHORED property values
 * always survive (the row is kept, never deleted). Omitted = keep the stored
 * flag.
 *
 *`pinned` (additive, LOCKSTEP-PENDING): the binary
 * tier flag — a pinned binding's property renders in the FIRST tier of
 * class property lists (alphabetical within the tier, then the unpinned
 * tier, also alphabetical). Omitted = keep the stored flag (patch
 * semantics identical to `active`; row LWW by envelope HLC).
 *
 *`showInNodeRows` (additive, LOCKSTEP-PENDING): the binary
 * node-row preview flag — a flagged binding's property value renders in
 * the node's ROW (the outliner line/chrome preview), not only in the
 * properties panel. Absent = false (the default): no node-row preview.
 * Omitted = keep the stored flag (patch semantics identical to `active`
 * and `pinned`; row LWW by envelope HLC).
 */
export const classPropertySetPayload = z
  .object({
    classId: uuid,
    propertySchemaId: uuid,
    active: z.boolean().optional(),
    pinned: z.boolean().optional(),
    showInNodeRows: z.boolean().optional(),
  })
  .strict();

/**
 * Binding removal: deletes the `class_property` row. No tombstone — a config
 * row, last write wins; the derived defaults read model simply stops deriving
 * the schema's default for the class's nodes (authored property values are
 * unaffected and survive, per SCHEMA.md).
 */
export const classPropertyUnsetPayload = z
  .object({
    classId: uuid,
    propertySchemaId: uuid,
  })
  .strict();

/**
 * A select/multi_select option record (PG16, additive):
 * `{ id, label }` plus an OPTIONAL color — a preset
 * token or a custom `#RRGGBB` hex; absent/null = no color (the token
 * palette renders the pill like any uncolored one). Additive JSON inside
 * the existing options array — no op-shape change.
 *
 * `icon` (additive): an OPTIONAL MDI icon name (camelCase @mdi/js
 * convention, max 64 chars — the same string shape as node/class icons);
 * absent/null = no icon. The option record itself intentionally stays
 * NON-strict: older parsers strip unknown keys instead of rejecting
 * the envelope, so icon-carrying options sync through old clients (their
 * stores drop the icon; wipe → replay restores it).
 */
export const propertySchemaOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  color: colorValueSchema.nullish(),
  icon: z.string().max(64).nullish(),
});

export const propertySchemaCreatePayload = z
  .object({
    propertySchemaId: uuid,
    name: z.string().min(1).max(256),
    type: z.enum([
      "text",
      "number",
      "boolean",
      /**
       * The unified date property type: the retired`date` and
       * `date_range` types rewrite to `datetime` in live logs
       * (scripts/migrate-unified-datetime.mts, Path B); strict schemas reject
       * the retired values outright. A value is a point `{nodeId, time?}` or
       * a range `{start: slot|null, end: slot|null}` (slot = `{nodeId, time?}`)
       * anchored to the year/month/day node chain — see SCHEMA.md "Datetime".
       */
      "datetime",
      /**
       * RETIRED: the dedicated`url` property type is gone — the
       * seeded `url` property (…0000-000000000024) survives by name/uuid as a
       * `text`-typed schema and legacy url values render inline as plain text
       * (bare URLs linkify through the markdownLinks grammar, the only
       * affordance). Strict schemas reject the retired value outright; live
       * logs rewrite in place via scripts/migrate-url-type-to-text.mts
       * (Path A). `email` is untouched.
       */
      "email",
      "select",
      "multi_select",
      "object",
      "image",
      /**
       * M38: an asset reference — a node-typed value ({ nodeId }) whose
       * target MUST carry the asset class; the filter is IMPLICIT in the
       * type (an explicit targetClassFilter is redundant and dropped on
       * retype migrations). The attachments property (…0011) is the first
       * asset-typed schema (retyped from object). See SCHEMA.md
       * "Node-backed text properties".
       */
      "asset",
    ]),
    multi: z.boolean().default(false),
    /**
     * The schema's icon (the property-definition surfaces
     * batch): an OPTIONAL MDI icon name (camelCase @mdi/js convention, max 64
     * chars — the same string shape as node/class/option icons); absent/null =
     * no icon.
     */
    icon: z.string().max(64).nullable().optional(),
    /**
     * The SOLE locality authority: absent/null =
     * GLOBAL (any node may carry the property); a non-empty UUID list = LOCAL
     * to those classes AND their extends-ancestors (eligibility walks
     * class_hierarchy the same way binding resolution does). The EMPTY array
     * is rejected — exactly one spelling of "global". This field RETIRES the
     * display-only `scope: "global"|"class"|"object"` enum (rejected outright
     * like any retired key; live logs rewrite in place via
     * scripts/migrate-property-scope.mts). Bindings (`class_property` rows)
     * carry ZERO availability semantics — scope says who MAY carry the
     * property; a binding says what a class DOES WITH it.
     */
    scopeClassIds: z.array(uuid).min(1).nullable().optional(),
    options: z.array(propertySchemaOptionSchema).optional(),
    /** Node-typed (m2o/m2m) schemas constrain their targets to these classes. */
    targetClassFilter: z.array(uuid).optional(),
    /** Datetime schemas: the finest granularity a value may claim (SCHEMA.md "Datetime";
     * default "day" at the read model when absent). */
    datePrecision: z.enum(["year", "month", "day"]).optional(),
    /** Datetime and node-typed (object/asset) schemas: values may carry date
     * qualifiers (metadata startDate/endDate — the panel renders a small
     * range control per chip). */
    dateQualified: z.boolean().optional(),
    /**
     * Number schemas: DISPLAY formatting only (SCHEMA.md "Number formats") —
     * values stay exact in the log; these shape how a client renders them.
     * `numberPad`: zero-pad the integer part to N digits ("0001"); absent/null
     * = off. `numberDecimals`: digits after the point (0–10); absent/null =
     * as stored. `numberRounding`: how a decimals cut rounds — "round" (half
     * away from zero, the default when only decimals is set), "floor", "ceil",
     * "truncate"; meaningless without numberDecimals.
     */
    numberPad: z.number().int().min(1).max(20).nullable().optional(),
    numberDecimals: z.number().int().min(0).max(10).nullable().optional(),
    numberRounding: z.enum(["round", "floor", "ceil", "truncate"]).nullable().optional(),
    /**
     * The property's DEFAULT VALUE (moved from the
     * class binding to the schema, the Logseq shape): ONE global default per
     * property, not per class. Typed per the schema type (PC2, validated at
     * apply — node-typed schemas (datetime/object/asset) accept only JSON
     * null, "a default that links a node is meaningless"). Absent = no
     * default. Editing a default in the UI writes an authored property.set
     * on the node, which from then on shadows the default (the derived-read
     * law is unchanged).
     */
    defaultValue: z.unknown().nullable().optional(),
    /**
     * (supersedes the binding-level field: the position is a PROPERTY-level characteristic, like name
     * and options; bindings come and go, schemas are the surface): where a
     * select/multi_select (or boolean) value renders on a block row —
     * "panel" (absent/null) keeps the value in the properties section only;
     * "bullet" renders it as an icon button next to the block bullet;
     * "inline" renders it before the block content (the icon_visibility /
     * Logseq-DB"UI position" port);"pill" renders it as a
     * pill in a dedicated pills row UNDER the block — rendered even when
     * the value is empty, the pill itself the add/edit affordance. A
     * render contract only — never read by queries or appliers beyond
     * persistence.
     */
    display: z.enum(["panel", "bullet", "inline", "pill"]).nullable().optional(),
    /**
     *: the render
     * contracts are PROPERTY-level — a property is hidden-when-empty
     * everywhere it appears, whatever class binds it (or none). (`required`
     * was the deliberate binding-level exception until retired it outright — the strict binding schema rejects it
     * like any retired key.) Keep/clear contract like the number formats:
     * absent keeps, null clears.
     * Clients: hideWhenEmpty hides the row unless a value or derived default
     * exists. `readonly` left the payloads entirely under it was never user configuration (no seed ever carried
     * it), so clients DERIVE readonly-ness from the system property list
     * (`isReadonlyProperty`, packages/domain) instead of storing it; the
     * strict schemas reject the retired key outright and live logs rewrite
     * via scripts/migrate-drop-schema-readonly.mts. Derived readonly-ness
     * dims/disables the editors exactly like the old flag — never blocks a
     * write (PC1).
     */
    hideWhenEmpty: z.boolean().nullable().optional(),
  })
  .strict();

export const validationRulesSchema = z
  .object({
    /** Number schemas only: the inclusive lower/upper bounds. */
    min: z.number().optional(),
    max: z.number().optional(),
    /** text/email schemas only: an authored regex. */
    pattern: z.string().optional(),
  })
  .strict()
  .refine((rules) => rules.min === undefined || rules.max === undefined || rules.min <= rules.max, {
    message: "validationRules: min must be <= max when both are present",
  });

export const propertySchemaUpdatePayload = z
  .object({
    propertySchemaId: uuid,
    name: z.string().min(1).max(256).optional(),
    icon: z.string().max(64).nullable().optional(),
    /**
     * The locality authority (create-side doc above) — keep/clear contract:
     * absent keeps the stored list, null clears back to global. The EMPTY
     * array is rejected exactly like at create.
     */
    scopeClassIds: z.array(uuid).min(1).nullable().optional(),
    /** Node-typed (m2o/m2m) target classes; absent keeps, null clears the
     *  filter (an empty array means "no filter"). */
    targetClassFilter: z.array(uuid).nullable().optional(),
    /** Values single/multiple; absent keeps, null clears back to single. */
    multi: z.boolean().nullable().optional(),
    /**
     * Value validation rules (v1 parity): absent keeps the
     * stored rules, null clears them. Applicability is enforced at APPLY time
     * against the schema's stored type — min/max only on `number` schemas,
     * pattern only on `text`/`url`/`email`; min <= max is a parse-time rule.
     * Values are validated against the stored rules at property.set
     * (integrity, fail loud, SCHEMA.md "Properties").
     */
    validationRules: validationRulesSchema.nullable().optional(),
    options: z.array(propertySchemaOptionSchema).optional(),
    /** Patchable so the Class View bindings editor can retune datetime behavior
     * after creation (same optional-fields contract as name/options). */
    datePrecision: z.enum(["year", "month", "day"]).optional(),
    dateQualified: z.boolean().optional(),
    /** Number display formatting; absent keeps the stored value, null clears
     * it (the same keep-vs-clear contract as class.property.set flags). */
    numberPad: z.number().int().min(1).max(20).nullable().optional(),
    numberDecimals: z.number().int().min(0).max(10).nullable().optional(),
    numberRounding: z.enum(["round", "floor", "ceil", "truncate"]).nullable().optional(),
    /** The default value (create-side doc above): absent keeps the stored
     *  value, present-null clears it (the same keep/clear contract as the
     *  number formats). Applicability + PC2 type-check run at apply time
     *  against the schema's STORED type, exactly like validationRules. */
    defaultValue: z.unknown().nullable().optional(),
    /**
     * The value-display position (create-side doc above). Update-side
     * keep/clear contract like the number formats: absent keeps the stored
     * value, null clears back to the "panel" default.
     */
    display: z.enum(["panel", "bullet", "inline", "pill"]).nullable().optional(),
    /** The render contract (create-side doc above) — same absent-keeps /
     * null-clears contract. (`readonly` retired outright —
     *  derived from the system list instead; the strict schema rejects it.) */
    hideWhenEmpty: z.boolean().nullable().optional(),
  })
  .strict();

export const propertySchemaDeletePayload = z
  .object({ propertySchemaId: uuid })
  .strict();

/**
 * Authored property write (SCHEMA.md "Node-backed text properties" / PG5
 * element identity):
 *
 *  - SINGLE-VALUE slots stay LWW at the element: the slot has exactly one
 *    element whose id is derived deterministically (`node:schema:idx` — the
 *    pre-PG5 id generation, unchanged), so payloads omit `elementId`.
 *  - MULTI-VALUE slots are an OR-Set of elements (PG5, LOCKSTEP-PENDING):
 *    each ADD carries a writer-minted `elementId` (UUIDv7 — identity law), the
 *    property_value row id IS the element id, and removal addresses the
 *    element (property.unset {elementId}). Adds never conflict: concurrent
 *    adds at the same `idx` coexist, ordered by (idx, element id). A remove
 *    tombstones the element (add-wins: a re-issued add whose HLC is not
 *    strictly older than the tombstone revives it). `idx` is a per-element
 *    order hint (writers allocate; gaps never heal — PB4 tolerance stands).
 *  - A payload WITHOUT `elementId` is the legacy positional carrier
 *    (pre-PG5 clients): it addresses the deterministic positional element of
 *    its idx — replayed stored logs and old clients keep applying unchanged.
 *
 * `metadata` carries per-value qualifiers: for dateQualified schemas the
 * reserved keys `startDate`/`endDate` are date-node refs
 * `{ "nodeId": <chain node> }` (PC6 — legacy ISO strings read lenient
 * and normalize to day-node refs on write); any other keys ride as authored.
 */
export const propertySetPayload = z
  .object({
    objectId: uuid,
    propertySchemaId: uuid,
    value: z.unknown(),
    /** PG5 element id — the OR-Set add carrier for multi-value slots. */
    elementId: uuid.optional(),
    idx: z.number().int().nonnegative().default(0),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();

export const propertyUnsetPayload = z
  .object({
    objectId: uuid,
    propertySchemaId: uuid,
    /** PG5 element id — OR-Set remove of that element (add-wins tombstone).
     *  Absent = legacy positional remove of the slot's deterministic
     *  positional element at `idx`. */
    elementId: uuid.optional(),
    idx: z.number().int().nonnegative().default(0),
  })
  .strict();

/**
 * Node-level property ASSIGNMENT (the v1
 * `node_property` table lineage: the (node, property) pair row exists first,
 * values land later). `property.assign` declares "this node carries this
 * property" WITHOUT authoring a value: the effective read synthesizes an
 * empty panel row and the row's own editor authors the first value via an
 * ordinary `property.set` whenever the user fills it.
 *
 * A presence row per (objectId, propertySchemaId), LWW by the envelope's full
 * (hlc, actor) tuple (the `class_property` row precedent); `property.unassign`
 * deletes the row (the `class.property.unset` plain-DELETE precedent).
 * Assignment carries ZERO availability semantics — `scopeClassIds` stays the
 * sole locality authority, so the applier enforces the same R3 eligibility
 * check as `property.set` (a scoped schema rejects an ineligible node, fail
 * loud). `property.set`/`property.unset` stay legal without an assignment;
 * `property.unassign` removes the declaration only — authored values survive
 * (enforcement is never retroactive).
 */
export const propertyAssignPayload = z
  .object({
    objectId: uuid,
    propertySchemaId: uuid,
  })
  .strict();

export const propertyUnassignPayload = z
  .object({
    objectId: uuid,
    propertySchemaId: uuid,
  })
  .strict();

/**
 * CLEAR every authored value of one property on a node while KEEPING the
 * declaration (the `property.assign` companion):
 * the assignment row survives and the effective read renders the
 * assigned-empty row again; with a bound default the default resurfaces
 * (the same read rule a single `property.unset` follows). The clear is
 * addressed at (objectId, propertySchemaId) — ALL values, every idx and
 * every PG5 element.
 *
 * Causality mirrors the per-value removes: for each live row the applier
 * upserts BOTH tombstone families at the empty's (hlc, actor) — the PG5
 * element tombstone (element-addressed adds stay dead) and the legacy slot
 * tombstone (positional adds stay dead) — and deletes the live row when the
 * empty is strictly newer (a concurrent newer set survives). Add-wins on
 * exact HLC ties, exactly like `property.unset`. Orphaned exclusive text
 * carriers ride the unset's trash contract.
 */
export const propertyEmptyPayload = z
  .object({
    objectId: uuid,
    propertySchemaId: uuid,
  })
  .strict();

// --- associations ------------------------------------------------------------
// First-class relation entities were deleted:
// associations are node-typed property values (m2o/m2m) or typed-link word
// marks riding in contentAst — both project into the derived edge index. There
// is deliberately NO relation.* op type, and no seeded relation vocabulary
// (design law: predictions become defaults/conventions, never protocol).

export const assetAttachPayload = z
  .object({
    objectId: uuid,
    assetId: uuid,
    hash: z.string().length(64),
    mimeType: z.string().min(1),
    size: z.number().int().nonnegative(),
    originalName: z.string().min(1).max(1024),
  })
  .strict();

export const assetDetachPayload = z
  .object({ objectId: uuid, assetId: uuid })
  .strict();

// --- collections -------------------------------------------------------------
// Reconciliation (SCHEMA.md owed work, decided): collections ARE
// nodes — created via object.create with the `collection` class. There
// are deliberately NO collection.create/update/delete ops (that would be a
// parallel write path to the node model). Only membership carries dedicated
// ops; everything else is object.* + class assignments.

export const collectionMemberAddPayload = z
  .object({ collectionId: uuid, objectId: uuid })
  .strict();

export const collectionMemberRemovePayload = z
  .object({ collectionId: uuid, objectId: uuid })
  .strict();

// --- workspace ----------------------------------------------------------------

/**
 * Per-workspace feature toggles (the Features settings tab): the
 * synced semantic state behind each toggle. `feature` is fixed protocol
 * vocabulary (the WORKSPACE_FEATURES set below — feature ids, not UUIDs;
 * these name protocol-level switches, not nodes). The five family entries
 * ARE the core class families: tasks=task,
 * events=event, meetings=meeting, sources=source, persons=person — each a
 * seeded system-class family with built-in product logic; the
 * extends-children ride the base class (disabling events archives meetings
 * and birthdays with it — see @notees/domain features.ts). The `journal`
 * entry gates the journal SURFACES (the journal
 * nav view, Today-page management/auto-creation), NOT the date classes —
 * year/month/day stay always-on structural seeds (F1 intact: the toggle
 * manages views, not classes). LWW by envelope HLC on (workspaceId,
 * feature): a later toggle always wins whatever the arrival order. The
 * derived `workspace_feature` table stores the winning row; an ABSENT row
 * means enabled (all features default ON — the empty-table default, F2),
 * so pre-toggle workspaces need no migration. Applying a family toggle
 * derives the membership-preserving archival of the family's classes
 * (class registry `active` + the class node's `is_active` flip;
 * `class_member_set` rows are NEVER touched — instances keep their
 * class_ids and stay in the graph; toggle-off is hide-surfaces-keep-data,
 * F3). Class-node delete routing (the retired
 * class.delete op's F4 rule, moved into the object.delete applier):
 * `object.delete` on a LOCKED system class (year, month, day, table,
 * asset, query, code, template, comment) FAILS LOUD (write-time guard,
 * never applied); on a family BASE class it is ROUTED to the toggle —
 * applied as `workspace.feature.set {feature, enabled: false}`,
 * archiving the whole extends family (membership rides); on any OTHER
 * non-locked system class it is RE-WIRED to archival (`active = false`),
 * NOT trash — reversible from the gallery; on a user class it stays a
 * plain trash row (soft delete, restorable; membership rides). See
 * SCHEMA.md "Workspace features".
 */
export const WORKSPACE_FEATURES = [
  "tasks",
  "events",
  "meetings",
  "sources",
  "persons",
  "journal",
  /**
   * The read-it-later capture surface (the Firefox connector's "Read later"
   * mode + POST /api/capture/web-page gating): a SURFACE toggle like
   * `journal`, not a class family — no classes derive from it, disabling it
   * archives nothing. The capture endpoint answers 403 feature_disabled
   * when the winning row is disabled.
   */
  "readItLater",
] as const;
export type WorkspaceFeature = (typeof WORKSPACE_FEATURES)[number];
export const workspaceFeatureSchema = z.enum(WORKSPACE_FEATURES);

export const workspaceFeatureSetPayload = z
  .object({
    feature: workspaceFeatureSchema,
    enabled: z.boolean(),
    // Optional per-feature configuration blob (the Sources library's
    // citekey pattern, etc.). Record-shaped, feature-scoped vocabulary —
    // the protocol pins only "a JSON object". LWW with the rest of the
    // row: a payload WITHOUT settings stores NULL and reads back
    // undefined (absent is distinguishable from {}).
    settings: z.record(z.unknown()).optional(),
  })
  .strict();

/**
 * `workspace.key.rotate { newEpoch, reason }` — the KEY-FREE rotation marker.
 * Actual epoch-key wraps travel ONLY through the authenticated member key
 * routes (`GET /api/workspaces/:id/keys`, `POST …/keys/rotate`), never inside
 * the shared log (a removed member holding K_n must never unwrap K_{n+1}).
 * Appliers advance the workspace's active epoch monotonically (stale/replayed
 * markers are no-ops); clients seeing a newer epoch fetch their new wrap and
 * seal subsequent writes under it.
 */
export const workspaceKeyRotatePayload = z
  .object({
    newEpoch: z.number().int().min(1).max(1_000_000),
    reason: z.enum(["manual", "member_removed", "compromise"]),
  })
  .strict();

/** Public routing id of a subtree capability key: `b64u(SHA-256(key))[0..32]`. */
export const SUBTREE_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{32}$/;

/**
 * `workspace.capability.set { keyId, rootNodeId, role }` — the sealed subtree
 * capability binding (envelope v4). `rootNodeId` seals inside `$e`, so the
 * relay sees only the opaque `keyId`. Receiving keyed clients project the
 * binding LWW by `(hlc, actor)` and enforce that every envelope sealed under
 * `keyId` (an `"edit"` binding only) touches exclusively `rootNodeId`'s
 * descendant closure. `"revoked"` kills the binding on every replica.
 */
export const workspaceCapabilitySetPayload = z
  .object({
    keyId: z.string().regex(SUBTREE_KEY_ID_PATTERN),
    rootNodeId: z.string().uuid(),
    role: z.enum(["read", "edit", "revoked"]),
  })
  .strict();

// --- external refs ------------------------------------------------------------

/**
 * External-id mappings for importer/sync plugins (owner requirement
 * the plugin mapping substrate): a durable, per-workspace,
 * log-carried `externalId -> nodeId` map so re-runs of an importer or a
 * provider sync UPDATE the mapped node instead of duplicating it — a Google
 * Calendar event UID, a Readwise highlight id, a read-it-later entry id
 * resolving to the notees node uuid. The durable home is the OPERATION LOG
 * (not a device table — derived SQLite DBs are wipe-rebuildable; not server
 * prefs — mappings are per-workspace, plugin-owned).
 *
 * `ref` is the caller-namespaced key `<provider>:<kind>:<externalId>`
 * (e.g. `gcal:event:abc123@google.com`, `readwise:highlight:12345`); the
 * protocol does NOT parse the namespace — it is opaque — but the length is
 * capped and empty/oversize refs fail loud. One mapping per ref: LWW by
 * envelope (hlc, actor) on the ref key, so a re-set MOVES the mapping to a
 * different node and a racing pair converges on the higher (hlc, actor).
 * A node may carry MANY refs (the same event synced from Google AND Outlook
 * lands two refs on one node); the reverse read (`externalRefsOf`) scans the
 * derived table.
 *
 * The derived state is one live row per ref plus a delete tombstone
 * (the property_value_tombstone precedent): a delete of an unmapped ref
 * still records its causality, so a stale set delivered AFTER the winning
 * delete is dropped on every replica and wipe -> replay stays convergent
 * under any delivery order. The rows carry no referential integrity (the
 * property_value precedent — a mapping may name a node another device has
 * not synced yet); a node's HARD delete purges its live rows (the
 * subtreeIds pattern in the object.delete applier), soft-trash keeps them.
 * See SCHEMA.md "External-id mappings".
 */
export const EXTERNAL_REF_MAX_LENGTH = 512;

export const externalRefKeySchema = z.string().min(1).max(EXTERNAL_REF_MAX_LENGTH);

export const externalRefSetPayload = z
  .object({
    /** The caller-namespaced external key (opaque to the protocol). */
    ref: externalRefKeySchema,
    /** The mapped node — created elsewhere; no FK, no existence check. */
    nodeId: uuid,
  })
  .strict();

export const externalRefDeletePayload = z
  .object({
    ref: externalRefKeySchema,
  })
  .strict();

// --- card review (SRS) --------------------------------------------------------

/**
 * Memorization-card review record (the SRS substrate): one op per graded
 * review, carrying the full SRS state transition (stateBefore/stateAfter)
 * so every replica applies the same scheduling outcome without depending
 * on a local algorithm implementation. `due` is a YYYY-MM-DD calendar
 * day, null = unseen; ease/difficulty/stability stay null until the
 * chosen algorithm initializes them (sm2 ease factor / fsrs difficulty
 * and stability in days). Reviews are history-only records per card —
 * the store applier appends every review HLC-ordered (append-only, NO LWW
 * gate, NO superseded path) and reads the latest review's stateAfter as the
 * card's derived SRS state. grade is the four-button scale; algorithm names
 * which scheduler produced the states; sessionId groups the reviews of
 * one study session (uuid, no referential integrity).
 */
export const cardSrsStateSchema = z
  .object({
    due: z.string().nullable(),
    reps: z.number(),
    interval: z.number(),
    ease: z.number().nullable(),
    difficulty: z.number().nullable(),
    stability: z.number().nullable(),
  })
  .strict();

export const cardReviewPayload = z
  .object({
    cardId: uuid,
    grade: z.enum(["again", "hard", "good", "easy"]),
    algorithm: z.enum(["sm2", "fsrs"]),
    stateBefore: cardSrsStateSchema,
    stateAfter: cardSrsStateSchema,
    reviewedAt: z.string(),
    sessionId: uuid,
  })
  .strict();

// --- registry ----------------------------------------------------------------

export const OP_PAYLOAD_SCHEMAS = {
  "object.create": objectCreatePayload,
  "object.update": objectUpdatePayload,
  "object.text.merge": objectTextMergePayload,
  "object.delete": objectDeletePayload,
  "object.restore": objectRestorePayload,
  "object.move": objectMovePayload,
  "trash.empty": trashEmptyPayload,
  "class.create": classCreatePayload,
  "class.update": classUpdatePayload,
  "class.unassign": classUnassignPayload,
  "class.reorder": classReorderPayload,
  "tag.unassign": tagUnassignPayload,
  "class.setExtends": classSetExtendsPayload,
  "class.property.set": classPropertySetPayload,
  "class.property.unset": classPropertyUnsetPayload,
  "propertySchema.create": propertySchemaCreatePayload,
  "propertySchema.update": propertySchemaUpdatePayload,
  "propertySchema.delete": propertySchemaDeletePayload,
  "property.set": propertySetPayload,
  "property.unset": propertyUnsetPayload,
  "property.assign": propertyAssignPayload,
  "property.unassign": propertyUnassignPayload,
  "property.empty": propertyEmptyPayload,
  "asset.attach": assetAttachPayload,
  "asset.detach": assetDetachPayload,
  "collection.member.add": collectionMemberAddPayload,
  "collection.member.remove": collectionMemberRemovePayload,
  "workspace.feature.set": workspaceFeatureSetPayload,
  "workspace.key.rotate": workspaceKeyRotatePayload,
  "workspace.capability.set": workspaceCapabilitySetPayload,
  "external_ref.set": externalRefSetPayload,
  "external_ref.delete": externalRefDeletePayload,
  "card.review": cardReviewPayload,
} as const;

export type TextElementId = z.infer<typeof textElementIdSchema>;
export type TextAtom = z.infer<typeof textSpliceAtomSchema>;
export type TextEdit = z.infer<typeof textEditSchema>;
export type TextSplice = z.infer<typeof textSpliceSchema>;

export type OpType = keyof typeof OP_PAYLOAD_SCHEMAS;
export const KNOWN_OP_TYPES = Object.keys(OP_PAYLOAD_SCHEMAS) as OpType[];

export type OpPayload<T extends OpType> = z.infer<(typeof OP_PAYLOAD_SCHEMAS)[T]>;

export function payloadSchemaFor(opType: string): z.ZodTypeAny | undefined {
  return (OP_PAYLOAD_SCHEMAS as Record<string, z.ZodTypeAny>)[opType];
}
