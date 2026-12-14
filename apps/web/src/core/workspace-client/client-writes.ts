/**
 * The write API domain: the optimistic local-apply + outbox-push object,
 * class, tag, and property-schema operations. Every write builds a protocol
 * envelope (the context's buildEnvelope), applies through the single local
 * enqueue seam, and kicks a best-effort push; composed gestures
 * (mergeNodes, promotePropertyCarrier) journal as one undo batch. Standalone
 * domain — takes the shared ClientContext plus the reads and reads-props
 * domains, no inheritance.
 */

import { uuidv7 } from "uuidv7";
import {
  assertMergePlanCurrent,
  mergePlanFingerprint,
  planMerge,
  type MergePlanSummary,
} from "@notees/store";

/** The dry-run merge preview: the summary plus its stale-state fingerprint. */
export interface MergePlanPreview {
  summary: MergePlanSummary;
  fingerprint: string;
}
import { SYSTEM_PROPERTY_UUIDS, validateDisplayTemplate } from "@notees/domain";
import type { ContentAst, OpPayload } from "@notees/protocol";

import { UUID_LIKE } from "./types.js";
import type {
  ClientWriteOp,
  CreateObjectInput,
  CreatePropertySchemaInput,
  DeleteObjectOptions,
  MoveBoardCardInput,
  MoveBoardCardResult,
  SetClassPropertyInput,
  UpdateObjectInput,
  UpdatePropertySchemaInput,
} from "./types.js";
import type { ClientContext } from "./client-context.js";
import { WorkspaceClientReads } from "./client-reads.js";
import { WorkspaceClientReadsProps } from "./client-reads-props.js";
import {
  assertWritableRank,
  compareBoardCards,
  finiteRankOf,
  midpointRank,
  rebalancedRanks,
  BOARD_RANK_STEP,
  type BoardCardSortKey,
} from "../../features/collection/boardRank.js";

/**
 * The system schemas' wire keys by schema id — the reverse of
 * SYSTEM_PROPERTY_UUIDS. The dual-key eligibility rule (below) validates
 * "{{citekey}}" against the schema whose DISPLAY name is "Citekey": the
 * seeds author property_schema rows with display names, while the shipped
 * templates name wire keys.
 */
const SYSTEM_WIRE_KEY_BY_SCHEMA_ID = new Map<string, string>(
  Object.entries(SYSTEM_PROPERTY_UUIDS).map(([key, id]) => [id, key]),
);

export class WorkspaceClientWrites {
  constructor(
    private readonly ctx: ClientContext,
    private readonly reads: WorkspaceClientReads,
    private readonly props: WorkspaceClientReadsProps,
  ) {}

  // --- write API (optimistic local apply + outbox push) -----------------------

  /** Create an object; returns its id. Applied locally, push kicked off. */
  async createObject(partial: CreateObjectInput): Promise<string> {
    const id = partial.id ?? uuidv7();
    const payload: Record<string, unknown> = { objectId: id };
    if (partial.isEmbedded !== undefined) payload.isEmbedded = partial.isEmbedded;
    if (partial.classIds !== undefined) payload.classIds = partial.classIds;
    if (partial.tagIds !== undefined) payload.tagIds = partial.tagIds;
    // Title-is-content: the protocol has no object `name`. The `name`
    // convenience becomes the node's initial text content (a single text
    // token), so callers can keep naming pages at creation.
    const initialText = partial.name !== undefined && partial.contentAst === undefined
      ? [{ type: "text", text: partial.name }]
      : undefined;
    if (initialText !== undefined) payload.contentAst = initialText;
    if (partial.contentAst !== undefined) payload.contentAst = partial.contentAst;
    if (partial.parentId !== undefined) payload.parentId = partial.parentId;
    if (partial.afterId !== undefined) payload.afterId = partial.afterId;
    if (partial.beforeId !== undefined) payload.beforeId = partial.beforeId;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("object.create", payload, [id]));
    return id;
  }

  /**
   * The generic batch-write primitive behind every multi-op gesture (the
   * multi-line paste, clone/template replay, bulk selection ops, drag
   * stacks, imports): the composed ops apply inside ONE undo-journal batch
   * — one undo restores the whole gesture, labeled `opts.verb` ("Undo
   * paste") — and, on the worker client, ride ONE RPC. Ops apply in order;
   * placement anchors may reference ids created earlier in the same batch
   * (caller-assigned ids, parents before children — the synchronous
   * in-order apply resolves every anchor before it is read). Returns the
   * created node id per op (`undefined` for non-creates), in op order.
   */
  async applyOps(
    ops: ClientWriteOp[],
    opts: { verb?: string } = {},
  ): Promise<Array<string | undefined>> {
    const created: Array<string | undefined> = [];
    await this.ctx.undoJournal.batchAsync(async () => {
      for (const op of ops) {
        switch (op.kind) {
          case "create":
            created.push(await this.createObject(op.input));
            break;
          case "update":
            await this.updateObject(op.id, op.fields);
            created.push(undefined);
            break;
          case "move":
            await this.moveObject(op.id, op.parentId, op.afterId, op.beforeId);
            created.push(undefined);
            break;
          case "delete":
            await this.deleteObject(op.id, op.opts);
            created.push(undefined);
            break;
          case "restore":
            await this.restoreObject(op.id);
            created.push(undefined);
            break;
          case "setArchived":
            await this.setArchived(op.id, op.active);
            created.push(undefined);
            break;
          case "setProperty":
            await this.setProperty(
              op.objectId,
              op.propertySchemaId,
              op.value,
              op.idx,
              op.metadata,
              op.elementId,
            );
            created.push(undefined);
            break;
          case "setExternalRef":
            this.ctx.enqueueLocal(
              this.ctx.buildEnvelope("external_ref.set", { ref: op.ref, nodeId: op.nodeId }, [
                op.nodeId,
              ]),
            );
            created.push(undefined);
            break;
          case "attachAsset":
            // The same envelope ClientServer.attachAsset enqueues — built
            // here so the gesture rides the batch (local-first: the derived
            // node_asset row exists immediately, the outbox pushes after).
            this.ctx.enqueueLocal(
              this.ctx.buildEnvelope(
                "asset.attach",
                {
                  objectId: op.nodeId,
                  assetId: op.asset.assetId,
                  hash: op.asset.hash,
                  mimeType: op.asset.mimeType,
                  size: op.asset.size,
                  originalName: op.asset.originalName,
                },
                [op.nodeId, op.asset.assetId],
              ),
            );
            created.push(undefined);
            break;
          case "unsetProperty":
            await this.unsetProperty(op.objectId, op.propertySchemaId, op.idx);
            created.push(undefined);
            break;
          case "assignProperty":
            await this.assignProperty(op.objectId, op.propertySchemaId);
            created.push(undefined);
            break;
          case "unassignProperty":
            await this.unassignProperty(op.objectId, op.propertySchemaId);
            created.push(undefined);
            break;
          case "emptyProperty":
            await this.emptyProperty(op.objectId, op.propertySchemaId);
            created.push(undefined);
            break;
          case "assignClass":
            await this.assignClass(op.id, op.classId);
            created.push(undefined);
            break;
          case "unassignClass":
            await this.unassignClass(op.id, op.classId);
            created.push(undefined);
            break;
          case "assignTag":
            await this.assignTag(op.id, op.tagId);
            created.push(undefined);
            break;
          case "unassignTag":
            await this.unassignTag(op.id, op.tagId);
            created.push(undefined);
            break;
        }
      }
    }, opts.verb);
    return created;
  }

  /** Update object fields (object.update; at least one field required). */
  async updateObject(id: string, fields: UpdateObjectInput): Promise<void> {
    const payload: Record<string, unknown> = { objectId: id };
    if (fields.isEmbedded !== undefined) payload.isEmbedded = fields.isEmbedded;
    if (fields.contentAst !== undefined) payload.contentAst = fields.contentAst;
    if (fields.icon !== undefined) payload.icon = fields.icon;
    if (fields.color !== undefined) payload.color = fields.color;
    if (fields.coverAssetId !== undefined) payload.coverAssetId = fields.coverAssetId;
    if (fields.bannerAssetId !== undefined) payload.bannerAssetId = fields.bannerAssetId;
    if (fields.aliasedNodeId !== undefined) payload.aliasedNodeId = fields.aliasedNodeId;
    if (fields.description !== undefined) payload.description = fields.description;
    if (fields.listStyle !== undefined) payload.listStyle = fields.listStyle;
    if (fields.active !== undefined) payload.active = fields.active;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("object.update", payload, [id]));
  }

  /**
   * Archive / unarchive a node (object.update {active} — the classes-gallery
   * batch): false archives (reversible; the node leaves every default read
   * with no trash row), true unarchives. The store refuses the archival
   * direction for locked system classes and family bases (fail loud).
   */
  async setArchived(id: string, active: boolean): Promise<void> {
    await this.updateObject(id, { active });
  }

  /**
   * Add a node to a collection (collection.member.add — the OR-Set add-wins
   * seam; a redundant re-add converges to "member", never duplicates). The
   * undo journal already inverts it as collection.member.remove (the
   * membership-capture contract). No client-side membership pre-read: the
   * applier's upsert comparator makes the re-add idempotent.
   */
  addCollectionMember(collectionId: string, objectId: string): void {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope(
        "collection.member.add",
        { collectionId, objectId },
        [collectionId, objectId],
      ),
    );
  }

  /**
   * The classed-create gesture (source-library slice 3 task 6, generalized
   * every class's quick-create flushes through it): when the
   * picked class is ARCHIVED (the class-visibility flag), the un-archive
   * (object.update {active: true}) rides the SAME undo-journal batch as the
   * object.create AND every staged property write — ONE undo restores the
   * archived bit, removes the created node, and drops its properties.
   * Returns the new node id.
   *
   * Ordering semantics (documented, review round 1; property writes joined
   * the batch):
   *  - The un-archive COMMITS EVEN IF THE CREATE THROWS — the batch's flush
   *    runs in the finally, so both applied ops land as one journal entry
   *    regardless; the un-archive is an idempotent, undoable object.update
   *    (one undo re-archives the class and trashes the created node
   *    together). A failed create therefore leaves the class un-archived —
   *    deliberate: the user asked for a node of that class, and the
   *    visibility flag is a reversible preference, never half-created data.
   *  - The staged property writes (`input.properties`, already-expanded
   *    concrete values — the caller resolves date chains and the like
   *    BEFORE the gesture, since those ops are NOT part of this batch) land
   *    inside the batch after the create, in order. A property-write
   *    failure still commits the create (same finally semantics) — a titled
   *    but property-less node is honest log state, no half-op. The CAS
   *    upload (when present) runs BEFORE the create for the same reason
   *    (a failed upload means no node at all).
   */
  async beginClassedCreate(input: {
    classId: string;
    title: string;
    unarchive: boolean;
    /** The staged property writes, concrete and pre-resolved. */
    properties?: Array<{ propertySchemaId: string; value: unknown; idx?: number }>;
  }): Promise<string> {
    let id = "";
    await this.ctx.undoJournal.batchAsync(async () => {
      if (input.unarchive) {
        await this.setArchived(input.classId, true);
      }
      id = await this.createObject({
        isEmbedded: false,
        name: input.title,
        classIds: [input.classId],
      });
      for (const property of input.properties ?? []) {
        await this.setProperty(id, property.propertySchemaId, property.value, property.idx ?? 0);
      }
    });
    return id;
  }

  /** Trash (default) or permanently delete an object and its subtree. */
  async deleteObject(id: string, opts: DeleteObjectOptions = {}): Promise<void> {
    const affectedNodeIds = this.ctx.revisions.descendantsOf([id]);
    if (affectedNodeIds.length > 10_000) {
      throw new Error("Cannot delete a subtree with more than 10,000 nodes in one operation.");
    }
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope(
        "object.delete",
        { objectId: id, permanent: opts.permanent ?? false },
        affectedNodeIds,
      ),
    );
  }

  /**
   * Restore a trashed object and its subtree (object.restore — the same
   * first-class convergent op the undo journal and the merge flow compose;
   * LWW vs delete by log order). No-op when the node is active or unknown —
   * the op itself is idempotent, and the guard avoids noise writes. This is
   * the web surface the CLI's `object restore` already had.
   */
  async restoreObject(id: string): Promise<void> {
    const node = this.reads.getNodeRaw(id);
    if (node === undefined || node.isActive) return;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("object.restore", { objectId: id }, [id]));
  }

  /**
   * Empty the trash (trash.empty): permanently delete every soft-trashed
   * subtree root. The op evaluates the set at apply time — an object.restore
   * that lands before it survives, one after is log-order LWW. Irreversible,
   * so the Trash hub confirms first; permanent deletes never enter the undo
   * journal. No-op when the trash is already empty (the applier no-ops).
   */
  async emptyTrash(): Promise<void> {
    const rootIds = this.reads.listTrashed().map((entry) => entry.node.id);
    const affectedNodeIds = this.ctx.revisions.descendantsOf(rootIds);
    if (affectedNodeIds.length > 10_000) {
      throw new Error("Cannot empty a trash with more than 10,000 nodes in one operation.");
    }
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("trash.empty", {}, affectedNodeIds));
  }

  /**
   * Reparent a node (outliner indent/outdent gesture) — issues `object.move`.
   * `parentId` null means workspace root — legal for any non-class node (a
   * parentless node simply renders with document chrome; only a class under
   * a parent violates the store's placement CHECK). Pass `afterId` to land
   * the node immediately after that sibling in the parent's child order
   * (Enter placement); omit it to append at the end (Tab indent). Applied
   * locally, push kicked off.
   */
  async moveObject(
    id: string,
    parentId: string | null,
    afterId?: string,
    beforeId?: string,
  ): Promise<void> {
    const payload: Record<string, unknown> = { objectId: id, parentId };
    if (afterId !== undefined) payload.afterId = afterId;
    if (beforeId !== undefined) payload.beforeId = beforeId;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("object.move", payload, [id]));
  }

  /**
   * Merge one page into another (SCHEMA.md "Node merge"): `planMerge` computes
   * the deterministic plan of EXISTING ops from the local store's read state —
   * children move, class/tag/property/collection remap, mention +
   * property-reference rewrites, field copy, the source trash LAST — and the
   * client applies the whole plan as ONE undo-journal batch (a single undo
   * restores the merge). `MergeGuardError` fails loud before any op is
   * emitted; the wire is untouched (every op is an ordinary convergent op).
   * With `expectFingerprint` (the preview's `mergePlanFingerprint`), the
   * re-planned merge must equal the previewed one or the stale-state
   * conflict (`MergeStalePreviewError`) fails loud before any op.
   */
  async mergeNodes(
    sourceId: string,
    targetId: string,
    options?: { expectFingerprint?: string },
  ): Promise<MergePlanSummary> {
    const plan = planMerge(this.ctx.store.database, sourceId, targetId);
    if (options?.expectFingerprint !== undefined) {
      assertMergePlanCurrent(plan, options.expectFingerprint);
    }
    this.ctx.undoJournal.batch(() => {
      for (const op of plan.ops) {
        this.ctx.enqueueLocal(
          this.ctx.buildEnvelope(op.opType, op.payload, [plan.sourceId, plan.targetId]),
        );
      }
    });
    return plan.summary;
  }

  /**
   * The merge plan's summary WITHOUT applying — the duplicates merge
   * modal's dry-run preview (same planner, same guards, zero ops; a
   * MergeGuardError fails loud exactly as the applied path's).
   */
  planMergeSummary(sourceId: string, targetId: string): MergePlanSummary {
    return planMerge(this.ctx.store.database, sourceId, targetId).summary;
  }

  /**
   * The dry-run preview WITH its fingerprint: the summary the modal renders
   * plus the `mergePlanFingerprint` the apply compares against (the
   * "apply equals preview or reports the stale-state conflict" contract).
   */
  planMergePreview(sourceId: string, targetId: string): MergePlanPreview {
    const plan = planMerge(this.ctx.store.database, sourceId, targetId);
    return { summary: plan.summary, fingerprint: mergePlanFingerprint(plan) };
  }

  /**
   * OR-set class membership add (the `#` / `+` set gesture). No-op when the
   * class is already assigned. Membership is NOT an object.update field:
   * class_ids is a CRDT OR-Set whose add carrier is a re-issued
   * object.create on the same id — the applier's exists-branch seeds
   * class_member_set add-wins per pair without touching the tree
   * (store/appliers.ts applyObjectCreate, conflicts.ts class_conflict).
   * Immediate (not debounced) — a discrete gesture with the same optimistic
   * envelope path as any write.
   */
  async assignClass(id: string, classId: string): Promise<void> {
    const node = this.reads.getNode(id) ?? this.reads.getNodeRaw(id);
    if (!node) throw new Error(`assignClass: node ${id} not found`);
    if (node.classIds.includes(classId)) return;
    await this.createObject({
      id,
      parentId: node.parentId,
      contentAst: node.contentAst,
      classIds: [classId],
      // exactOptionalPropertyTypes: only present the key when set.
      ...(node.name !== null ? { name: node.name } : {}),
    });
  }

  /**
   * User-defined class ORDER (class.reorder, display-only LWW): writes the
   * full ordered member list; the applier keeps ordered members first and
   * appends any unlisted members sorted by id.
   */
  async reorderClasses(id: string, classIds: string[]): Promise<void> {
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("class.reorder", { objectId: id, classIds }, [id]));
  }

  /**
   * OR-set class membership remove — the class chip's × gesture
   * (class.unassign). No-op when the class is not assigned. The applier
   * tombstones the class_member_set pair add-wins and recomputes class_ids;
   * the effective read drops the class's derived defaults automatically and
   * authored property values survive (SCHEMA.md "Class properties").
   * Immediate (not debounced) — a discrete gesture, same optimistic envelope
   * path as any write.
   *
   * authored values that merely MIRROR the departing
   * class's binding defaults carry no user data — the user never put
   * anything in that property. Sweep them (unset envelopes, explicit ops —
   * every client converges) before the membership remove. The provenance
   * flag (value metadata, wire-neutral) makes
   * the call EXACT where present:
   *   metadata.provenance === "system" → the system materialized it —
   *     sweep even when it differs from the default;
   *   metadata.provenance === "user"   → the user explicitly wrote it —
   *     NEVER sweep, even when it equals the default;
   *   absent (legacy data)             → the original mirror heuristic.
   */
  async unassignClass(id: string, classId: string): Promise<void> {
    const node = this.reads.getNode(id) ?? this.reads.getNodeRaw(id);
    if (!node) throw new Error(`unassignClass: node ${id} not found`);
    if (!node.classIds.includes(classId)) return;
    const bindings = this.reads.getClassBindings(classId);
    if (bindings.length > 0) {
      const authored = this.props.getEffectiveProperties(id).filter((row) => row.source === "authored");
      // The default is SCHEMA-level — one global
      // default per property, whatever class binds it.
      const schemas = this.props.listPropertySchemas();
      for (const binding of bindings) {
        const defaultValue =
          schemas.find((schema) => schema.id === binding.propertySchemaId)?.defaultValue ?? null;
        const defaultJson = JSON.stringify(defaultValue ?? null);
        for (const row of authored) {
          if (row.propertySchemaId !== binding.propertySchemaId) continue;
          const provenance =
            typeof row.metadata?.provenance === "string" ? row.metadata.provenance : null;
          const mirrorsDefault =
            JSON.stringify(row.value) === defaultJson &&
            defaultValue !== null &&
            defaultValue !== undefined;
          const sweep =
            provenance === "system" ? true : provenance === "user" ? false : mirrorsDefault;
          if (!sweep) continue;
          const payload: Record<string, unknown> = {
            objectId: id,
            propertySchemaId: binding.propertySchemaId,
          };
          // PG5: unset by element id when the row carries a writer-minted
          // UUID element; the deterministic composite (node:schema:idx) is
          // not uuid-shaped — those rows unset by idx.
          if (
            typeof row.elementId === "string" &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.elementId)
          ) {
            payload.elementId = row.elementId;
          } else {
            payload.idx = row.idx;
          }
          this.ctx.enqueueLocal(this.ctx.buildEnvelope("property.unset", payload, [id]));
        }
      }
    }
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("class.unassign", { objectId: id, classId }, [id]));
  }

  /**
   * Assign a tag (any page) to a node — pages AND blocks (* tags are node-scoped, the block metadata section renders them). The
   * add carrier is a re-issued object.create with the single tag, the same
   * OR-Set convergence pattern as classes.
   */
  async assignTag(id: string, tagId: string): Promise<void> {
    const node = this.reads.getNode(id) ?? this.reads.getNodeRaw(id);
    if (!node) throw new Error(`assignTag: node ${id} not found`);
    if (node.tagIds.includes(tagId)) return;
    await this.createObject({
      id,
      parentId: node.parentId,
      contentAst: node.contentAst,
      tagIds: [tagId],
      ...(node.name !== null ? { name: node.name } : {}),
    });
  }

  /** Remove a tag (OR-Set tombstone; loses to a concurrent newer add). */
  async unassignTag(id: string, tagId: string): Promise<void> {
    const node = this.reads.getNode(id) ?? this.reads.getNodeRaw(id);
    if (!node) throw new Error(`unassignTag: node ${id} not found`);
    if (!node.tagIds.includes(tagId)) return;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("tag.unassign", { objectId: id, tagId }, [id]));
  }

  /**
   * The displayTemplate placeholder eligibility (SCHEMA.md "Class-level
   * displayTemplate" — the write-time validation MUST): the names a
   * template's {{name}} placeholders may name — the property schemas
   * AVAILABLE to the class (the scope contract): global schemas plus
   * schemas scoped to the class or one of its extends-ancestors
   * (getClassParents walks the direct edges; the lineage is the transitive
   * closure). The DUAL-KEY rule, the render side's contract
   * (displayTemplateTitle.ts): a placeholder validates against a schema's
   * DISPLAY name folded CASE-INSENSITIVELY ("Citekey" answers
   * "{{citekey}}") AND against the system wire key aliased from the
   * schema's manifest id — the seeds author rows with display names while
   * the shipped templates name wire keys, so a template that renders must
   * also validate.
   */
  private availableTemplateSchemaNames(classId: string): Set<string> {
    const lineage = new Set<string>([classId]);
    const queue = [classId];
    while (queue.length > 0) {
      const current = queue.pop() as string;
      for (const parent of this.reads.getClassParents(current)) {
        if (!lineage.has(parent)) {
          lineage.add(parent);
          queue.push(parent);
        }
      }
    }
    const names = new Set<string>();
    for (const schema of this.props.listPropertySchemas()) {
      if (schema.scopeClassIds === null || schema.scopeClassIds.some((id) => lineage.has(id))) {
        names.add(schema.name.toLowerCase());
        const wireKey = SYSTEM_WIRE_KEY_BY_SCHEMA_ID.get(schema.id);
        if (wireKey !== undefined) names.add(wireKey.toLowerCase());
      }
    }
    return names;
  }

  /** The SCHEMA.md write-time MUST, shared by both template write paths. */
  private validateTemplateFor(classId: string, template: string | undefined | null): void {
    // "" is the explicit opt-out (no placeholders to validate);
    // null clears. Only a non-empty string carries placeholders.
    if (typeof template !== "string" || template.length === 0) return;
    validateDisplayTemplate(template, this.availableTemplateSchemaNames(classId));
  }

  /**
   * Create a class (class.create: node row + class registry row — the
   * registry row is what keeps the extends closure rebuild authoritative).
   * The store seeds the hierarchy self-row at create time, so no setExtends
   * is needed for a class that never extends anything.
   * Returns the new class id. Applied locally, push kicked off.
   */
  async createClass(
    name: string,
    opts?: {
      icon?: string;
      color?: string;
      id?: string;
      description?: string;
      parentlessRole?: "page" | "block";
      displayTemplate?: string;
    },
  ): Promise<string> {
    // Caller-chosen id (the object.create pattern): system authoring
    // (ensureTaskFamily) creates the task class at its reserved seed id.
    const id = opts?.id ?? uuidv7();
    // Title-is-content: the class's name becomes its (text-only) content.
    const payload: Record<string, unknown> = {
      classId: id,
      contentAst: [{ type: "text", text: name }],
    };
    if (opts?.icon !== undefined) payload.icon = opts.icon;
    if (opts?.color !== undefined) payload.color = opts.color;
    // The class-page subtitle (the wire payload has always carried it; the
    // workflow materializer is the first client author to pass it).
    if (opts?.description !== undefined) payload.description = opts.description;
    // The class-level parentlessRole render contract —
    // system authoring passes "block" for the flagged roster; user classes
    // omit it (the "page" default).
    if (opts?.parentlessRole !== undefined) payload.parentlessRole = opts.parentlessRole;
    // The class-level displayTemplate (registry column, store v36):
    // system authoring passes the seed manifest entry — "" is a real
    // opt-out value, so the undefined check (not truthiness) gates it.
    // Placeholder validation fires BEFORE the op is built (SCHEMA.md
    // write-time MUST): an unknown or ineligible {{name}} fails loud here,
    // never reaching the log.
    if (opts?.displayTemplate !== undefined) {
      this.validateTemplateFor(id, opts.displayTemplate);
      payload.displayTemplate = opts.displayTemplate;
    }
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("class.create", payload, [id]));
    return id;
  }

  /**
   * Replace a class's full extends parent set (class.setExtends — m2m,
   * replace semantics; an empty array detaches all parents). The store keeps
   * the transitive closure in sync and fails loud on cycles (CycleError),
   * which callers surface as a transient message.
   */
  async setClassExtends(classId: string, parentClassIds: string[]): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope(
        "class.setExtends",
        { classId, parentClassIds },
        [classId, ...parentClassIds],
      ),
    );
  }

  /**
   * The class-level parentlessRole render contract:
   * "block" = the class's parentless members render Block-role; "page" (or
   * null, which CLEARS back to the default) = document chrome. class.update
   * presence-writes / present-null-clears exactly like color.
   */
  async updateClassParentlessRole(
    classId: string,
    parentlessRole: "page" | "block" | null,
  ): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope("class.update", { classId, parentlessRole }, [classId]),
    );
  }

  /**
   * The class-level displayTemplate (the `class` registry column, store
   * schema v36): a string presence-writes the template — "" is the explicit
   * opt-out, NOT absence — and `null` clears back to NULL (inherit through
   * extends at read time). class.update maps the column exactly like
   * parentlessRole; the node row is not a carrier. A non-empty template
   * validates BEFORE the op is built (SCHEMA.md write-time MUST — an
   * unknown or ineligible {{name}} placeholder fails loud, never reaching
   * the log).
   */
  async updateClassDisplayTemplate(classId: string, template: string | null): Promise<void> {
    this.validateTemplateFor(classId, template);
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope("class.update", { classId, displayTemplate: template }, [classId]),
    );
  }

  /**
   * Upsert a class → property-schema binding (class.property.set). The
   * payload PATCHES the row: omitted fields keep their existing values. The
   * binding carries the genuinely per-class mechanics ONLY — the active
   * soft-unbind flag, the pinned tier flag, and the node-row preview flag.
   */
  async setClassProperty(
    classId: string,
    propertySchemaId: string,
    fields: SetClassPropertyInput,
  ): Promise<void> {
    const payload: Record<string, unknown> = { classId, propertySchemaId };
    if (fields.active !== undefined) payload.active = fields.active;
    if (fields.pinned !== undefined) payload.pinned = fields.pinned;
    if (fields.showInNodeRows !== undefined) payload.showInNodeRows = fields.showInNodeRows;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("class.property.set", payload, [classId]));
  }

  /** Remove a class → property-schema binding (class.property.unset). */
  async unsetClassProperty(classId: string, propertySchemaId: string): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope(
        "class.property.unset",
        { classId, propertySchemaId },
        [classId],
      ),
    );
  }

  /**
   * Create a property schema (propertySchema.create); returns the new id.
   * The bindings picker's "+ new schema" path.
   */
  async createPropertySchema(input: CreatePropertySchemaInput): Promise<string> {
    const id = input.id ?? uuidv7();
    const payload: Record<string, unknown> = {
      propertySchemaId: id,
      name: input.name,
      type: input.type,
    };
    if (input.multi !== undefined) payload.multi = input.multi;
    if (input.scopeClassIds !== undefined) payload.scopeClassIds = input.scopeClassIds;
    if (input.icon !== undefined) payload.icon = input.icon;
    if (input.options !== undefined) payload.options = input.options;
    if (input.targetClassFilter !== undefined) payload.targetClassFilter = input.targetClassFilter;
    if (input.datePrecision !== undefined) payload.datePrecision = input.datePrecision;
    if (input.dateQualified !== undefined) payload.dateQualified = input.dateQualified;
    if (input.defaultValue !== undefined) payload.defaultValue = input.defaultValue;
    if (input.hideWhenEmpty !== undefined) payload.hideWhenEmpty = input.hideWhenEmpty;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("propertySchema.create", payload, []));
    return id;
  }

  /**
   * Patch a property schema's metadata (propertySchema.update): name/options
   * plus the SCHEMA.md "Dates" fields (the Class View bindings editor's
   * precision/qualified controls). Omitted fields keep their values.
   */
  async updatePropertySchema(propertySchemaId: string, fields: UpdatePropertySchemaInput): Promise<void> {
    const payload: Record<string, unknown> = { propertySchemaId };
    if (fields.name !== undefined) payload.name = fields.name;
    // The owner- fields ride the wire verbatim — the strict
    // payload enforces applicability (empty scopeClassIds rejected,
    // min/max on number schemas, pattern on text/url/email).
    if (fields.icon !== undefined) payload.icon = fields.icon;
    if (fields.scopeClassIds !== undefined) payload.scopeClassIds = fields.scopeClassIds;
    if (fields.targetClassFilter !== undefined) payload.targetClassFilter = fields.targetClassFilter;
    if (fields.multi !== undefined) payload.multi = fields.multi;
    if (fields.validationRules !== undefined) payload.validationRules = fields.validationRules;
    if (fields.options !== undefined) payload.options = fields.options;
    if (fields.datePrecision !== undefined) payload.datePrecision = fields.datePrecision;
    if (fields.dateQualified !== undefined) payload.dateQualified = fields.dateQualified;
    if (fields.numberPad !== undefined) payload.numberPad = fields.numberPad;
    if (fields.numberDecimals !== undefined) payload.numberDecimals = fields.numberDecimals;
    if (fields.numberRounding !== undefined) payload.numberRounding = fields.numberRounding;
    // The global default: keep/clear — absent
    // keeps, present-null clears; PC2 type-check runs at apply.
    if (fields.defaultValue !== undefined) payload.defaultValue = fields.defaultValue;
    if (fields.display !== undefined) payload.display = fields.display;
    if (fields.hideWhenEmpty !== undefined) payload.hideWhenEmpty = fields.hideWhenEmpty;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("propertySchema.update", payload, []));
  }

  /**
   * Soft-delete a property schema (propertySchema.delete — the conversion
   * flow's final step). Authored values under the schema survive
   * in the log; recreate-under-the-same-id reactivates (the applier upsert).
   */
  async deletePropertySchema(propertySchemaId: string): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope("propertySchema.delete", { propertySchemaId }, []),
    );
  }

  /**
   * Author a property value (property.set) — the panel's edit path. Writing
   * an authored value shadows any derived class-binding default at the slot.
   * `metadata` carries per-value qualifiers (SCHEMA.md "Dates": dateQualified
   * schemas persist startDate/endDate here).
   */
  async setProperty(
    objectId: string,
    propertySchemaId: string,
    value: unknown,
    idx = 0,
    metadata?: Record<string, unknown>,
    /** PG5 multi-value element ADD: a writer-minted UUIDv7 (uuidv7) — the
     *  applier keys the new property_value row on it (the OR-Set add;
     *  absent = the legacy positional carrier). */
    elementId?: string,
  ): Promise<void> {
    const payload: Record<string, unknown> = { objectId, propertySchemaId, value, idx };
    if (metadata !== undefined) payload.metadata = metadata;
    if (elementId !== undefined) payload.elementId = elementId;
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("property.set", payload, [objectId]));
  }

  /** Clear an authored property value (property.unset) — the default resurfaces. */
  async unsetProperty(objectId: string, propertySchemaId: string, idx = 0): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope(
        "property.unset",
        { objectId, propertySchemaId, idx },
        [objectId],
      ),
    );
  }

  /**
   * Assign a property to a node WITHOUT a value (property.assign — the v1 `node_property` lineage): the panel row renders
   * empty and the row's editor authors the first value later via setProperty.
   * Assignment carries zero availability semantics — scope stays the sole
   * locality authority (the applier rejects ineligible nodes, fail loud).
   */
  async assignProperty(objectId: string, propertySchemaId: string): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope("property.assign", { objectId, propertySchemaId }, [objectId]),
    );
  }

  /** Remove a node→property assignment (property.unassign) — authored values survive. */
  async unassignProperty(objectId: string, propertySchemaId: string): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope("property.unassign", { objectId, propertySchemaId }, [objectId]),
    );
  }

  /**
   * Clear EVERY authored value of one property on a node while KEEPING the
   * assignment (property.empty — the "Empty
   * property" gesture): the assigned-empty row renders again; a bound
   * default resurfaces. Addressed at (objectId, propertySchemaId) — all
   * values, every idx and element.
   */
  async emptyProperty(objectId: string, propertySchemaId: string): Promise<void> {
    this.ctx.enqueueLocal(
      this.ctx.buildEnvelope("property.empty", { objectId, propertySchemaId }, [objectId]),
    );
  }

  /**
   * Record one graded card review (card.review — the SRS audit-history op):
   * the full state transition (stateBefore/stateAfter) rides the envelope
   * so every replica derives the same scheduling outcome without a local
   * algorithm. The op is HISTORY-ONLY — the six card-family property values
   * remain the schedule's sole authority — and it is deliberately NEVER
   * undoable: `invertEnvelope` has no case for it, so the single enqueue
   * seam journals nothing (a review cannot be un-happened; undoing a grade
   * reverts the property writes through the journal, the history row stays).
   */
  recordCardReview(payload: OpPayload<"card.review">): Promise<void> {
    this.ctx.enqueueLocal(this.ctx.buildEnvelope("card.review", payload, [payload.cardId]));
    return Promise.resolve();
  }

  /**
   * "Promote to block" (SCHEMA.md "Node-backed text properties"): detach a
   * node-backed text property value and surface the carrier in the owner's
   * body as an ordinary child. Composed from existing ops — property.unset
   * (whose applier trashes the now-unreferenced carrier, trash + retention
   * per the spec) followed by object.restore (revives the carrier subtree as
   * a body child; a safe no-op when the unset left it alive, e.g. another
   * slot still references it). Display state only: no move op — the carrier
   * keeps its tree position and renders in the body once no value references
   * it. Fails loud when the slot holds no authored value or the value is not
   * a node-backed reference.
   */
  async promotePropertyCarrier(objectId: string, propertySchemaId: string, idx = 0): Promise<void> {
    const row = this.ctx.store.database
      .prepare(
        "SELECT value FROM property_value WHERE node_id = ? AND property_schema_id = ? AND idx = ?",
      )
      .get(objectId, propertySchemaId, idx) as { value: string } | undefined;
    if (row === undefined) {
      throw new Error(
        `promotePropertyCarrier: no authored value at ${propertySchemaId}:${idx} on ${objectId}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      parsed = undefined;
    }
    const carrier =
      typeof parsed === "object" && parsed !== null && "nodeId" in parsed
        ? String((parsed as { nodeId: unknown }).nodeId)
        : typeof parsed === "string" && UUID_LIKE.test(parsed)
          ? parsed
          : null;
    if (carrier === null) {
      throw new Error(
        `promotePropertyCarrier: value at ${propertySchemaId}:${idx} is not a node-backed carrier reference`,
      );
    }
    // One gesture, two envelopes: journal them as a single entry (the unset
    // and the restore undo together, in reverse).
    this.ctx.undoJournal.batch(() => {
      this.ctx.enqueueLocal(
        this.ctx.buildEnvelope("property.unset", { objectId, propertySchemaId, idx }, [objectId]),
      );
      this.ctx.enqueueLocal(
        this.ctx.buildEnvelope("object.restore", { objectId: carrier }, [objectId, carrier]),
      );
    });
  }

  /**
   * The kanban board's drop gesture: the column (group-by select) value and
   * the card's rank land as ONE undo-journal batch — exactly one undo entry
   * per drop ("move card"). The batch lives INSIDE the client so the gesture
   * survives the WorkerClient RPC boundary (the reviewCard precedent).
   *
   * Semantics (the board write contract):
   *  - single-select columns SET the option; multi-select columns MERGE it
   *    into the carried set; the None column (targetOptionId null) CLEARS
   *    the column value AND the rank;
   *  - a same-column drag writes only the rank; a drop that changes nothing
   *    (same column, same anchors) writes nothing and journals nothing;
   *  - the rank is the midpoint of the drop anchors' fresh ranks, or the
   *    documented initial step at an open end; when no distinct finite
   *    midpoint exists (equal/inverted neighbors, an unranked anchor, or
   *    floating-point exhaustion) the WHOLE column rebalances to evenly
   *    spaced ranks — preserving the snapshot's relative order — inside the
   *    same batch;
   *  - membership and ranks RE-READ from the store at apply time: the
   *    board's columnNodeIds snapshot only names candidates, a card another
   *    device moved out is skipped, and a stale anchor retries as an append
   *    against the fresh snapshot — never a blind overwrite;
   *  - one rank per card: a multi-select card appearing in several columns
   *    carries the same rank everywhere in this board.
   *
   * Fails loud when the named order schema is missing or not a number
   * property (the board guards this before calling; the write path never
   * silently degrades).
   */
  async moveBoardCard(input: MoveBoardCardInput): Promise<MoveBoardCardResult> {
    const result: MoveBoardCardResult = { status: "noop", rebalanced: false };
    await this.ctx.undoJournal.batchAsync(async () => {
      const orderSchemaId = input.orderSchemaId;
      if (orderSchemaId !== null) {
        const schema = this.props.listPropertySchemas().find((entry) => entry.id === orderSchemaId);
        if (schema === undefined || (schema.type !== "number" && schema.type !== "integer")) {
          throw new Error(
            `moveBoardCard: order schema ${orderSchemaId} is missing or not a number property`,
          );
        }
      }
      const columnRowOf = (nodeId: string) =>
        this.props
          .getPropertyRowShells(nodeId)
          .find((row) => row.propertySchemaId === input.columnSchemaId);
      const columnValuesOf = (nodeId: string): string[] => {
        const raw = columnRowOf(nodeId)?.value;
        return Array.isArray(raw)
          ? raw.filter((entry): entry is string => typeof entry === "string")
          : typeof raw === "string"
            ? [raw]
            : [];
      };
      const rankRowOf = (nodeId: string) =>
        orderSchemaId === null
          ? undefined
          : this.props.getPropertyRowShells(nodeId).find((row) => row.propertySchemaId === orderSchemaId);

      // --- the column write -------------------------------------------------
      if (input.targetOptionId === null) {
        const row = columnRowOf(input.nodeId);
        if (row !== undefined && row.value !== null && row.value !== undefined) {
          await this.unsetProperty(input.nodeId, input.columnSchemaId, row.idx);
          result.status = "moved";
        }
        // Dropping on None clears the rank with the column.
        if (orderSchemaId !== null) {
          const rankRow = rankRowOf(input.nodeId);
          if (rankRow !== undefined && finiteRankOf(rankRow.value) !== null) {
            await this.unsetProperty(input.nodeId, orderSchemaId, rankRow.idx);
            result.status = "moved";
          }
        }
        return;
      }
      const currentRow = columnRowOf(input.nodeId);
      const currentValues = columnValuesOf(input.nodeId);
      // Non-null past the None arm above; the local const narrows it for the
      // closures below.
      const targetOptionId = input.targetOptionId;
      if (input.multi) {
        if (!currentValues.includes(targetOptionId)) {
          await this.setProperty(
            input.nodeId,
            input.columnSchemaId,
            [...currentValues, targetOptionId],
            currentRow?.idx ?? 0,
          );
          result.status = "moved";
        }
      } else if (currentValues[0] !== targetOptionId) {
        await this.setProperty(input.nodeId, input.columnSchemaId, targetOptionId, currentRow?.idx ?? 0);
        result.status = "moved";
      }

      // --- the rank write ----------------------------------------------------
      if (orderSchemaId === null) return;
      const keyOf = (nodeId: string): BoardCardSortKey => ({
        rank: finiteRankOf(rankRowOf(nodeId)?.value),
        createdAt: this.reads.getNode(nodeId)?.createdAt ?? null,
        nodeId,
      });
      // The fresh column snapshot: the board's candidates, membership and
      // ranks re-read at apply time, in the deterministic display order.
      const members = input.columnNodeIds
        .filter((id) => id !== input.nodeId)
        .filter((id) => columnValuesOf(id).includes(targetOptionId))
        .map(keyOf)
        .sort(compareBoardCards);

      // A drop that changes nothing writes nothing: the card already sits
      // after the same anchor in the fresh order (and the column write, if
      // any, did not fire).
      if (result.status === "noop") {
        const full = [...members, keyOf(input.nodeId)].sort(compareBoardCards);
        const selfIndex = full.findIndex((card) => card.nodeId === input.nodeId);
        const previousId = selfIndex > 0 ? full[selfIndex - 1]!.nodeId : null;
        if (previousId === input.afterNodeId) return;
      }

      // The drop anchors against the fresh snapshot; a stale anchor (the
      // card it named left the column) retries as an append.
      let afterCard: BoardCardSortKey | null;
      let beforeCard: BoardCardSortKey | null;
      if (input.afterNodeId === null) {
        afterCard = null;
        beforeCard = members[0] ?? null;
      } else {
        const anchorIndex = members.findIndex((card) => card.nodeId === input.afterNodeId);
        if (anchorIndex === -1) {
          afterCard = members[members.length - 1] ?? null;
          beforeCard = null;
        } else {
          afterCard = members[anchorIndex]!;
          beforeCard = members[anchorIndex + 1] ?? null;
        }
      }

      // Allocate the midpoint — unless an anchor carries no rank (it cannot
      // bound a midpoint) or no distinct finite midpoint exists: then the
      // whole column rebalances to evenly spaced ranks first.
      let rank: number | null = null;
      if ((afterCard === null || afterCard.rank !== null) && (beforeCard === null || beforeCard.rank !== null)) {
        rank = midpointRank(afterCard?.rank ?? null, beforeCard?.rank ?? null);
      }
      if (rank === null) {
        const assigned = rebalancedRanks(members.length);
        for (let index = 0; index < members.length; index += 1) {
          const card = members[index]!;
          if (card.rank !== assigned[index]) {
            await this.setProperty(
              card.nodeId,
              orderSchemaId,
              assertWritableRank(assigned[index]!),
              rankRowOf(card.nodeId)?.idx ?? 0,
            );
          }
        }
        result.rebalanced = true;
        const afterRank = afterCard === null ? null : assigned[members.indexOf(afterCard)]!;
        const beforeRank = beforeCard === null ? null : assigned[members.indexOf(beforeCard)]!;
        rank =
          midpointRank(afterRank, beforeRank) ??
          (assigned.length > 0
            ? assertWritableRank(assigned[assigned.length - 1]! + BOARD_RANK_STEP)
            : BOARD_RANK_STEP);
      }
      await this.setProperty(
        input.nodeId,
        orderSchemaId,
        assertWritableRank(rank),
        rankRowOf(input.nodeId)?.idx ?? 0,
      );
      result.status = "moved";
    }, "move card");
    return result;
  }
}
