/**
 * The client-side seed reconcile (the seed-convergence hardening, Pillar 2 —
 * keyed workspaces): after a workspace opens and its initial bootstrap has
 * completed, reconcile the platform-fixed seed manifest against the local
 * projection and author the MISSING pieces through the normal write path —
 * classes, extends, property schemas, binding rows, system pages. The log
 * stays the authority for seeds; a client that opens a workspace always
 * holds the write capability (and, for keyed workspaces, the key — the
 * server must never write plaintext seeds into a sealed log, so the opening
 * client is the sealer). A converged workspace plans nothing and writes
 * nothing; a workspace whose log lost seed envelopes heals the LOG for the
 * whole fleet — any single sweeping client converges every projection,
 * forever.
 *
 * The plan rides the SAME pure planner the server arm and the migration
 * scripts lower onto (`planSeedSweep`), so every actor authors byte-identical
 * envelopes; the per-binding pinned/showInNodeRows flags ride the shared
 * `seedBindingFlags` derivation. Class creates compose `deploySystemClass`
 * (the battle-tested per-class deployer: ancestors first, the family, the
 * displayTemplate at the tail AFTER the family exists — the write-time
 * placeholder validation resolves `{{citekey}}` against existing schemas),
 * and the plan's schema/binding gaps heal EXISTING classes directly — the
 * incident shape: schemas + bindings missing with the classes present.
 * Every write decision reads the FRESH (uncached) surface — the render
 * cache's cold-cache empty defaults would turn a converged workspace into a
 * redundant-stamp storm (the deploySystemClass precedent).
 *
 * Placement: the tail of `openStoreConnection` — both creation paths complete
 * the initial bootstrap (snapshot restore + catch-up) before resolving, so
 * the store is log-complete at that moment. Fire-and-forget with a caught
 * error: a reconcile failure must never break a connect (the next open
 * retries; every step is existence-checked).
 */

import {
  SEEDED_SYSTEM_CLASSES,
  SYSTEM_CLASS_DISPLAY_NAMES,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PAGE_UUIDS,
  SYSTEM_PROPERTY_DISPLAY_NAMES,
  SYSTEM_PROPERTY_SPECS,
  SYSTEM_PROPERTY_UUIDS,
  planSeedSweep,
  seedBindingFlags,
  type SeedSweepPlan,
  type SeedSweepState,
} from "@notees/domain";

import type { WorkspaceClient } from "@/core/workspace-client/index.js";
import type { WorkerClient } from "@/core/worker-client.js";

import { deploySystemClass } from "./systemClassDeploy.js";

type AnyClient = WorkspaceClient | WorkerClient;

export interface SeedReconcileResult {
  /** Envelopes authored (0 = converged no-op). */
  authored: number;
  converged: boolean;
  /** The plan (the dry-run surface — tests assert on it, logs can name it). */
  plan: SeedSweepPlan;
}

/**
 * The client-side seed-state read behind `planSeedSweep`, over FRESH reads.
 * Only the fields the planner consults are collected: `extendsPairs` is
 * planner-unread (extends heal only rides classes the plan itself creates —
 * deploySystemClass sets the seeded parent set per created class, and the
 * declareOnly conversions get their set below). Bindings read the DIRECT
 * registry rows (`getRegistryBindingsFresh`) — an extends-aware read would
 * mark a missing direct row present through its ancestor, exactly the loss
 * shape the reconcile exists to heal.
 */
export async function readClientSeedState(client: AnyClient): Promise<SeedSweepState> {
  const classNodeIds = new Set<string>();
  const nodeIds = new Set<string>();
  for (const key of SEEDED_SYSTEM_CLASSES) {
    const node = await client.getNodeRawFresh(SYSTEM_CLASS_UUIDS[key]);
    if (node === undefined) continue;
    nodeIds.add(node.id);
    if (node.isClass === true) classNodeIds.add(node.id);
  }
  for (const pageId of Object.values(SYSTEM_PAGE_UUIDS)) {
    if ((await client.getNodeRawFresh(pageId)) !== undefined) nodeIds.add(pageId);
  }
  const schemaIds = new Set((await client.listPropertySchemasFresh()).map((schema) => schema.id));
  const bindingPairs = new Set<string>();
  for (const key of SEEDED_SYSTEM_CLASSES) {
    const classId = SYSTEM_CLASS_UUIDS[key];
    if (!classNodeIds.has(classId)) continue;
    for (const binding of await client.getRegistryBindingsFresh(classId)) {
      bindingPairs.add(`${classId}|${binding.propertySchemaId}`);
    }
  }
  return { nodeIds, classNodeIds, extendsPairs: new Set(), schemaIds, bindingPairs };
}

/**
 * Reconcile the workspace's seeds against the manifest. Returns the authored
 * count (0 = converged). Sequential — every step is existence-checked, so
 * partial overlap converges by re-run.
 */
export async function reconcileWorkspaceSeeds(client: AnyClient): Promise<SeedReconcileResult> {
  const plan = planSeedSweep(await readClientSeedState(client));
  if (plan.converged) {
    return { authored: 0, converged: true, plan };
  }
  const bindingFlags = seedBindingFlags();
  let authored = 0;

  // Classes first — deploySystemClass owns the per-class shape (the family
  // before the displayTemplate, the seeded extends, the F4 enable inverse).
  const deployedClassIds = new Set<string>();
  for (const create of plan.classCreates) {
    if (create.declareOnly) {
      if (create.adoptedTitle === null) {
        // A bare declaration (no title to carry) needs a raw class.create
        // payload; the typed seam always sends a title. Practically
        // unreachable (a non-class node at a fixed seed UUID), so skip loud
        // rather than clobber — the migrate-seed-* script arm stamps it bare.
        console.warn(
          `[seed-sweep] declare-only class ${create.name} [${create.classId}] has no adopted title — skipped (the migrate-seed-* script arm handles the bare declaration)`,
        );
        continue;
      }
      // The declaration with the fleet's adopted title (the applier's
      // conflict arm preserves everything else).
      await client.createClass(create.adoptedTitle, { id: create.classId });
      authored += 1;
      continue;
    }
    await deploySystemClass(client, create.name);
    deployedClassIds.add(create.classId);
    if (create.archiveAfterCreate) {
      // Seed semantics: an archived-by-default class lands archived (the
      // gallery deployer un-archives — its enable-pick semantics).
      await client.setArchived(create.classId, false);
    }
    authored += 1;
  }

  // Extends: deploySystemClass set the seeded parent set per deployed class;
  // declareOnly conversions still need theirs.
  for (const edge of plan.extendsCreates) {
    if (deployedClassIds.has(edge.classId)) continue;
    await client.setClassExtends(edge.classId, edge.parentClassIds);
    authored += 1;
  }

  // Schema + binding gaps. The state read above predates the class deploys,
  // and the task family delegates to its own contract — so every write
  // re-checks existence on the FRESH surface right before stamping (the
  // deploySystemClass discipline): a plan entry a deploy already satisfied is
  // a cheap no-op, never a redundant journal entry.
  const schemasNow = new Set((await client.listPropertySchemasFresh()).map((schema) => schema.id));
  for (const schema of plan.schemaCreates) {
    if (schemasNow.has(schema.schemaId)) continue;
    const spec = SYSTEM_PROPERTY_SPECS[schema.name];
    if (spec === undefined) continue;
    const bindToIds =
      spec.bindTo === undefined
        ? []
        : (Array.isArray(spec.bindTo) ? spec.bindTo : [spec.bindTo]).map(
            (className) => SYSTEM_CLASS_UUIDS[className],
          );
    await client.createPropertySchema({
      id: schema.schemaId,
      name: SYSTEM_PROPERTY_DISPLAY_NAMES[schema.name],
      type: spec.type,
      multi: spec.multi ?? false,
      ...(bindToIds.length === 0 || spec.global === true ? {} : { scopeClassIds: bindToIds }),
      ...(spec.defaultValue !== undefined ? { defaultValue: spec.defaultValue } : {}),
      ...(spec.options !== undefined ? { options: spec.options } : {}),
      ...(spec.targetClassFilter !== undefined
        ? { targetClassFilter: spec.targetClassFilter.map((name) => SYSTEM_CLASS_UUIDS[name]) }
        : {}),
      ...(spec.hideWhenEmpty !== undefined ? { hideWhenEmpty: spec.hideWhenEmpty } : {}),
    });
    schemasNow.add(schema.schemaId);
    authored += 1;
  }
  const boundNow = new Map<string, Set<string>>();
  for (const binding of plan.bindingCreates) {
    let bound = boundNow.get(binding.classId);
    if (bound === undefined) {
      bound = new Set(
        (await client.getRegistryBindingsFresh(binding.classId)).map((b) => b.propertySchemaId),
      );
      boundNow.set(binding.classId, bound);
    }
    if (bound.has(binding.schemaId)) continue;
    await client.setClassProperty(
      binding.classId,
      binding.schemaId,
      bindingFlags.get(`${binding.classId}|${binding.schemaId}`) ?? {},
    );
    bound.add(binding.schemaId);
    authored += 1;
  }

  for (const page of plan.pageCreates) {
    if ((await client.getNodeRawFresh(page.pageId)) !== undefined) continue;
    await client.createObject({ id: page.pageId, name: page.title, isEmbedded: false });
    authored += 1;
  }
  return { authored, converged: false, plan };
}
