/**
 * Contact family authoring — the ensureContactFamily self-heal (the
 * ensureTaskFamily precedent). The six contacts-family property schemas
 * (fixed UUIDs in @notees/domain seeds — the …0005- block) exist as
 * constants + the server seed only: a workspace that predates the roster
 * (or an offline-first device that never saw the server seed) would open
 * the contacts hub with no channel properties to read or write. The
 * register's sanctioned fix: materialize the family idempotently on first
 * contacts-hub open.
 *
 * The ensure delegates to `deploySystemClass` (the generic SPECS-driven
 * deploy — class node, the seeded extends edges, the schemas scoped to
 * their bound class, the binding rows carrying the seed's pinned /
 * showInNodeRows flags): `agent` carries the channel roster
 * (email/phone/address/website), `person` the given/family split plus
 * jobTitle/worksAt, `organization` joins the agent base so the hub's
 * quick-add has its class. Every step is existence-checked — a converged
 * workspace is a complete no-op, and live workspaces also converge by the
 * one-time Path A script scripts/migrate-contact-properties.mts.
 */

import type { AnyClient } from "../collection/types.js";

import { deploySystemClass } from "../classview/systemClassDeploy.js";

/**
 * Materialize the agent family + the contacts property roster when missing;
 * a no-op when present (idempotent — safe to call on every open).
 */
export async function ensureContactFamily(client: AnyClient): Promise<void> {
  await deploySystemClass(client, "agent");
  await deploySystemClass(client, "person");
  await deploySystemClass(client, "organization");
}
