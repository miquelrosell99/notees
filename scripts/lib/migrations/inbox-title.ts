/**
 * inbox-title: the seeded Inbox page's title converges on "Inbox"
 * (SYSTEM_PAGE_DISPLAY_NAMES, packages/domain) — the TS seed used to
 * author the raw manifest key ("inbox", lowercase) while the Flutter seed
 * always carried "Inbox"; the seed builders author the display name now,
 * and this migration converges LIVE workspaces whose seeded page still
 * carries the old lowercase literal.
 *
 * One `object.update { objectId: <inbox>, contentAst: [{type:"text",text:"Inbox"}] }`
 * per workspace whose inbox page's stored content is EXACTLY the old
 * single-token seed literal. Anything else — the page missing (the seed
 * sweep re-creates it with the new title), already "Inbox", or a title the
 * user changed (even to something else lowercase) — plans NOTHING: the
 * content match is exact, and user-authored titles are never touched
 * (attribute drift is reported, never rewritten — the url-binding
 * precedent).
 *
 * The planning core is NODE-FREE (importable verbatim by a keyed client
 * through the normal write path — the client-side executor pattern).
 */

import {
  envelopeSchema,
  newEnvelope,
  payloadSchemaFor,
  type Envelope,
} from "../../../packages/protocol/src/index.ts";
import { SYSTEM_PAGE_UUIDS } from "../../../packages/domain/src/index.ts";
import type { Store } from "../../../packages/store/src/index.ts";

/** The migration's actor/device/client constants — the CLI path's identity. */
export interface MigrationIdentity {
  actorId: string;
  deviceId: string;
  client?: string;
}

export const MIGRATION_IDENTITY: MigrationIdentity = {
  actorId: "01920000-0000-7000-8000-0000000000b3",
  deviceId: "migrate-inbox-title",
  client: "migrate-inbox-title",
};

/** One migration write in its wire-neutral triple form (the client-side
 *  executor stamps these with its session constants through the normal
 *  write path — no new crypto, no wire change). */
export interface MigrationOp {
  opType: string;
  payload: Record<string, unknown>;
  affected: string[];
}

export const INBOX_ID = SYSTEM_PAGE_UUIDS.inbox;
export const INBOX_TITLE = "Inbox";
/** The old TS seed literal (the raw manifest key) this migration renames. */
export const LEGACY_SEED_TITLE = "inbox";

// --- planning -----------------------------------------------------------------

export interface InboxTitlePlan {
  /** The inbox page row is absent — the seed sweep re-creates it with the
   *  new title; nothing to do here. */
  pageMissing: boolean;
  /** The stored content is EXACTLY the old lowercase seed literal. */
  legacyTitle: boolean;
  /** The stored content is exactly the new title — already converged. */
  converged: boolean;
}

export function planInboxTitle(store: Store): InboxTitlePlan {
  const row = store.database
    .prepare("SELECT content FROM node WHERE id = ?")
    .get(INBOX_ID) as { content: string } | undefined;
  if (row === undefined) {
    return { pageMissing: true, legacyTitle: false, converged: false };
  }
  // The exact-content match: only the bare single-token seed literal is
  // rewritten — a user-renamed page (any other content, rich tokens
  // included) is reported as drift and never touched.
  let tokens: unknown[] = [];
  try {
    tokens = JSON.parse(row.content) as unknown[];
  } catch {
    tokens = [];
  }
  const singleText =
    tokens.length === 1 &&
    typeof tokens[0] === "object" &&
    tokens[0] !== null &&
    (tokens[0] as { type?: unknown }).type === "text" &&
    typeof (tokens[0] as { text?: unknown }).text === "string"
      ? (tokens[0] as { text: string }).text
      : null;
  return {
    pageMissing: false,
    legacyTitle: singleText === LEGACY_SEED_TITLE,
    converged: singleText === INBOX_TITLE,
  };
}

/**
 * The pending probe the client-side surface lists by — the exact-content
 * legacy literal is the only pending shape.
 */
export function isPending(store: Store): boolean {
  return planInboxTitle(store).legacyTitle;
}

// --- ops + envelopes ------------------------------------------------------------

/** The plan's ops as wire-neutral triples (one title rename). */
export function buildOps(_plan: InboxTitlePlan): MigrationOp[] {
  return [
    {
      opType: "object.update",
      payload: {
        objectId: INBOX_ID,
        contentAst: [{ type: "text", text: INBOX_TITLE }],
      },
      affected: [INBOX_ID],
    },
  ];
}

/**
 * The envelope builder: the plan's ops as fully-stamped protocol envelopes.
 * `stamp` is the HLC physical clock (the CLI passes `Date.now()`);
 * `identity` defaults to {@link MIGRATION_IDENTITY}.
 */
export function buildEnvelopes(
  workspaceId: string,
  plan: InboxTitlePlan,
  stamp: number,
  identity: MigrationIdentity = MIGRATION_IDENTITY,
): Envelope[] {
  const ops = buildOps(plan);
  return ops.map((op, logical) =>
    newEnvelope({
      workspaceId,
      actorId: identity.actorId,
      deviceId: identity.deviceId,
      ...(identity.client !== undefined ? { client: identity.client } : {}),
      hlc: { physical: stamp, logical },
      affectedNodeIds: op.affected,
      opType: op.opType,
      payload: op.payload,
    }),
  );
}

/**
 * The protocol gate: every envelope must satisfy the envelope schema AND its
 * per-op payload schema. Anything invalid aborts BEFORE anything is inserted.
 */
export function validateEnvelopes(envelopes: Envelope[]): void {
  const failures: string[] = [];
  for (const envelope of envelopes) {
    const envResult = envelopeSchema.safeParse(envelope);
    if (!envResult.success) {
      failures.push(`${envelope.opType} ${envelope.id}: envelope invalid — ${envResult.error.message}`);
      continue;
    }
    const schema = payloadSchemaFor(envelope.opType);
    if (schema === undefined) {
      failures.push(`${envelope.opType} ${envelope.id}: no payload schema registered`);
      continue;
    }
    const payloadResult = schema.safeParse(envelope.payload);
    if (!payloadResult.success) {
      failures.push(`${envelope.opType} ${envelope.id}: payload invalid — ${payloadResult.error.message}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`envelope validation failed:\n  ${failures.join("\n  ")}`);
  }
}
