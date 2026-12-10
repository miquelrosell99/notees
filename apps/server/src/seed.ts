/**
 * Workspace seeding: emit the domain seed ops (class nodes, extends edges,
 * property schemas, inbox page) through the standard envelope
 * pipeline, reusing the fixed system UUIDs from @notees/domain. Idempotent:
 * seeding runs only while the workspace is completely empty, so a second
 * call is a no-op (seededCount 0).
 *
 * The parity sweep (the 2026-12-10 seed-convergence hardening): a keyless
 * workspace that already has content but LOST seed envelopes from its log
 * (a prune below an unchecked watermark, a poisoned restore lineage) heals
 * itself here — the same seed sequence filtered to what the derived store is
 * actually missing, stamped with the server identity and applied through the
 * one write path. Converged workspaces plan nothing and write nothing.
 */

import {
  buildSeedSweepEnvelopes,
  buildSystemSeedEnvelopes,
  planSeedSweep,
  readSeedSweepStateSqlite,
} from "@notees/domain";
import type { Envelope } from "@notees/protocol";

import type { EnvelopeFactory } from "./envelope-factory.js";

/**
 * The server seed envelopes: the shared domain op sequence stamped with the
 * server's identity (deviceId "notees-server", client "seed", server actor,
 * relay-seeded clock). Keyless workspaces only — keyed workspaces are
 * client-seeded (the context.ts ensureSeeded gate).
 */
export function buildSeedEnvelopes(factory: EnvelopeFactory, workspaceId: string): Envelope[] {
  return buildSystemSeedEnvelopes((opType, payload, affectedNodeIds) =>
    factory.make({
      workspaceId,
      opType,
      payload,
      ...(affectedNodeIds !== undefined ? { affectedNodeIds } : {}),
      client: "seed",
    }),
  );
}

export interface SeedResult {
  seededCount: number;
}

/**
 * Seed a workspace when it is completely empty (no log rows, no nodes).
 * Callers serialize first-boot seeding per process.
 */
export async function seedWorkspace(
  deps: {
    factory: EnvelopeFactory;
    apply: (workspaceId: string, envelopes: Envelope[]) => Promise<{ savedIds: string[] }>;
    isEmpty: (workspaceId: string) => boolean;
  },
  workspaceId: string,
): Promise<SeedResult> {
  if (!deps.isEmpty(workspaceId)) {
    return { seededCount: 0 };
  }
  const envelopes = buildSeedEnvelopes(deps.factory, workspaceId);
  const { savedIds } = await deps.apply(workspaceId, envelopes);
  return { seededCount: savedIds.length };
}

/**
 * The keyless parity sweep: plan the missing seed relations against the
 * derived store and author exactly those envelopes. `declareOnly` classes
 * (a node row exists at the seed id) are declared title-less/icon-less — the
 * applier's conflict arm preserves stored state; genuinely absent nodes get
 * the full seeded payload. The server store is the fleet authority for
 * keyless workspaces, so no title adoption is needed here.
 */
export async function sweepWorkspaceSeeds(
  deps: {
    factory: EnvelopeFactory;
    apply: (workspaceId: string, envelopes: Envelope[]) => Promise<{ savedIds: string[] }>;
    state: (workspaceId: string) => ReturnType<typeof readSeedSweepStateSqlite>;
  },
  workspaceId: string,
): Promise<SeedResult> {
  const plan = planSeedSweep(deps.state(workspaceId));
  if (plan.converged) {
    return { seededCount: 0 };
  }
  const envelopes = buildSeedSweepEnvelopes(
    (opType, payload, affectedNodeIds) =>
      deps.factory.make({
        workspaceId,
        opType,
        payload,
        ...(affectedNodeIds !== undefined ? { affectedNodeIds } : {}),
        client: "seed",
      }),
    plan,
  );
  const { savedIds } = await deps.apply(workspaceId, envelopes);
  return { seededCount: savedIds.length };
}
